"""The capture state machine (voice_server/session.py), driven by a scripted device: which audio becomes a
command, how a capture ends, and that a capture's row is opened once and ended once. The wake-word model, the
speaker model and the transcriber are stand-ins, the clock advances with the audio, and Supabase is an
in-memory table behind the real HTTP calls."""

import asyncio
import json
import logging
import os
import pathlib
import sys
import types
from datetime import datetime, timedelta, timezone

import httpx
import numpy as np
import pytest
import websockets.exceptions

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parent.parent / "shared"))
os.environ.update({"GROQ_API_KEY": "x", "LED_TOKEN": "led-secret", "VERIFY_TOKEN": "verify-secret",
                   "VOICE_DEVICE_TOKEN": "device-secret", "SUPABASE_SERVICE_KEY": "k",
                   "SUPABASE_URL": "http://supabase.test", "OPS_TOKEN": "", "OPS_URLS": "http://127.0.0.1:9"})
try:   # models and clients this file replaces anyway, on a machine without the server's full requirements
    import openwakeword.model  # noqa: F401
except ImportError:
    sys.modules["openwakeword"] = types.ModuleType("openwakeword")
    sys.modules["openwakeword.model"] = types.SimpleNamespace(Model=None)
try:
    import groq  # noqa: F401
except ImportError:
    sys.modules["groq"] = types.SimpleNamespace(Groq=lambda **k: None)
from voice_server import config, enroll, esp, led, lifecycle, modes, session, tasks, voiceid  # noqa: E402

FRAME_S = 0.08
N = 1280


def tone(level):
    f = np.full(N, level, dtype=np.int16)
    f[::2] *= -1
    return f


QUIET, TV, HIM, WAKE = tone(10), tone(300), tone(3000), tone(3001)


def secs(s, frame):
    return [frame] * round(s / FRAME_S)


def his_share(pcm) -> float:
    """The stand-in speaker score: how much of the window is his voice, 0.5 when all of it is."""
    pcm = np.asarray(pcm)
    return 0.5 * float(np.mean(np.abs(pcm) >= 3000)) if pcm.size else 0.0


class Rig:
    """One device connection. `play(...)` streams frames; a callable in the stream runs at that moment."""

    def __init__(self):
        self.clock = 1000.0
        self.rows, self.notices, self.others, self.sent, self.heard = [], [], [], [], []
        self.words = "turn on the lamp"
        self.refuse = lambda request: False
        self.drop = False
        self.closed = None
        self.token = "device-secret"

    # the device
    @property
    def request(self):
        return types.SimpleNamespace(headers={"X-Device-Token": self.token})

    async def send(self, m):
        self.sent.append(m)

    async def close(self, code=None, reason=None):
        self.closed = code

    async def __aiter__(self):
        for item in self.stream:
            if callable(item):
                item()
                continue
            self.clock += FRAME_S
            yield item.tobytes()
            for _ in range(6):   # let a speaker check that was started finish
                await asyncio.sleep(0)
        if self.drop:
            raise websockets.exceptions.ConnectionClosedError(None, None)

    # Supabase
    def answer(self, request):
        if self.refuse(request):
            return httpx.Response(503, json={"message": "no"})
        table = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content) if request.content else None
        if table == "voice_requests" and request.method == "POST":
            row = {"id": f"row-{len(self.rows)}", "history": [], **body}
            row["history"].append(row["status"] if "status" in body else "pending")
            row.setdefault("status", "pending")
            self.rows.append(row)
            return httpx.Response(201, json=[{"id": row["id"]}])
        if table == "voice_requests" and request.method == "PATCH":
            q = request.url.params
            hit = [r for r in self.rows if q["id"] == f"eq.{r['id']}" and q["status"] == f"eq.{r['status']}"]
            for r in hit:
                r.update(body)
                r["history"].append(r["status"])
            return httpx.Response(200, json=hit)
        if table == "voice_presence" and request.method == "GET":
            return httpx.Response(200, json=[{"heard_jared_at": t.isoformat()} for t in self.others])
        if table == "voice_messages":
            self.notices.append(body)
        return httpx.Response(201, json=[])

    # the transcriber
    async def transcribe(self, pcm):
        self.heard.append(np.frombuffer(pcm, dtype=np.int16))
        if isinstance(self.words, BaseException):
            raise self.words
        return self.words

    def play(self, *parts):
        self.stream = [x for p in parts for x in (p if isinstance(p, list) else [p])]

        async def go():
            try:
                await session.connection(self)
            finally:
                self.offline_watch_armed = esp.link.offline_task is not None
                await asyncio.gather(*tasks._bg_tasks, return_exceptions=True)
        asyncio.run(go())
        return self

    def seconds_heard(self):
        return [round(len(p) / 16000, 1) for p in self.heard]


@pytest.fixture
def rig(monkeypatch, caplog):
    r = Rig()
    caplog.set_level(logging.INFO, logger="voice")
    monkeypatch.setattr(session, "time", types.SimpleNamespace(monotonic=lambda: r.clock))
    monkeypatch.setattr(config, "GAIN", 1.0)
    for mod, state in ((voiceid, voiceid.VoiceId(enc=object(), bank=object())), (modes, modes.Modes()),
                       (enroll, enroll.Enrollment()), (led, led.Led())):
        monkeypatch.setattr(mod, "state", state)
    monkeypatch.setattr(esp, "link", esp.Link())
    real_client, real_sleep = httpx.AsyncClient, asyncio.sleep
    monkeypatch.setattr(httpx, "AsyncClient", lambda **k: real_client(transport=httpx.MockTransport(r.answer), **k))
    monkeypatch.setattr(asyncio, "sleep", lambda s, *a: real_sleep(0 if s < 5 else s, *a))

    async def inline(fn, *a, **k):
        return fn(*a, **k)
    monkeypatch.setattr(asyncio, "to_thread", inline)
    monkeypatch.setattr(voiceid, "verify", his_share)

    class Model:
        """Fires on the WAKE frame alone."""
        def predict(self, frame):
            return {config.WAKE_MODEL_POWER: 0.9 if abs(int(frame[1])) == 3001 else 0.0}

        def reset(self):
            pass
    monkeypatch.setattr(session, "new_wake_model", Model)
    monkeypatch.setattr(session, "transcribe", r.transcribe)

    async def no_second(pcm):
        return None
    monkeypatch.setattr(session, "transcribe_alt", no_second)
    monkeypatch.setattr(lifecycle.voicesign, "signed", lambda row: {**row, "token": "signed"})
    r.errors = lambda: [x.getMessage() for x in caplog.records if x.levelno >= logging.ERROR]
    return r


def wakefree(on=True):
    modes.state.wakefree = on


ROOM = secs(3, QUIET)


def ran(rig):
    """The rows handed to the workers, as (transcript, always_on), each checked to be handed on exactly once."""
    out = [r for r in rig.rows if "pending" in r["history"]]
    assert all(r["history"] in (["transcribing", "pending"], ["pending"]) for r in out)
    assert all(r.get("token") for r in out)
    return [(r["transcript"], r["always_on"]) for r in out]


# ---- what becomes a command

def test_an_unknown_device_is_turned_away(rig):
    rig.token = "guess"
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert rig.closed == 1008 and rig.rows == [] and esp.link.ws is None


def test_a_wake_word_command_is_handed_on_once_and_is_not_room_audio(rig):
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert ran(rig) == [("turn on the lamp", False)]
    assert rig.errors() == []


def test_the_light_answers_the_wake_word_then_shows_it_working(rig):
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert rig.sent == ["LED_ON", "LED_BLINK"]


def test_two_commands_are_two_rows(rig):
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET), WAKE, secs(2, HIM), secs(5, QUIET))
    assert len(ran(rig)) == 2 and len(rig.rows) == 2


def test_talk_without_the_wake_word_is_nothing(rig):
    rig.play(ROOM, secs(5, HIM), secs(5, QUIET))
    assert rig.rows == [] and rig.heard == []


def test_wake_free_hands_on_his_voice_as_room_audio(rig):
    wakefree()
    rig.play(ROOM, secs(4, HIM), secs(5, QUIET))
    assert ran(rig) == [("turn on the lamp", True)]


def test_wake_free_drops_a_voice_it_never_confirms(rig):
    wakefree()
    rig.play(ROOM, secs(8, TV), secs(5, QUIET))
    assert rig.rows == [] and rig.heard == [] and rig.errors() == []


def test_the_start_of_a_sentence_before_the_trigger_is_kept(rig):
    """The capture opens on the television and is dropped as noise mid-sentence; the next one reaches back."""
    wakefree()
    rig.play(ROOM, secs(2.6, TV), secs(6, HIM), secs(5, QUIET))
    assert len(ran(rig)) == 1
    his = sum(int(np.sum(np.abs(p) >= 3000)) for p in rig.heard) / 16000
    assert his >= 5.5


def test_a_window_that_passes_but_a_clip_that_does_not_is_dropped(rig):
    wakefree()
    voiceid.state.accept = 0.6
    rig.play(ROOM, secs(4, HIM), secs(5, QUIET))
    assert rig.rows == [] and rig.heard == []


def test_before_the_speaker_model_loads_a_wake_free_capture_is_still_verified(rig):
    voiceid.state.bank = None
    wakefree()
    rig.play(ROOM, secs(4, TV), secs(5, QUIET))
    assert rig.rows == []


# ---- the mode changing mid-capture

def test_a_wake_word_command_survives_wake_free_coming_on_mid_sentence(rig):
    voiceid.state.thresh = 0.9   # a voice the speaker check would not confirm: the wake word was enough
    rig.play(ROOM, WAKE, secs(1, HIM), wakefree, secs(4, HIM), secs(5, QUIET))
    assert ran(rig) == [("turn on the lamp", False)]


def test_wake_free_going_off_mid_capture_does_not_let_the_television_through(rig):
    wakefree()
    rig.play(ROOM, secs(1, TV), lambda: wakefree(False), secs(1, TV), secs(6, QUIET))
    assert rig.rows == [] and rig.heard == []


# ---- how a capture ends

def test_a_capture_past_the_cap_is_sent_as_it_stands(rig, monkeypatch):
    monkeypatch.setattr(config, "MAX_UTTERANCE_S", 5.0)
    rig.play(ROOM, WAKE, secs(6, HIM))
    assert len(ran(rig)) == 1


def test_push_to_talk_sends_what_was_said_before_it_and_nothing_after(rig):
    wakefree()

    def mute():
        modes.state.suppressed = True
    rig.others = [datetime.now(timezone.utc) + timedelta(seconds=1)]   # the other mic was muted too: no yielding
    rig.play(ROOM, secs(4, HIM), mute, secs(5, HIM))
    assert len(ran(rig)) == 1
    assert rig.seconds_heard()[0] < 5.5   # 4 s and its pre-roll


def test_push_to_talk_drops_audio_never_confirmed_as_him(rig):
    wakefree()

    def mute():
        modes.state.suppressed = True
    rig.play(ROOM, secs(2, TV), mute, secs(3, HIM), secs(3, QUIET))
    assert rig.rows == [] and "LED_OFF" in rig.sent


def test_a_mic_switched_off_hears_no_wake_word(rig):
    modes.state.esp_off = True
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert rig.rows == []


@pytest.mark.parametrize("since,sent", [(0.0, 0), (30.0, 1)])
def test_a_partial_yields_to_the_other_mic_only_while_that_mic_has_him(rig, since, sent):
    wakefree()
    rig.others = [datetime.now(timezone.utc) + timedelta(seconds=0.5 - since)]
    rig.play(ROOM, secs(4, HIM), secs(5, QUIET))
    assert len(ran(rig)) == sent == len(rig.rows)


def test_an_unreadable_other_mic_does_not_cost_the_command(rig):
    wakefree()
    rig.refuse = lambda q: "voice_presence" in q.url.path
    rig.play(ROOM, secs(4, HIM), secs(5, QUIET))
    assert len(ran(rig)) == 1


@pytest.mark.parametrize("dropped", [True, False])
def test_a_link_lost_mid_command_is_a_reported_loss(rig, dropped):
    rig.drop = dropped
    rig.play(ROOM, WAKE, secs(2, HIM))
    assert rig.rows == []
    assert [e for e in rig.errors() if "command lost" in e]
    assert esp.link.ws is None and rig.offline_watch_armed


def test_a_link_lost_over_room_noise_is_not(rig):
    wakefree()
    rig.play(ROOM, secs(1, TV))
    assert rig.errors() == []


def test_a_crash_in_the_loop_still_lets_go_of_the_link(rig, monkeypatch):
    """Else a device that never comes back is never reported offline."""
    def broken(pcm):
        raise RuntimeError("encoder died")
    voiceid.state.bank = None
    wakefree()
    monkeypatch.setattr(voiceid, "verify", broken)
    with pytest.raises(RuntimeError):
        rig.play(ROOM, secs(2, HIM), secs(5, QUIET))
    assert esp.link.ws is None and rig.offline_watch_armed


def test_an_old_socket_closing_leaves_the_new_one_alone(rig):
    new = object()

    def reconnected():
        esp.link.ws = new
    rig.play(ROOM, reconnected, secs(1, QUIET))
    assert esp.link.ws is new and not rig.offline_watch_armed


def test_a_failing_speaker_check_is_reported(rig, monkeypatch):
    wakefree()

    async def broken(win, at):
        raise RuntimeError("encoder died")
    monkeypatch.setattr(voiceid, "check_speaker", broken)
    rig.play(ROOM, secs(5, HIM), secs(1, QUIET))
    assert rig.rows == [] and any("speaker check failed" in e for e in rig.errors())


# ---- a row that was opened is always ended

def test_a_failed_transcription_ends_the_row_and_tells_him(rig):
    rig.words = RuntimeError("groq and openai down")
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert [r["history"] for r in rig.rows] == [["transcribing", "error"]]
    assert len(rig.notices) == 1 and rig.errors()
    assert rig.sent[-1] == "LED_OFF"


def test_the_next_command_runs_after_a_failed_one(rig):
    rig.words = RuntimeError("down")

    def recover():
        rig.words = "turn on the lamp"
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET), recover, WAKE, secs(2, HIM), secs(5, QUIET))
    assert ran(rig) == [("turn on the lamp", False)] and len(rig.rows) == 2


@pytest.mark.parametrize("words", ["", "Hey Jarvis."])
def test_nothing_said_ends_the_row_without_a_command(rig, words):
    rig.words = words
    rig.play(ROOM, WAKE, secs(1, HIM), secs(5, QUIET))
    assert [r["history"] for r in rig.rows] == [["transcribing", "error"]]
    assert rig.sent[-1] == "LED_OFF" and rig.errors() == []


def test_a_handoff_supabase_keeps_refusing_ends_the_row_and_is_reported(rig):
    rig.refuse = lambda q: q.method == "PATCH" and b"transcript" in q.content and b"pending" in q.content
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert [r["history"] for r in rig.rows] == [["transcribing", "error"]]
    assert any("enqueue failed" in e for e in rig.errors())


def test_a_row_that_could_not_be_opened_does_not_cost_the_command(rig):
    rig.refuse = lambda q: q.method == "POST" and b"transcribing" in q.content
    rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert ran(rig) == [("turn on the lamp", False)] and len(rig.rows) == 1


def test_a_shutdown_during_transcription_ends_the_row_and_is_reported(rig):
    rig.words = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        rig.play(ROOM, WAKE, secs(2, HIM), secs(5, QUIET))
    assert [r["history"] for r in rig.rows] == [["transcribing", "error"]]
    assert any("cut off by shutdown" in e for e in rig.errors())
