"""How an accepted capture's row ends (voice_server/lifecycle.py): handed to the workers exactly once, or
closed as an error only while it is still the server's."""

import asyncio
import json
import logging
import os
import pathlib
import sys

import httpx

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parent.parent / "shared"))
os.environ.update({"GROQ_API_KEY": "x", "LED_TOKEN": "led-secret", "VERIFY_TOKEN": "verify-secret",
                   "VOICE_DEVICE_TOKEN": "device-secret", "SUPABASE_SERVICE_KEY": "k",
                   "SUPABASE_URL": "http://supabase.test", "OPS_TOKEN": "", "OPS_URLS": "http://127.0.0.1:9"})
from voice_server import lifecycle  # noqa: E402

RID = "5f0c2a8e-1111-4000-8000-000000000000"


def serve(monkeypatch, answer):
    """Route the module's HTTP through `answer(request)`; returns the list of requests seen."""
    seen = []

    def handler(request):
        seen.append(request)
        return answer(request)
    real = httpx.AsyncClient
    monkeypatch.setattr(lifecycle.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(handler), **k))
    monkeypatch.setattr(lifecycle.voicesign, "signed", lambda row: row)

    async def no_sleep(_):
        return None
    monkeypatch.setattr(lifecycle.asyncio, "sleep", no_sleep)
    return seen


def errors(caplog):
    return [r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR]


def test_a_write_whose_answer_was_lost_counts_as_the_handoff(monkeypatch, caplog):
    """The PATCH lands, its response times out, and the retry matches no 'transcribing' row."""
    calls = {"patch": 0}

    def answer(request):
        if request.method == "PATCH":
            calls["patch"] += 1
            if calls["patch"] == 1:
                raise httpx.ReadTimeout("lost", request=request)
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[{"transcript": "turn the light blue"}])
    serve(monkeypatch, answer)
    with caplog.at_level(logging.WARNING, logger="voice"):
        assert asyncio.run(lifecycle.handle_transcript("turn the light blue", 2.0, False, rid=RID)) is True
    assert not errors(caplog)


def test_a_row_taken_away_is_a_reported_drop(monkeypatch, caplog):
    """No attempt failed, and the row is no longer 'transcribing': the sweep closed it first."""
    seen = serve(monkeypatch, lambda request: httpx.Response(200, json=[]))
    with caplog.at_level(logging.WARNING, logger="voice"):
        assert asyncio.run(lifecycle.handle_transcript("turn the light blue", 2.0, False, rid=RID)) is False
    assert [r.method for r in seen] == ["PATCH"]
    assert any("transcript dropped" in m for m in errors(caplog))


def test_a_lost_answer_on_a_row_with_another_transcript_is_a_drop(monkeypatch, caplog):
    calls = {"patch": 0}

    def answer(request):
        if request.method == "PATCH":
            calls["patch"] += 1
            if calls["patch"] == 1:
                raise httpx.ReadTimeout("lost", request=request)
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=[{"transcript": None}])
    serve(monkeypatch, answer)
    with caplog.at_level(logging.WARNING, logger="voice"):
        assert asyncio.run(lifecycle.handle_transcript("turn the light blue", 2.0, False, rid=RID)) is False
    assert any("transcript dropped" in m for m in errors(caplog))


def test_closing_as_an_error_touches_only_a_row_still_transcribing(monkeypatch):
    seen = serve(monkeypatch, lambda request: httpx.Response(204))
    asyncio.run(lifecycle.close_request_error(RID, "empty or failed transcription"))
    (request,) = seen
    assert request.method == "PATCH"
    assert request.url.params["id"] == f"eq.{RID}" and request.url.params["status"] == "eq.transcribing"
    assert json.loads(request.content)["status"] == "error"


def test_a_refused_close_is_reported(monkeypatch, caplog):
    serve(monkeypatch, lambda request: httpx.Response(500, json={"message": "no"}))
    with caplog.at_level(logging.WARNING, logger="voice"):
        asyncio.run(lifecycle.close_request_error(RID, "x"))
    assert any("close-request failed" in m for m in errors(caplog))


def test_a_refused_open_is_reported_and_answers_no_row(monkeypatch, caplog):
    serve(monkeypatch, lambda request: httpx.Response(500, json={"message": "no"}))
    with caplog.at_level(logging.WARNING, logger="voice"):
        assert asyncio.run(lifecycle.open_request()) is None
    assert any("open-request failed" in m for m in errors(caplog))
