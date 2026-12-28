"""The always-on governor: always-on goes off after a run of noise, comes back once the room is quiet, never
comes back when the user turned it off himself, and a failed read or write changes nothing and is reported."""

import pytest
import httpx

from fakes import ago


@pytest.fixture
def gov(load, monkeypatch):
    h = load()
    from voice_worker import governor
    h.gov, h.reported = governor, []
    monkeypatch.setattr(governor, "report_failure", lambda msg, e: h.reported.append(msg))
    monkeypatch.setattr(governor, "_ao_reenable_check", {"t": -1e9, "interval": 300.0})
    return h


def setting(h, key, value):
    rows = h.pg.rows("app_settings")
    rows[:] = [r for r in rows if r["key"] != key] + [{"key": key, "value": value}]


def settings(h):
    return {r["key"]: r["value"] for r in h.pg.rows("app_settings")}


def turns(h, *rows):
    """User turns, oldest first: (seconds ago, ignored)."""
    for age, ignored in rows:
        h.pg.insert("voice_messages", focus="hub", role="user", ignored=ignored, created_at=ago(age))


def writes(h):
    return [m for m, t, _ in h.pg.log if t == "app_settings" and m != "GET"]


def refuse(monkeypatch, method, table, status=503):
    """Answer `method` on `table` with an error body, everything else as usual."""
    import httpx as hx
    real = getattr(hx, method)

    def go(url, **kw):
        if f"/rest/v1/{table}" in str(url):
            return httpx.Response(status, json={"message": "no"}, request=httpx.Request(method.upper(), url))
        return real(url, **kw)
    monkeypatch.setattr(hx, method, go)


# ---- off

def test_three_ignored_turns_in_a_row_switch_always_on_off_and_mark_it(gov):
    setting(gov, "wakefree_enabled", "1")
    turns(gov, (400, False), (200, True), (100, True), (5, True))
    gov.gov.maybe_auto_disable_wakefree()
    s = settings(gov)
    assert s["wakefree_enabled"] == "0" and s["wakefree_autooff_at"]


@pytest.mark.parametrize("rows", [
    [(100, True), (5, True)],                                # too few
    [(200, True), (100, False), (5, True)],                  # a real command among them
    [(301, True), (100, True), (5, True)],                   # spread over longer than the window
])
def test_anything_less_leaves_it_on(gov, rows):
    setting(gov, "wakefree_enabled", "1")
    turns(gov, *rows)
    gov.gov.maybe_auto_disable_wakefree()
    assert settings(gov) == {"wakefree_enabled": "1"}


@pytest.mark.parametrize("value", ["0", None])
def test_an_off_the_user_chose_is_not_marked_as_the_governors(gov, value):
    if value is not None:
        setting(gov, "wakefree_enabled", value)
    turns(gov, (30, True), (20, True), (5, True))
    gov.gov.maybe_auto_disable_wakefree()
    assert writes(gov) == []


def test_the_marker_and_the_off_land_together(gov):
    """A heartbeat on another worker at any moment of the switch-off must not leave an unmarked off."""
    setting(gov, "wakefree_enabled", "1")
    turns(gov, (30, True), (20, True), (5, True))
    seen = []

    def heartbeat(method, table, query):
        if method == "POST" and table == "app_settings" and not seen:
            seen.append(1)
        elif seen == [1]:
            seen.append(2)
            gov.gov._ao_reenable_check["t"] = -1e9
            gov.gov.maybe_auto_reenable_wakefree()
    gov.pg.before.append(heartbeat)
    gov.gov.maybe_auto_disable_wakefree()
    assert writes(gov) == ["POST"]
    assert settings(gov)["wakefree_enabled"] == "0" and settings(gov)["wakefree_autooff_at"]


@pytest.mark.parametrize("method,table", [("get", "voice_messages"), ("get", "app_settings"), ("post", "app_settings")])
def test_a_refused_read_or_write_while_switching_off_is_reported(gov, monkeypatch, method, table):
    setting(gov, "wakefree_enabled", "1")
    turns(gov, (30, True), (20, True), (5, True))
    refuse(monkeypatch, method, table)
    gov.gov.maybe_auto_disable_wakefree()
    assert len(gov.reported) == 1
    assert settings(gov) == {"wakefree_enabled": "1"}


# ---- back on

def braked(h, age, heard=()):
    setting(h, "wakefree_enabled", "0")
    setting(h, "wakefree_autooff_at", ago(age))
    for i, a in enumerate(heard):
        h.pg.insert("voice_presence", source=f"mic{i}", heard_jared_at=a if a is None or isinstance(a, str) else ago(a))


@pytest.mark.parametrize("heard", [(), (None,), (181, 4000), ("not a time", 500)])
def test_a_quiet_room_gets_always_on_back(gov, heard):
    braked(gov, 301, heard)
    gov.gov.maybe_auto_reenable_wakefree()
    assert settings(gov) == {"wakefree_enabled": "1", "wakefree_autooff_at": ""}


@pytest.mark.parametrize("age,heard", [(290, ()), (4000, (500, 100))])
def test_the_brake_holds_through_the_cooldown_and_while_any_mic_hears_him(gov, age, heard):
    braked(gov, age, heard)
    gov.gov.maybe_auto_reenable_wakefree()
    assert settings(gov)["wakefree_enabled"] == "0" and settings(gov)["wakefree_autooff_at"]


@pytest.mark.parametrize("marker", [None, ""])
def test_an_off_the_user_chose_never_comes_back_by_itself(gov, marker):
    setting(gov, "wakefree_enabled", "0")
    if marker is not None:
        setting(gov, "wakefree_autooff_at", marker)
    gov.gov.maybe_auto_reenable_wakefree()
    assert writes(gov) == [] and settings(gov)["wakefree_enabled"] == "0"


def test_turned_on_by_hand_during_the_brake_clears_the_marker(gov):
    """Else the user's next off would read as the governor's and undo itself."""
    braked(gov, 100)
    setting(gov, "wakefree_enabled", "1")
    gov.gov.maybe_auto_reenable_wakefree()
    assert settings(gov) == {"wakefree_enabled": "1", "wakefree_autooff_at": ""}


def test_an_unreadable_presence_is_not_a_quiet_room(gov, monkeypatch):
    braked(gov, 4000, (5,))
    refuse(monkeypatch, "get", "voice_presence")
    gov.gov.maybe_auto_reenable_wakefree()
    assert settings(gov)["wakefree_enabled"] == "0"
    assert len(gov.reported) == 1


def test_a_refused_re_arm_is_reported_and_tried_again(gov, monkeypatch):
    braked(gov, 4000)
    with monkeypatch.context() as m:
        refuse(m, "post", "app_settings")
        gov.gov.maybe_auto_reenable_wakefree()
    assert len(gov.reported) == 1 and settings(gov)["wakefree_enabled"] == "0"
    gov.gov._ao_reenable_check["t"] -= 61
    gov.gov.maybe_auto_reenable_wakefree()
    assert settings(gov)["wakefree_enabled"] == "1"


def test_checks_are_five_minutes_apart_and_one_minute_while_braked(gov):
    def checks_after(s):
        before = len(gov.pg.log)
        gov.gov._ao_reenable_check["t"] -= s
        gov.gov.maybe_auto_reenable_wakefree()
        return len(gov.pg.log) > before
    setting(gov, "wakefree_enabled", "1")
    gov.gov.maybe_auto_reenable_wakefree()
    assert not checks_after(290) and checks_after(11)
    braked(gov, 10)
    assert checks_after(301)
    assert not checks_after(50) and checks_after(11)
