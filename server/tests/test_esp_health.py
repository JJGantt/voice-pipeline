"""The ESP32's own health: a crash reset and an i2s_read failure reported by the firmware, and a run of
flat audio (a dead or zeroed mic) seen in the stream itself, are errors; a normal boot, a reconnect and
real audio are not."""

import os
import sys
import pathlib

import numpy as np
import pytest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parent.parent / "shared"))
os.environ.update({"GROQ_API_KEY": "x", "LED_TOKEN": "led-secret", "VERIFY_TOKEN": "verify-secret",
                   "VOICE_DEVICE_TOKEN": "device-secret", "SUPABASE_SERVICE_KEY": "k",
                   "SUPABASE_URL": "http://supabase.test", "OPS_TOKEN": "", "OPS_URLS": "http://127.0.0.1:9"})
from voice_server import esp  # noqa: E402


def errors(caplog):
    return [r.getMessage() for r in caplog.records if r.levelname == "ERROR"]


def text(caplog, msg):
    caplog.clear()
    with caplog.at_level("INFO", logger="voice"):
        esp.device_text(msg, "peer")
    return errors(caplog)


@pytest.mark.parametrize("reason", ["panic", "task_wdt", "int_wdt", "wdt", "brownout", "unknown", "sdio"])
def test_first_connect_after_a_crash_reset_is_an_error(caplog, reason):
    out = text(caplog, f"HELLO boot=1 reset={reason} uptime=4100 rssi=-61 ssid=home fw=2")
    assert out == [f"ESP32 restarted after a crash: reset reason {reason}"]


@pytest.mark.parametrize("reason", ["poweron", "ext", "sw", "deepsleep"])
def test_a_normal_boot_is_not(caplog, reason):
    assert text(caplog, f"HELLO boot=1 reset={reason} uptime=3900 rssi=-61 ssid=home fw=2") == []


def test_a_reconnect_after_a_crash_is_not_reported_again(caplog):
    assert text(caplog, "HELLO boot=0 reset=panic uptime=900000 rssi=-70 ssid=home fw=2") == []


def test_an_i2s_read_failure_is_an_error(caplog):
    assert text(caplog, "MIC i2s_read err=263 bytes=0 count=12") == [
        "ESP32 mic read failed: i2s_read err=263 bytes=0 count=12"]


@pytest.mark.parametrize("msg", ["RSSI on home: -64", "something new"])
def test_other_text_is_only_logged(caplog, msg):
    assert text(caplog, msg) == []


FLAT = np.zeros(1280, dtype=np.int16)
NOISE = np.random.default_rng(0).integers(-30, 30, 1280).astype(np.int16)


def frames(caplog, seq):
    """seq: (seconds, frame) pairs fed in order."""
    esp.connected()
    caplog.clear()
    with caplog.at_level("INFO", logger="voice"):
        for t, f in seq:
            esp.mic_frame(f, now=t)
    return errors(caplog)


def test_flat_audio_for_the_limit_is_reported_once(caplog):
    seq = [(i * 0.08, FLAT) for i in range(int(30 / 0.08))]
    out = frames(caplog, seq)
    assert len(out) == 1 and out[0].startswith("ESP32 mic is sending flat audio (every sample 0)")


def test_a_stuck_nonzero_value_is_flat_too(caplog):
    stuck = np.full(1280, -1, dtype=np.int16)
    out = frames(caplog, [(0, stuck), (esp.MIC_FLAT_REPORT_S, stuck)])
    assert len(out) == 1 and "every sample -1" in out[0]


def test_flat_audio_shorter_than_the_limit_is_not(caplog):
    lim = esp.MIC_FLAT_REPORT_S
    assert frames(caplog, [(0, FLAT), (lim - 1, FLAT), (lim - 0.5, NOISE), (lim + 1, FLAT)]) == []


def test_real_audio_rearms_the_report(caplog):
    lim = esp.MIC_FLAT_REPORT_S
    seq = [(0, FLAT), (lim, FLAT), (lim + 1, NOISE), (lim + 2, FLAT), (2 * lim + 2, FLAT)]
    assert len(frames(caplog, seq)) == 2


def test_a_new_connection_starts_the_run_over(caplog):
    lim = esp.MIC_FLAT_REPORT_S
    assert frames(caplog, [(0, FLAT), (lim - 1, FLAT)]) == []
    assert frames(caplog, [(lim, FLAT)]) == []      # frames() reconnects first


def test_each_error_reaches_the_ops_reporter(monkeypatch):
    import logging
    import ops_report
    sent = []
    monkeypatch.setattr(ops_report, "report", lambda msg, **kw: sent.append(msg))
    monkeypatch.setattr(ops_report, "occurrence", lambda msg: None)
    root = logging.getLogger()
    # server.py installs the reporter's handler on import (another test module may have loaded it).
    h = None if any(isinstance(x, ops_report._Handler) for x in root.handlers) else ops_report._Handler(level=logging.WARNING)
    if h:
        root.addHandler(h)
    try:
        esp.device_text("HELLO boot=1 reset=brownout uptime=3000 rssi=-60 ssid=home fw=2", "peer")
        esp.device_text("MIC i2s_read err=263 bytes=0 count=1", "peer")
        frames_quiet = [(0, FLAT), (esp.MIC_FLAT_REPORT_S, FLAT)]
        esp.connected()
        for t, f in frames_quiet:
            esp.mic_frame(f, now=t)
    finally:
        if h:
            root.removeHandler(h)
    assert [m.split(":")[0] for m in sent] == [
        "ESP32 restarted after a crash", "ESP32 mic read failed", "ESP32 mic is sending flat audio (every sample 0) for 10s"]
