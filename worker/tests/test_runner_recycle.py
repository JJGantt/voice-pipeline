"""What a failed turn leaves behind on the warm client (SdkRunner): the client it ran on is dropped and a
fresh one connected, a turn is run again only when it called nothing, and a turn given up on never carries
on in the next turn's client. The Agent SDK is replaced by a scripted module; the runner is the real one."""

import asyncio
import sys
import threading
import time
import types

import pytest


class _Msg:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class AssistantMessage(_Msg): pass
class TextBlock(_Msg): pass
class ToolUseBlock(_Msg): pass
class ResultMessage(_Msg): pass
class RateLimitEvent(_Msg): pass


def reply(text="Done."):
    return [AssistantMessage(content=[TextBlock(text=text)]), ResultMessage(is_error=False, result=text, subtype="success")]


def refusal(text):
    return [ResultMessage(is_error=True, result=text, subtype="error")]


def tool(name="mcp__data__add_to_list"):
    return AssistantMessage(content=[ToolUseBlock(name=name, input={})])


HANG = object()


class Sdk:
    """The scripted SDK. `turns` holds one script per prompt (a list of messages, HANG to stop answering, or
    an exception to raise), taken in order by whichever client is asked; `clients` is every client made."""

    def __init__(self):
        self.turns, self.clients = [], []
        self.connect_errors, self.on_disconnect = [], None
        sdk = self

        class ClaudeSDKClient:
            def __init__(self, options):
                self.options, self.prompts, self.open = options, [], False
                self.n = len(sdk.clients)
                self.closing = asyncio.Event()
                self.script = []
                sdk.clients.append(self)

            async def connect(self):
                if sdk.connect_errors:
                    raise sdk.connect_errors.pop(0)
                self.open = True

            async def disconnect(self):
                if sdk.on_disconnect:
                    await sdk.on_disconnect(self)
                self.open = False
                self.closing.set()

            async def query(self, prompt, session_id=None):
                self.prompts.append(prompt)
                if prompt == "/clear":
                    self.script = sdk.clear.pop(0) if sdk.clear else reply("")
                else:
                    self.script = sdk.turns.pop(0) if sdk.turns else reply()

            async def receive_response(self):
                for m in self.script:
                    if m is HANG:
                        await self.closing.wait()   # a stream ends when its client closes
                        return
                    if isinstance(m, Exception):
                        raise m
                    yield m

        self.clear = []
        self.module = types.SimpleNamespace(
            ClaudeSDKClient=ClaudeSDKClient, ClaudeAgentOptions=lambda **kw: types.SimpleNamespace(**kw),
            HookMatcher=lambda **kw: types.SimpleNamespace(**kw), PermissionResultDeny=_Msg,
            AssistantMessage=AssistantMessage, TextBlock=TextBlock, ToolUseBlock=ToolUseBlock,
            ResultMessage=ResultMessage, RateLimitEvent=RateLimitEvent)

    def ran(self):
        """Every command put to Claude, with the client it went to."""
        return [(c.n, p) for c in self.clients for p in c.prompts if p != "/clear"]


def until(cond, timeout=3.0):
    end = time.monotonic() + timeout
    while not cond():
        assert time.monotonic() < end, "never happened"
        time.sleep(0.005)


@pytest.fixture
def rig(load, monkeypatch):
    h = load()
    sdk = Sdk()
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", sdk.module)
    from voice_worker import runners
    errors, notes = [], []
    monkeypatch.setattr(runners, "log_error", errors.append)
    monkeypatch.setattr(runners, "log_occurrence", notes.append)
    monkeypatch.setattr(runners, "claude_unready", lambda: None)
    r = runners.SdkRunner()
    yield types.SimpleNamespace(h=h, sdk=sdk, r=r, runners=runners, errors=errors, notes=notes)
    if r._loop:
        r._loop.call_soon_threadsafe(r._loop.stop)


def test_a_good_turn_keeps_its_client_and_the_next_starts_a_new_conversation(rig):
    assert rig.r.run("one")["text"] == "Done."
    assert rig.r.run("two")["ok"]
    assert len(rig.sdk.clients) == 1
    assert rig.sdk.clients[0].prompts == ["one", "/clear", "two"]


def test_a_refused_turn_is_run_once_more_on_a_fresh_client(rig):
    """A refusal wedges the client it came from, so the same client must not answer anything again."""
    rig.sdk.turns = [refusal("can't help with this. Start a new session to continue."), reply("Lamp is on.")]
    out = rig.r.run("lamp on")
    assert out["ok"] and out["text"] == "Lamp is on."
    assert rig.sdk.ran() == [(0, "lamp on"), (1, "lamp on")]
    assert not rig.sdk.clients[0].open and rig.sdk.clients[1].open


@pytest.mark.parametrize("script", [[tool(), *refusal("529 Overloaded")], [tool(), RuntimeError("stream closed")],
                                    [RuntimeError("stream closed")]])
def test_a_turn_that_acted_or_may_have_is_never_run_again(rig, script):
    rig.sdk.turns = [script]
    out = rig.r.run("add milk")
    assert not out["ok"] and out["used_tools"]
    until(lambda: len(rig.sdk.clients) == 2 and rig.sdk.clients[1].open)   # the next turn finds it warm
    assert rig.sdk.ran() == [(0, "add milk")]
    assert rig.r.run("next")["ok"] and rig.sdk.ran()[-1] == (1, "next")


def test_a_usage_limit_refusal_is_not_retried(rig):
    limit = RateLimitEvent(rate_limit_info=types.SimpleNamespace(status="rejected", raw={}))
    rig.sdk.turns = [[limit, *refusal("You've hit your 5-hour limit")]]
    out = rig.r.run("q")
    assert rig.runners.limit_refused(out, rig.r)
    assert rig.sdk.ran() == [(0, "q")]


def test_a_failed_connect_after_a_limit_is_not_read_as_the_limit_again(rig):
    """The paid fallback is for the usage limit alone, so the last turn's limit must not colour this one."""
    rig.r.limit_hit = True
    rig.sdk.connect_errors = [RuntimeError("cli did not start")]
    out = rig.r.run("q")
    assert not out["ok"] and not rig.runners.limit_refused(out, rig.r)


def test_a_retry_that_fails_too_leaves_a_fresh_client(rig):
    rig.sdk.turns = [refusal("no"), refusal("no")]
    assert not rig.r.run("q")["ok"]
    until(lambda: len(rig.sdk.clients) == 3 and rig.sdk.clients[2].open)
    assert rig.r.run("next")["ok"] and rig.sdk.ran()[-1] == (2, "next")


def test_a_lost_lease_runs_nothing_and_keeps_the_client(rig):
    rig.r.run("one")
    out = rig.r.run("two", hold=lambda *a: False)
    assert out["_unheld"] and rig.sdk.ran() == [(0, "one")]
    assert len(rig.sdk.clients) == 1 and rig.sdk.clients[0].open


def test_a_client_that_will_not_close_is_reported_and_replaced(rig):
    async def broken(client):
        raise RuntimeError("no such process")
    rig.sdk.on_disconnect = broken
    rig.sdk.turns = [refusal("no")]
    assert rig.r.run("q")["ok"]
    assert rig.sdk.ran() == [(0, "q"), (1, "q")]
    assert len(rig.errors) == 1 and "did not close" in rig.errors[0]


def test_a_close_that_finishes_late_leaves_the_new_client_alone(rig, monkeypatch):
    """The old client outlives the wait for it. When it does close, the client connected since must stay."""
    monkeypatch.setattr(rig.runners.SdkRunner._drop, "__defaults__", (0.05,))
    let_go = threading.Event()

    async def slow(client):
        while client.n == 0 and not let_go.is_set():
            await asyncio.sleep(0.005)
    rig.sdk.on_disconnect = slow
    rig.sdk.turns = [refusal("no")]
    assert rig.r.run("q")["ok"]
    assert any("did not close" in e for e in rig.errors)
    let_go.set()
    until(lambda: not rig.sdk.clients[0].open)
    assert rig.r.run("next")["ok"]
    assert rig.sdk.ran()[-1] == (1, "next") and len(rig.sdk.clients) == 2


def short_turns(rig, seconds=0.15):
    rig.h.setall("CLAUDE_TIMEOUT_S", seconds - 30)


def test_a_hung_turn_ends_as_a_timeout_and_is_not_repeated(rig):
    rig.r.run("one")
    short_turns(rig)
    rig.sdk.turns = [[HANG]]
    out = rig.r.run("q")
    assert not out["ok"] and out["used_tools"]
    assert out["raw_error"].startswith("claude timed out")
    assert not rig.runners.transient_failure(out["raw_error"])   # run_subscription does not hang it again
    until(lambda: len(rig.sdk.clients) == 2 and rig.sdk.clients[1].open)
    assert rig.sdk.ran() == [(0, "one"), (0, "q")]


def test_a_turn_hung_before_it_was_sent_never_reaches_the_next_client(rig):
    """Hung at /clear and given up on: its words must not then run, unwatched, on the client that replaced it."""
    rig.r.run("one")
    short_turns(rig)
    rig.sdk.clear = [[HANG]]
    assert not rig.r.run("text mom")["ok"]
    until(lambda: len(rig.sdk.clients) == 2 and rig.sdk.clients[1].open)
    time.sleep(0.1)
    assert rig.sdk.ran() == [(0, "one")]
    short_turns(rig, 5)
    assert rig.r.run("next")["ok"]
    assert rig.sdk.ran() == [(0, "one"), (1, "next")]


def test_warming_up_is_skipped_where_claude_cannot_run(rig, monkeypatch):
    monkeypatch.setattr(rig.runners, "claude_unready", lambda: "no CLI")
    rig.r.warm()
    assert rig.sdk.clients == []


def test_a_warm_up_that_fails_is_noted_and_the_turn_connects(rig):
    rig.sdk.connect_errors = [RuntimeError("cli did not start")]
    rig.r.warm()
    assert any("warm-up failed" in n for n in rig.notes)
    assert rig.r.run("q")["ok"]


def test_close_drops_the_client_without_connecting_another(rig):
    rig.r.run("one")
    rig.r.close()
    assert not rig.sdk.clients[0].open and len(rig.sdk.clients) == 1
    assert rig.r.run("two")["ok"] and rig.sdk.ran()[-1] == (1, "two")
