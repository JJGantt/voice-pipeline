"""Claiming: who takes a pending command, when, and that only one worker ever does.

The priority chain is fly > pi > mac. A lower worker leaves a request to a healthy higher one for
FAILOVER_S, longer only while that worker is busy (up to BUSY_WAIT_S), and never to one that is stale,
degraded or stopping. The claim itself is a compare-and-swap on status=pending.
"""

import threading
from fakes import ago


def pending(h, transcript="log a banana", age=20.0, **kw):
    row = dict(transcript=transcript, source="watch-cmd", status="pending", created_at=ago(age),
               updated_at=ago(age), failed_on=[], always_on=False)
    row.update(kw)
    return h.pg.insert("voice_requests", **row)


def status(h, row):
    return h.pg.get("voice_requests", row["id"])["status"]


# ---- the claim itself ---------------------------------------------------------------------------------

def test_primary_claims_and_stamps_its_process(load):
    h = load(WORKER_ID="fly")
    row = pending(h)
    got = h.w.claim_one(h.db)
    assert got["id"] == row["id"]
    stored = h.pg.get("voice_requests", row["id"])
    assert stored["status"] == "claimed" and stored["claimed_by"] == "fly"
    assert stored["claim_epoch"] == h.w.WORKER_EPOCH


def test_claim_is_compare_and_swap(load):
    """Another worker claiming between this one's read and its write wins; this one gets nothing."""
    h = load(WORKER_ID="fly")
    row = pending(h)

    def steal(method, table, query):
        if method == "PATCH" and table == "voice_requests" and "status=eq.pending" in query:
            h.pg.get("voice_requests", row["id"]).update(status="claimed", claimed_by="pi")
    h.pg.before.append(steal)
    assert h.w.claim_one(h.db) is None
    assert h.pg.get("voice_requests", row["id"])["claimed_by"] == "pi"


def test_a_worker_never_reclaims_what_failed_on_it(load):
    h = load(WORKER_ID="fly")
    row = pending(h, failed_on=["fly"])
    assert h.w.claim_one(h.db) is None
    assert status(h, row) == "pending"


# ---- status `fallback` follows WORKER_PRIORITY like any command -------------------------------------

def test_fallback_rows_go_to_the_healthy_primary_first(load):
    h = load(WORKER_ID="fly")
    row = pending(h, status="fallback", source="watch-fallback", age=0.1)
    got = h.w.claim_one(h.db)
    assert got and got["id"] == row["id"] and status(h, row) == "claimed"

    h = load(WORKER_ID="pi")
    h.beat("fly")
    row = pending(h, status="fallback", source="watch-fallback", age=1.0)
    assert h.w.claim_one(h.db) is None          # a healthy Fly worker gets its chance
    assert status(h, row) == "fallback" and h.w._failover_at > 0


def test_fallback_rows_do_not_wait_on_a_worker_that_is_down(load):
    h = load(WORKER_ID="mac")                   # nobody else beating
    row = pending(h, status="fallback", source="watch-fallback", age=0.1)
    got = h.w.claim_one(h.db)
    assert got and got["id"] == row["id"] and status(h, row) == "claimed"


def test_a_healthy_worker_ahead_that_does_not_claim_is_passed_over(load):
    h = load(WORKER_ID="mac")
    h.beat("fly")
    row = pending(h, status="fallback", source="watch-fallback", age=30.0)
    got = h.w.claim_one(h.db)
    assert got and got["id"] == row["id"]


# ---- failover priority ----------------------------------------------------------------------------------

def test_lower_worker_defers_to_a_healthy_primary_at_first(load):
    h = load(WORKER_ID="pi")
    h.beat("fly")
    row = pending(h, age=1.0)
    assert h.w.claim_one(h.db) is None
    assert status(h, row) == "pending"
    assert h.w._standby is True and h.w._failover_at > 0   # sleeps to exactly the failover moment


def test_lower_worker_takes_it_once_an_idle_primary_has_had_its_chance(load):
    h = load(WORKER_ID="pi")
    h.beat("fly")
    row = pending(h, age=h.w.FAILOVER_S + 2)
    assert h.w.claim_one(h.db)["id"] == row["id"]


def test_a_busy_primary_keeps_its_follow_ups_for_a_bounded_time(load):
    h = load(WORKER_ID="pi")
    h.beat("fly")
    pending(h, transcript="earlier", status="claimed", claimed_by="fly", claimed_at=ago(30))
    row = pending(h, age=h.w.FAILOVER_S + 2)
    assert h.w.claim_one(h.db) is None          # queued behind fly's run
    h.pg.rows("voice_requests")[0]["claimed_at"] = ago(h.w.BUSY_WAIT_S + 5)
    assert h.w.claim_one(h.db)["id"] == row["id"]   # a run that long is a hang: take it


def test_a_primary_whose_run_just_ended_gets_its_chance_at_the_follow_up(load):
    h = load(WORKER_ID="mac")
    h.beat("fly")
    pending(h, transcript="earlier", status="done", claimed_by="fly", claimed_at=ago(36), updated_at=ago(0.2))
    row = pending(h, age=h.w.FAILOVER_S + 2)
    assert h.w.claim_one(h.db) is None          # fly's next pass claims it
    h.pg.rows("voice_requests")[0]["updated_at"] = ago(h.w.FAILOVER_S + 1)
    assert h.w.claim_one(h.db)["id"] == row["id"]   # freed and still not claimed: take it


def test_primary_that_is_stale_degraded_or_stopping_is_not_waited_for(load):
    for info, age in (({}, 200.0), ({"degraded": True}, 1.0), ({"stopping": True}, 1.0)):
        h = load(WORKER_ID="pi")
        h.beat("fly", age_s=age, **info)
        row = pending(h, age=0.5)
        assert h.w.claim_one(h.db)["id"] == row["id"], info


def test_mac_defers_to_the_pi_when_fly_is_gone(load):
    h = load(WORKER_ID="mac")
    h.beat("pi")
    pending(h, age=0.5)
    assert h.w.claim_one(h.db) is None
    h = load(WORKER_ID="mac")
    pending(h, age=0.5)                          # nobody above is beating
    assert h.w.claim_one(h.db) is not None


def test_a_request_another_worker_failed_skips_straight_to_an_untried_one(load):
    h = load(WORKER_ID="pi")
    h.beat("fly")
    row = pending(h, age=0.5, updated_at=ago(20), failed_on=["fly"])
    assert h.w.claim_one(h.db)["id"] == row["id"]


def test_a_degraded_worker_stands_down_while_a_healthy_one_exists(load):
    h = load(WORKER_ID="fly")
    h.beat("pi")
    h.setall("_net_fail_at", __import__("time").monotonic())
    pending(h)
    assert h.w.claim_one(h.db) is None and h.w._standby is True


def test_a_host_that_cannot_run_claude_passes_requests_on_unclaimed(load):
    h = load(WORKER_ID="fly", CLAUDE_BIN="/nonexistent/claude")
    h.beat("pi")
    row = pending(h)
    assert h.w.claim_one(h.db) is None
    stored = h.pg.get("voice_requests", row["id"])
    assert stored["status"] == "pending" and stored["failed_on"] == ["fly"]
    # With nobody left to try it, it is claimed here and ends as an error the normal way.
    h = load(WORKER_ID="fly", CLAUDE_BIN="/nonexistent/claude")
    row = pending(h)
    assert h.w.claim_one(h.db)["id"] == row["id"]


# ---- spoken order, holding, and one utterance heard by several mics -----------------------------------

def test_requests_run_in_spoken_order_not_arrival_order(load):
    h = load(WORKER_ID="fly")
    later = pending(h, transcript="I said 11", age=20, capture_start=ago(30), capture_end=ago(28))
    first = pending(h, transcript="set a timer for 10", age=19, capture_start=ago(60), capture_end=ago(57))
    assert h.w.claim_one(h.db)["id"] == first["id"]
    assert status(h, later) == "pending"


def test_holds_while_a_mic_still_hears_him_but_never_for_ever(load):
    h = load(WORKER_ID="fly")
    h.pg.insert("voice_presence", source="esp", heard_jared_at=ago(0.5))
    row = pending(h, age=3)
    assert h.w.claim_one(h.db) is None and h.w._holding is True
    h.pg.get("voice_requests", row["id"])["created_at"] = ago(h.w.MAX_HOLD_S + 1)
    assert h.w.claim_one(h.db)["id"] == row["id"]


def test_fullest_capture_of_one_utterance_wins_and_the_rest_are_retired(load):
    h = load(WORKER_ID="fly")
    frag = pending(h, transcript="add the calf", source="mac", always_on=True,
                   capture_start=ago(20), capture_end=ago(15))
    full = pending(h, transcript="add the calf raises at 14 reps to today", source="fly", always_on=True,
                   capture_start=ago(20.4), capture_end=ago(12))
    other = pending(h, transcript="turn the light blue", capture_start=ago(8), capture_end=ago(6))
    assert h.w.claim_one(h.db)["id"] == full["id"]
    f = h.pg.get("voice_requests", frag["id"])
    assert f["status"] == "done" and f["result"] == h.w.SUPERSEDED_RESULT
    assert status(h, other) == "pending"          # a separate sentence is not swallowed


def test_same_utterance_grows_through_a_window_that_contains_both_fragments(load):
    h = load()
    a = {"capture_start": ago(60), "capture_end": ago(40), "transcript": "first half"}
    b = {"capture_start": ago(30), "capture_end": ago(10), "transcript": "second half"}
    whole = {"capture_start": ago(62), "capture_end": ago(9), "transcript": "the whole dictation"}
    typed = {"transcript": "typed"}
    assert len(h.w._same_utterance([a, b, whole, typed], a)) == 3
    assert h.w._same_utterance([a, typed], typed) == [typed]


# ---- the warm client: held only by the worker that would claim -------------------------------------------

def warm_log(h):
    calls = []
    h.sdk.warm = lambda: calls.append("warm")
    h.sdk.close = lambda: calls.append("close")
    return calls


def idle_check(h):
    """One idle cycle with the standby check due, and any connect it started finished."""
    h.setall("_last_standby_check", float("-inf"))
    assert h.w.claim_one(h.db) is None
    for t in threading.enumerate():
        if t.name == "sdk-warm":
            t.join(5)


def test_the_primary_connects_its_client_once_and_keeps_it(load):
    h = load(WORKER_ID="fly")
    h.install_runners()
    calls = warm_log(h)
    idle_check(h)
    idle_check(h)
    assert calls == ["warm"]


def test_the_first_idle_cycle_checks_even_on_a_machine_just_booted(load, monkeypatch):
    h = load(WORKER_ID="fly")
    h.install_runners()
    calls = warm_log(h)
    monkeypatch.setattr(h.w.time, "monotonic", lambda: 5.0)
    assert h.w.claim_one(h.db) is None
    for t in threading.enumerate():
        if t.name == "sdk-warm":
            t.join(5)
    assert calls == ["warm"]


def test_a_standby_holds_no_client_until_the_worker_ahead_falls_silent(load):
    h = load(WORKER_ID="pi")
    h.install_runners()
    calls = warm_log(h)
    h.beat("fly")
    idle_check(h)
    idle_check(h)                      # a turn taken in between would have left one up
    assert calls == ["close", "close"]
    h.beat("fly", age_s=600)           # Fly is down
    idle_check(h)
    assert calls[2:] == ["warm"]
    h.beat("fly")                      # and back
    idle_check(h)
    assert calls[3:] == ["close"]


# ---- a fallback's win is reported ---------------------------------------------------------------------

def reports(h):
    seen = {"error": [], "occurrence": []}
    h.setall("log_error", seen["error"].append)
    h.setall("log_occurrence", seen["occurrence"].append)
    return seen


def test_taking_a_request_past_a_worker_that_is_down_is_an_error(load):
    for info, age, why in (({}, 200.0, "last beat"), ({"degraded": True}, 1.0, "degraded"),
                           ({"stalled": True}, 1.0, "stalled")):
        h = load(WORKER_ID="pi")
        h.beat("fly", age_s=age, **info)
        seen = reports(h)
        row = pending(h, age=0.5)
        assert h.w.claim_one(h.db)["id"] == row["id"]
        assert any("as the fallback" in m and "fly" in m and why in m for m in seen["error"]), (info, seen)


def test_taking_a_request_past_a_worker_that_never_beat_is_an_error(load):
    h = load(WORKER_ID="mac")
    h.beat("mac")
    seen = reports(h)
    pending(h, age=0.5)
    assert h.w.claim_one(h.db) is not None
    assert any("fly is not answering (no heartbeat)" in m and "pi is not answering" in m for m in seen["error"])


def test_taking_a_request_from_a_worker_stopping_on_purpose_is_an_occurrence(load):
    h = load(WORKER_ID="pi")
    h.beat("fly", stopping=True)
    seen = reports(h)
    pending(h, age=0.5)
    assert h.w.claim_one(h.db) is not None
    assert any("as the fallback" in m for m in seen["occurrence"]) and not seen["error"]


def test_the_first_worker_and_a_handed_on_request_report_no_takeover(load):
    h = load(WORKER_ID="fly")
    seen = reports(h)
    pending(h, age=0.5)
    assert h.w.claim_one(h.db) is not None
    h2 = load(WORKER_ID="pi")
    h2.beat("fly")
    seen2 = reports(h2)
    pending(h2, age=0.5, updated_at=ago(20), failed_on=["fly"])   # fly tried it and handed it on
    assert h2.w.claim_one(h2.db) is not None
    assert not any("as the fallback" in m for m in seen["error"] + seen["occurrence"] + seen2["error"] + seen2["occurrence"])


def test_a_pressed_capture_wins_over_a_longer_room_mic_capture_of_the_same_words(load):
    h = load(WORKER_ID="fly")
    pressed = pending(h, transcript="start a session to fix it", source="watch-cmd", always_on=False,
                      capture_start=ago(20), capture_end=ago(15))
    room = pending(h, transcript="hey start a session to fix it please and thanks", source="fly", always_on=True,
                   capture_start=ago(20.5), capture_end=ago(14))
    assert h.w.claim_one(h.db)["id"] == pressed["id"]
    assert h.pg.get("voice_requests", room["id"])["result"] == h.w.SUPERSEDED_RESULT
