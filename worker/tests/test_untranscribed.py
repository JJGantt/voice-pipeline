"""The Mac's last-resort transcriber: the sweep hands only real rows to transcribe_local, and any error
answer from Supabase (an error object, a 522 page) is one reported failure, never rows; a take whose
PATCH is refused is a failure, never a claimed row."""

import sys

import httpx


def setup(load, monkeypatch, answer):
    load(WORKER_ID="mac")
    tr = sys.modules["voice_worker.transcribe"]
    out = {"started": [], "failures": [], "errors": []}
    monkeypatch.setattr(tr, "local_whisper_ready", lambda: True)
    monkeypatch.setattr(tr, "report_failure", lambda m, e=None: out["failures"].append(m))
    monkeypatch.setattr(tr, "log_error", lambda m: out["errors"].append(m))
    monkeypatch.setattr(tr, "alert_failure", lambda *a, **k: None)
    monkeypatch.setattr(tr.threading, "Thread",
                        lambda target, args=(), **k: type("T", (), {"start": lambda s: out["started"].append(args[0])})())
    req = httpx.Request("GET", "http://supabase.test/rest/v1/voice_requests")
    monkeypatch.setattr(httpx, "get", lambda *a, **k: httpx.Response(answer[0], request=req, **answer[1]))
    monkeypatch.setattr(httpx, "patch", lambda *a, **k: httpx.Response(answer[0], request=req, **answer[1]))
    return tr, out


def test_sweep_starts_one_take_per_row(load, monkeypatch):
    tr, out = setup(load, monkeypatch, (200, {"json": [{"id": "a", "audio": {"path": "x"}}]}))
    tr.sweep_untranscribed()
    assert out["started"] == [{"id": "a", "audio": {"path": "x"}}] and out["failures"] == []


def test_sweep_error_object_is_a_failure_not_rows(load, monkeypatch):
    for status in (200, 503):
        tr, out = setup(load, monkeypatch, (status, {"json": {"code": "PGRST", "message": "read-only"}}))
        tr.sweep_untranscribed()
        assert out["started"] == [] and len(out["failures"]) == 1


def test_sweep_html_error_page_is_a_failure(load, monkeypatch):
    tr, out = setup(load, monkeypatch, (522, {"text": "<html>522</html>"}))
    tr.sweep_untranscribed()
    assert out["started"] == [] and len(out["failures"]) == 1


def test_refused_take_is_an_error_not_a_claim(load, monkeypatch):
    tr, out = setup(load, monkeypatch, (503, {"json": {"code": "x", "message": "read-only"}}))
    monkeypatch.setattr(tr.subprocess, "run", lambda *a, **k: (_ for _ in ()).throw(AssertionError("ran whisper")))
    tr.transcribe_local({"id": "a", "audio": {"path": "x"}})
    assert len(out["errors"]) == 1 and "503" in out["errors"][0]


def heard(load, monkeypatch, on_row, whisper):
    """Runs one take whose clip Whisper hears as `whisper`; returns the row's final write."""
    tr, out = setup(load, monkeypatch, (200, {"json": [{"id": "a"}]}))
    wrote = []
    req = httpx.Request("PATCH", "http://supabase.test/rest/v1/voice_requests")
    monkeypatch.setattr(httpx, "patch", lambda *a, **k: (wrote.append(k["json"]), httpx.Response(200, request=req, json=[{}]))[1])
    monkeypatch.setattr(tr.signing, "refused", lambda *a, **k: False)
    monkeypatch.setattr(tr.voicesign, "signed", lambda row: dict(row))
    monkeypatch.setattr(tr.subprocess, "run", lambda *a, **k: type("R", (), {"stdout": whisper})())
    tr.transcribe_local({"id": "a", "audio": {"path": "a.m4a"}, "transcript": on_row})
    assert out["errors"] == []
    return wrote[-1]


def test_words_said_before_an_interruption_come_first(load, monkeypatch):
    assert heard(load, monkeypatch, "add milk", " and eggs\n")["transcript"] == "add milk and eggs"
    assert heard(load, monkeypatch, "", " and eggs\n")["transcript"] == "and eggs"


def test_a_clip_with_no_words_still_runs_what_came_before_it(load, monkeypatch):
    assert heard(load, monkeypatch, "add milk", " Thank you.\n")["transcript"] == "add milk"
    assert heard(load, monkeypatch, "", " Thank you.\n")["status"] == "error"
