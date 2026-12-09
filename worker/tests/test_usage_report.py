"""report_usage: the usage reading each SDK turn's rate_limit_event carries, written to claude_usage."""

import sys


def _capture(load, monkeypatch):
    load()
    runners = sys.modules["voice_worker.runners"]
    sent = []

    class Done:
        status_code = 201
        text = ""

    monkeypatch.setattr(runners.httpx, "post", lambda url, json=None, **kw: sent.append(json) or Done())

    class Inline:
        def __init__(self, target, **kw):
            self.target = target

        def start(self):
            self.target()

    monkeypatch.setattr(runners.threading, "Thread", Inline)
    return runners, sent


def test_both_windows_are_recorded_as_percentages(load, monkeypatch):
    runners, sent = _capture(load, monkeypatch)
    runners.report_usage({"status": "allowed", "unifiedWindows": {
        "five_hour": {"utilization": 0.16, "resetsAt": 1765300800},
        "seven_day": {"utilization": 0.96, "resetsAt": 1765674000}}})
    assert len(sent) == 1
    assert sent[0]["five_hour_pct"] == 16.0 and sent[0]["seven_day_pct"] == 96.0
    assert sent[0]["five_hour_resets_at"] and sent[0]["seven_day_resets_at"]


def test_a_plan_with_no_five_hour_window_records_the_weekly_one_alone(load, monkeypatch):
    runners, sent = _capture(load, monkeypatch)
    runners.report_usage({"status": "allowed", "unifiedWindows": {
        "seven_day": {"utilization": 0.03, "resetsAt": 1765674000}}})
    assert len(sent) == 1
    assert sent[0]["five_hour_pct"] is None and sent[0]["five_hour_resets_at"] is None
    assert sent[0]["seven_day_pct"] == 3.0


def test_no_weekly_window_records_nothing(load, monkeypatch):
    runners, sent = _capture(load, monkeypatch)
    runners.report_usage({"unifiedWindows": {"five_hour": {"utilization": 0.5}}})
    runners.report_usage({})
    assert sent == []
