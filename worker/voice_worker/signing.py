"""The gate in front of every voice request: the worker acts only on a row one of the voice writers signed
(shared/voicesign.py). A forged pending row would otherwise be a full turn with every tool, since anything
holding the Supabase service key can insert one."""

import voicesign

from .config import WORKER_ID
from .logs import log, log_error, now_iso

# The columns a check needs, for every query that reads rows it may act on.
COLUMNS = "id,token,status," + ",".join(voicesign.COVERED)

# On: a refused row is taken (so no other worker acts on it either), ended as an error, and reported.
# Off, a row that would be refused is only logged and still runs; that is for rolling out a new writer.
ENFORCE = False

_noted: set = set()


def _says(req: dict) -> str:
    return f"{req.get('id')} ({req.get('source') or '?'}: {(req.get('transcript') or '')[:80]!r})"


def refused(db, req: dict, statuses: str = "pending,fallback") -> bool:
    """True when the worker must not act on `req`. With ENFORCE, the row is ended in one conditional write
    (only while it is still in one of `statuses`, so it is taken once) and reported."""
    signer, why = voicesign.check(req)
    if not why:
        return False
    if not ENFORCE:
        if req.get("id") not in _noted:
            if len(_noted) > 500:
                _noted.clear()
            _noted.add(req.get("id"))
            log(f"request {_says(req)} would be refused: {why}")
        return False
    if db.patch("voice_requests", f"id=eq.{req['id']}&status=in.({statuses})",
                {"status": "error", "error": f"refused: {why}", "claimed_by": WORKER_ID, "updated_at": now_iso()},
                extra_headers={"Prefer": "return=representation"}):
        log_error(f"refused request {_says(req)}: {why}; no voice writer signed it")
    return True


def signer_of(req: dict) -> str | None:
    return voicesign.check(req)[0]
