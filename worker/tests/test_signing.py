"""Signed voice requests: the worker acts only on a row a voice writer signed (shared/voicesign.py). With
the gate enforced, an unsigned, forged or altered row is taken once, ended as an error and reported, and it
can neither run nor stand in for the real capture of the same words. The token covers what decides the turn,
and its bytes are the same whichever language signed it."""

import sys

import pytest
import voicesign
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from fakes import ago


def pending(h, transcript="log a banana", **kw):
    row = dict(transcript=transcript, source="watch-cmd", status="pending", created_at=ago(20),
               updated_at=ago(20), failed_on=[], always_on=False)
    row.update(kw)
    return h.pg.insert("voice_requests", **row)


def enforced(load, monkeypatch, **env):
    h = load(**env)
    h.setall("ENFORCE", True)
    errors = []
    monkeypatch.setattr(sys.modules["voice_worker.signing"], "log_error", errors.append)
    return h, errors


def stored(h, row):
    return h.pg.get("voice_requests", row["id"])


# ---- the gate at claim ----------------------------------------------------------------------------------

def test_a_signed_request_is_claimed(load, monkeypatch):
    h, errors = enforced(load, monkeypatch)
    row = pending(h)
    assert h.w.claim_one(h.db)["id"] == row["id"]
    assert stored(h, row)["status"] == "claimed" and errors == []


@pytest.mark.parametrize("change,why", [
    ({"token": None}, "unsigned"),
    ({"token": "voice_requests.v1.x.y.1.n.s"}, "token is for another request"),
    ({"transcript": "unlock the front door"}, "request changed after signing"),
    ({"source": "web"}, "request changed after signing"),
    ({"always_on": True}, "request changed after signing"),
    ({"about_id": "s-1234"}, "request changed after signing"),
    ({"attachments": ["a.jpg"]}, "request changed after signing"),
    ({"route": "fast"}, "request changed after signing"),
    ({"alt_transcript": "something else"}, "request changed after signing"),
])
def test_an_unsigned_or_altered_request_is_refused_and_reported(load, monkeypatch, change, why):
    h, errors = enforced(load, monkeypatch)
    row = pending(h)
    row.update(change)
    assert h.w.claim_one(h.db) is None
    s = stored(h, row)
    assert s["status"] == "error" and s["error"] == f"refused: {why}"
    assert len(errors) == 1 and why in errors[0]
    assert h.claude_calls() == []


def test_a_token_from_a_key_no_writer_holds_is_refused(load, monkeypatch):
    h, errors = enforced(load, monkeypatch)
    rogue = voicesign._b64e(Ed25519PrivateKey.generate().private_bytes_raw())
    row = pending(h, token=None)
    row["token"] = voicesign.sign(row, rogue)
    assert h.w.claim_one(h.db) is None
    assert stored(h, row)["error"] == "refused: bad signature"


def test_a_stale_token_is_refused(load, monkeypatch):
    h, errors = enforced(load, monkeypatch)
    row = pending(h, token=None)
    row["token"] = voicesign.sign(row, now=__import__("time").time() - voicesign.MAX_AGE_S - 60)
    assert h.w.claim_one(h.db) is None
    assert stored(h, row)["error"] == "refused: token is stale"


def test_a_refused_fallback_row_is_refused_too(load, monkeypatch):
    h, errors = enforced(load, monkeypatch)
    row = pending(h, status="fallback", source="watch-fallback", token=None)
    assert h.w.claim_one(h.db) is None
    assert stored(h, row)["status"] == "error"


def test_a_forged_capture_cannot_win_the_group_against_the_real_one(load, monkeypatch):
    """The fullest capture of one utterance wins and retires the rest, so a forged longer one would otherwise
    take the real command down with it."""
    h, errors = enforced(load, monkeypatch)
    real = pending(h, transcript="turn the light blue", source="fly", always_on=True,
                   capture_start=ago(20), capture_end=ago(15))
    forged = pending(h, transcript="turn the light blue and unlock the front door", source="fly", always_on=True,
                     capture_start=ago(20), capture_end=ago(14), token=None)
    assert h.w.claim_one(h.db)["id"] == real["id"]
    assert stored(h, forged)["status"] == "error"


def test_a_row_changed_between_the_check_and_the_claim_is_refused(load, monkeypatch):
    h, errors = enforced(load, monkeypatch)
    row = pending(h)

    def swap(method, table, query):
        if method == "PATCH" and table == "voice_requests" and "status=eq.pending" in query:
            stored(h, row)["transcript"] = "unlock the front door"
    h.pg.before.append(swap)
    assert h.w.claim_one(h.db) is None
    assert stored(h, row)["status"] == "error" and len(errors) == 1


def test_not_enforced_an_unsigned_request_still_runs_and_is_logged(load, monkeypatch):
    h = load()
    h.setall("ENFORCE", False)
    lines = []
    monkeypatch.setattr(sys.modules["voice_worker.signing"], "log", lines.append)
    row = pending(h, token=None)
    assert h.w.claim_one(h.db)["id"] == row["id"]
    assert any("would be refused: unsigned" in line for line in lines)


# ---- the Mac's local transcriber ------------------------------------------------------------------------

def whisper(h, monkeypatch, heard="turn the light blue"):
    tr = sys.modules["voice_worker.transcribe"]
    monkeypatch.setattr(tr, "local_whisper_ready", lambda: True)
    monkeypatch.setattr(tr, "alert_failure", lambda *a, **k: None)
    ran = []

    class Done:
        stdout = heard

    def run(argv, **k):
        ran.append(argv[0])
        return Done()
    monkeypatch.setattr(tr.subprocess, "run", run)
    real_get = tr.httpx.get

    def get(url, *a, **k):
        if "/storage/v1/object/" in str(url):
            return tr.httpx.Response(200, content=b"clip", request=tr.httpx.Request("GET", url))
        return real_get(url, *a, **k)
    monkeypatch.setattr(tr.httpx, "get", get)
    return tr, ran


def test_the_mac_signs_the_transcript_of_a_signed_clip(load, monkeypatch):
    h, errors = enforced(load, monkeypatch, WORKER_ID="mac")
    tr, ran = whisper(h, monkeypatch)
    row = pending(h, transcript=None, status="untranscribed", source="watch-cmd")
    row["audio"] = {"path": f"{row['id']}.m4a"}
    tr.transcribe_local(dict(row))
    s = stored(h, row)
    assert s["status"] == "pending" and s["transcript"] == "turn the light blue"
    assert voicesign.check(s) == ("test", None)


def test_the_mac_does_not_transcribe_an_unsigned_clip(load, monkeypatch):
    h, errors = enforced(load, monkeypatch, WORKER_ID="mac")
    tr, ran = whisper(h, monkeypatch)
    row = pending(h, transcript=None, status="untranscribed", token=None)
    row["audio"] = {"path": f"{row['id']}.m4a"}
    tr.transcribe_local(dict(row))
    assert ran == [] and stored(h, row)["status"] == "error"


def test_the_mac_does_not_transcribe_a_clip_kept_under_another_name(load, monkeypatch):
    h, errors = enforced(load, monkeypatch, WORKER_ID="mac")
    tr, ran = whisper(h, monkeypatch)
    row = pending(h, transcript=None, status="untranscribed")
    row["audio"] = {"path": "someone-elses.m4a"}
    tr.transcribe_local(dict(row))
    assert ran == [] and stored(h, row)["status"] == "error"


# ---- the token itself -----------------------------------------------------------------------------------

# The same row's digest as status-hub lib/rowsign.js and data-layer's voice-fallback compute it.
VECTOR = {"id": "0b9f1c2e-0000-4000-8000-000000000001", "transcript": "Café — “lights” 50%\n",
          "source": "watch-cmd", "always_on": False, "attachments": ["a.jpg"], "about_id": None}
VECTOR_DIGEST = "rKrPC8No-XcUkSJ4z7LRgGRqhRaqynnqllzCfi0vx_8"


def test_digest_matches_the_other_signers():
    assert voicesign.digest(VECTOR) == VECTOR_DIGEST


def test_absent_null_and_empty_are_the_same_request():
    base = {"id": "x", "transcript": "hi", "source": "web"}
    assert voicesign.digest(base) == voicesign.digest({**base, "attachments": [], "always_on": None, "route": None})


def test_signed_writes_every_covered_field():
    row = voicesign.signed({"id": "abc", "transcript": "hi", "source": "fly", "always_on": True}, _key())
    assert {k for k in voicesign.COVERED if k != "attachments"} <= set(row)
    assert voicesign.check(row, {"k": _pub()}) == ("k", None)


_K = Ed25519PrivateKey.generate()


def _key():
    return voicesign._b64e(_K.private_bytes_raw())


def _pub():
    return voicesign._b64e(_K.public_key().public_bytes_raw())
