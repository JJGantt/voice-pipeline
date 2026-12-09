"""Signed voice requests. Anything holding the Supabase service key can write a `voice_requests` row, and a
pending row is a full assistant turn with every tool, so the worker acts only on a row whose `token` one of
the machines that legitimately write voice requests signed.

The token covers what decides the turn (`COVERED`: the words, who sent them, and everything the worker
treats as part of the request), in the same write that hands the row to the workers: the insert of a
pending row, or the PATCH that sets a transcript and turns a row `pending`. A capturer that opens a row at
capture-accept and fills it in later signs at the fill, and writes every covered field again there, so what
it signed is what the row holds.

Each signer holds its own Ed25519 seed (32 bytes, base64url): VOICE_SIGNING_KEY or DESK_SIGNING_KEY in its
environment, or the file ~/.config/desk/signing-key (the machine's desk key; the token names the table, so
one key signing both is not a confusion). SIGNERS below is every public half; a new signer, or a rotated
key, is a change here and in status-hub lib/rowsign.js, data-layer supabase/functions/voice-fallback.

A token is `voice_requests.v1.<id>.<digest>.<epoch ms>.<nonce>.<signature>`, the digest sha256 of the covered
fields in canonical JSON (keys sorted, no spaces, non-ASCII as is), the same bytes the JS and TS signers
produce (the tests pin a vector). The table holds tokens unique (data-layer 00322).

This file is the one copy: server/assemble.sh and fly-worker/deploy.sh copy it into their build contexts,
the worker, mac-listener and voice-id put this directory on sys.path.
"""
import base64
import hashlib
import json
import os
import secrets
import time
from pathlib import Path

SIGNERS = {
    "hub": "aDWiIQMeNCUiCkqINVpkCum50X5EGY_o3fpWOt5cYDI",
    "mac": "KQPbuIYRXeIUWUYPm4bl72Z2rPbJkl0NL_AUq5TJ2pE",
    "jared-voice": "LdOmI9zF9r6dkf5Q7bEgkKCxDeA-IhYc1q39v7WqS50",
    "voice-fallback": "0e6TSZr2lrDuHRok3JjdzVG33biehk59xLymL64nBqk",
}

# The fields a token covers: everything the worker reads to decide what the turn is and what it may do.
COVERED = ("transcript", "alt_transcript", "source", "always_on", "about_id", "attachments", "route")

# How old a token may be when the worker reads it. A row waits at most minutes (a worker that is down, a
# Mac transcribing a clip); a replayed row (status set back to pending) re-runs only something this recent.
MAX_AGE_S = 60 * 60


def _b64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _b64e(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def covered(row: dict) -> dict:
    """The covered fields as stored: absent is null, `always_on` a boolean (the column is not null, default
    false), `attachments` a list (null and empty are the same request)."""
    out = {k: row.get(k) for k in COVERED}
    out["always_on"] = bool(out["always_on"])
    if out["attachments"] is None:
        out["attachments"] = []
    return out


def digest(row: dict) -> str:
    body = json.dumps(covered(row), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return _b64e(hashlib.sha256(body.encode()).digest())


def signing_key(env=os.environ, home: str | None = None) -> str | None:
    """This machine's seed, or None when it has none."""
    for name in ("VOICE_SIGNING_KEY", "DESK_SIGNING_KEY"):
        if env.get(name):
            return env[name].strip()
    try:
        return (Path(home or os.path.expanduser("~")) / ".config/desk/signing-key").read_text().strip()
    except OSError:
        return None


def sign(row: dict, key: str | None = None, now: float | None = None) -> str:
    """The token for `row` (its `id` and covered fields). Raises without a key: an unsigned row is refused."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    seed = _b64(key or signing_key() or "")
    if len(seed) != 32:
        raise ValueError("no voice signing key (VOICE_SIGNING_KEY, DESK_SIGNING_KEY or ~/.config/desk/signing-key)")
    rid = str(row.get("id") or "")
    if not rid or not all(c.isalnum() or c in "_:-" for c in rid):
        raise ValueError(f"unsignable id {rid!r}")
    at = int((time.time() if now is None else now) * 1000)
    body = ".".join(["voice_requests", "v1", rid, digest(row), str(at), _b64e(secrets.token_bytes(12))])
    return f"{body}.{_b64e(Ed25519PrivateKey.from_private_bytes(seed).sign(body.encode()))}"


def signed(row: dict, key: str | None = None) -> dict:
    """`row` with every covered field written out and its token added: what a signed write sends."""
    full = {**row, **covered(row)}
    if not row.get("attachments"):
        full.pop("attachments")   # stored as null, which reads back as the same empty list
    return {**full, "token": sign(full, key)}


def check(row: dict, signers: dict | None = None, now: float | None = None) -> tuple[str | None, str | None]:
    """(signer, None) when a signer signed this row as it stands, else (None, why)."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    tok = row.get("token")
    if not tok:
        return None, "unsigned"
    parts = str(tok).split(".")
    if len(parts) != 7:
        return None, "malformed token"
    sig = parts.pop()
    if parts[0] != "voice_requests" or parts[1] != "v1":
        return None, "token is for another table"
    if parts[2] != str(row.get("id")):
        return None, "token is for another request"
    if parts[3] != digest(row):
        return None, "request changed after signing"
    try:
        at = int(parts[4]) / 1000
    except ValueError:
        return None, "malformed token"
    if abs((time.time() if now is None else now) - at) > MAX_AGE_S:
        return None, "token is stale"
    body = ".".join(parts).encode()
    for name, pub in (SIGNERS if signers is None else signers).items():
        if not pub:
            continue
        try:
            Ed25519PublicKey.from_public_bytes(_b64(pub)).verify(_b64(sig), body)
            return name, None
        except (InvalidSignature, ValueError):
            continue
    return None, "bad signature"
