"""What the worker sends out besides its reply. The activity bar and the ESP light never fail a turn, and
their failures are counted; words for a focused Mac session are typed there once or end as a reported error."""

import threading
import time

import httpx
import pytest

from fakes import ago


@pytest.fixture
def out(load, monkeypatch):
    """load(**env), with every request to a non-Supabase address answered by `answer(url)`."""
    def _go(answer=None, **env):
        h = load(**{"LED_BASE_URL": "http://led.test", "LED_TOKEN": "t", "HUB_TOKEN": "h",
                    "HUB_URL": "http://hub.test", **env})
        from voice_worker import outbound, process
        h.outbound, h.notes, h.alerts, h.sent = outbound, [], [], []
        monkeypatch.setattr(outbound, "log_occurrence", h.notes.append)
        monkeypatch.setattr(process, "alert_failure", lambda stage, err, detail="": h.alerts.append((stage, err, detail)))
        for verb in ("get", "post"):
            real = getattr(httpx, verb)

            def go(url, _real=real, _verb=verb, **kw):
                if "supabase.test" in str(url):
                    return _real(url, **kw)
                h.sent.append((str(url), kw.get("json"), kw.get("timeout")))
                got = answer(str(url)) if answer else 200
                if isinstance(got, Exception):
                    raise got
                return httpx.Response(got, text="", request=httpx.Request(_verb.upper(), url))
            monkeypatch.setattr(httpx, verb, go)
        return h
    return _go


def drain_threads():
    for t in threading.enumerate():
        if t is not threading.current_thread() and t.name.startswith("Thread-"):
            t.join(1)


# ---- activity bar and light

def test_a_push_reaches_the_hub_and_is_bounded(out):
    h = out()
    h.outbound.push_activity("Checking the surf", "text")
    url, body, timeout = h.sent[0]
    assert url == "http://hub.test/api/voice-activity"
    assert body == {"text": "Checking the surf", "state": "text", "focus": "hub"} and timeout <= 2.0


@pytest.mark.parametrize("failure", [500, httpx.ConnectError("down"), httpx.ReadTimeout("slow")])
def test_a_failed_push_or_light_is_counted_and_never_raised(out, failure):
    h = out(lambda url: failure)
    h.outbound.push_activity("x")
    h.outbound.ping_esp_led("off")
    drain_threads()
    assert len(h.notes) == 2
    assert "hub activity push failed" in h.notes[0] and "LED off ping failed" in h.notes[1]


def test_nothing_is_pushed_while_the_hub_is_known_unreachable(out):
    h = out()
    h.outbound.runstate._hub_unreachable = True
    h.outbound.push_activity("x")
    assert h.sent == []


def test_no_hub_token_and_no_light_send_nothing(out):
    h = out(HUB_TOKEN="", LED_BASE_URL="")
    h.outbound.push_activity("x")
    h.outbound.ping_esp_led("blink")
    drain_threads()
    assert h.sent == []


def test_a_slow_light_does_not_hold_the_turn(out):
    gate = threading.Event()
    h = out(lambda url: gate.wait(2) and 200)
    t = time.monotonic()
    h.outbound.ping_esp_led("blink")
    assert time.monotonic() - t < 0.5
    gate.set()


# ---- words for the focused session

def focused(h, **row):
    """A pressed command claimed by this worker while a Mac session is focused, with the Mac's worker up."""
    h.pg.tables["voice_focus"] = [{"id": 1, "focus": "some-mac-session"}]
    h.install_runners()
    from voice_worker.claim import WORKER_EPOCH, WORKER_ID
    r = h.pg.insert("voice_requests", **{"source": "watch-cmd", "always_on": False, "transcript": "yes go ahead",
                    "status": "claimed", "claimed_by": WORKER_ID, "claim_epoch": WORKER_EPOCH,
                    "claimed_at": ago(0), **row})
    return r


def injections(h):
    return [b["text"] for u, b, _ in h.sent if u.endswith("/inject")]


def test_words_go_to_the_focused_session_once(out):
    h = out()
    r = focused(h)
    h.w.process_request(h.db, dict(r))
    assert injections(h) == ["yes go ahead"] and h.sdk.calls == []
    assert r["status"] == "done" and h.alerts == []


@pytest.mark.parametrize("failure", [409, httpx.ConnectError("refused"), httpx.ConnectTimeout("no route")])
def test_words_that_never_arrived_go_to_the_next_worker(out, failure):
    h = out(lambda url: failure if url.endswith("/inject") else 200)
    h.beat("mac")
    r = focused(h)
    h.w.process_request(h.db, dict(r))
    assert r["status"] == "pending" and r["failed_on"] == ["fly"]


def test_words_with_no_answer_may_have_been_typed_so_no_one_sends_them_again(out):
    h = out(lambda url: httpx.ReadTimeout("no answer") if url.endswith("/inject") else 200)
    h.beat("mac")
    r = focused(h)
    h.w.process_request(h.db, dict(r))
    assert r["status"] == "error"
    assert len(h.alerts) == 1 and "may already have been typed" in h.alerts[0][2]


def test_words_no_worker_can_deliver_are_a_reported_error(out):
    h = out(lambda url: 409 if url.endswith("/inject") else 200)
    r = focused(h)
    h.w.process_request(h.db, dict(r))
    assert r["status"] == "error" and "HTTP 409" in r["error"]
    assert len(h.alerts) == 1 and "yes go ahead" in h.alerts[0][2]
