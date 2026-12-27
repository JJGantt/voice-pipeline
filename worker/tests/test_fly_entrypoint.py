"""fly-worker/entrypoint.sh: the daily Claude Code update, run with a fake npm, claude and python3."""
import os
import re
import subprocess

ENTRY = os.path.join(os.path.dirname(__file__), "..", "..", "fly-worker", "entrypoint.sh")


def update(tmp_path, npm):
    """Runs update_claude alone; answers with the messages it reported."""
    text = open(ENTRY).read()
    body = "\n".join(re.search(rf"^{name}\(\) \{{\n.*?^\}}$", text, re.S | re.M).group(0) for name in ("report", "update_claude"))
    bin_dir, sent = tmp_path / "bin", tmp_path / "sent"
    bin_dir.mkdir()
    for name, script in {"npm": npm, "claude": "echo '1.0.0 (Claude Code)'",
                         "python3": f'for a; do last=$a; done; echo "$last" >> {sent}'}.items():
        (bin_dir / name).write_text(f"#!/bin/sh\n{script}\n")
        (bin_dir / name).chmod(0o755)
    subprocess.run(["bash", "-c", body + "\nupdate_claude"], timeout=20, capture_output=True,
                   env={"PATH": f"{bin_dir}:/usr/bin:/bin"})
    return sent.read_text().splitlines() if sent.exists() else []


def test_already_current_reports_nothing(tmp_path):
    assert update(tmp_path, "echo 1.0.0") == []


def test_no_answer_from_npm_is_reported(tmp_path):
    assert update(tmp_path, "exit 1") == ["[update-claude] npm view found no Claude Code version; staying on 1.0.0"]


def test_a_failed_install_is_reported_and_the_old_version_stays(tmp_path):
    assert update(tmp_path, 'case "$1" in view) echo 9.9.9;; *) exit 1;; esac') == [
        "[update-claude] installing Claude Code 9.9.9 failed; staying on 1.0.0"]
