"""The voice worker, split by responsibility. `worker.py` beside this package is the entry point."""

import sys
from pathlib import Path

# shared/ (voicesign.py) in a checkout; the Fly image copies it beside worker.py instead.
_SHARED = Path(__file__).resolve().parents[2] / "shared"
if _SHARED.is_dir() and str(_SHARED) not in sys.path:
    sys.path.insert(0, str(_SHARED))
