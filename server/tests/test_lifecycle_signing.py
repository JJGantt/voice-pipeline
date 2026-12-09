"""The voice server signs every voice request it hands to the workers (shared/voicesign.py): the PATCH that
fills an accepted capture's row with its transcript, and the insert when no row was opened. The token covers
what was written, `source` and `always_on` included, so the row reads as the server wrote it."""

import asyncio
import json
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
import voicesign  # noqa: E402
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey  # noqa: E402
from voice_server import lifecycle  # noqa: E402

KEY = Ed25519PrivateKey.generate()
SEED = voicesign._b64e(KEY.private_bytes_raw())
PUB = {"jared-voice": voicesign._b64e(KEY.public_key().public_bytes_raw())}


def run(monkeypatch, **kw):
    monkeypatch.setenv("VOICE_SIGNING_KEY", SEED)
    sent = []

    def answer(request):
        body = json.loads(request.content or b"null")
        sent.append((request.method, body))
        return httpx.Response(200, json=[{"id": "r1", **body}])
    real = httpx.AsyncClient
    monkeypatch.setattr(lifecycle.httpx, "AsyncClient", lambda **k: real(transport=httpx.MockTransport(answer), **k))
    ok = asyncio.run(lifecycle.handle_transcript("turn the light blue", 2.0, False, **kw))
    return ok, sent


def test_the_transcript_patch_is_signed(monkeypatch):
    ok, sent = run(monkeypatch, rid="5f0c2a8e-1111-4000-8000-000000000000", always_on=False)
    (method, body), = sent
    assert ok and method == "PATCH" and body["status"] == "pending"
    row = {**body, "id": "5f0c2a8e-1111-4000-8000-000000000000"}
    assert body["source"] == "fly" and body["always_on"] is False
    assert voicesign.check(row, PUB) == ("jared-voice", None)


def test_the_insert_without_an_opened_row_is_signed(monkeypatch):
    ok, sent = run(monkeypatch, always_on=True)
    (method, body), = sent
    assert ok and method == "POST" and body["id"]
    assert voicesign.check(body, PUB) == ("jared-voice", None)


def test_without_a_key_the_command_is_still_written_and_the_gap_reported(monkeypatch):
    errors = []
    monkeypatch.setattr(lifecycle.voicesign, "signing_key", lambda *a, **k: None)
    monkeypatch.setattr(lifecycle.log, "error", lambda *a: errors.append(a))
    ok, sent = run(monkeypatch, rid="r1")
    monkeypatch.delenv("VOICE_SIGNING_KEY")
    assert ok and "token" not in sent[0][1] and errors
