"""The replayed day (live.py): what a turn is told was said before it."""

import sys


def _live(load):
    h = load(WORKER_ID="fly")
    live = sys.modules["voice_worker.live"]
    live.live_load()
    return h, live


def _turn(h, text):
    from test_provenance_and_routing import claimed
    req = claimed(h, "watch-cmd", False, transcript=text)
    h.w.process_request(h.db, req)
    return req


def test_a_turn_is_in_the_next_ones_context_before_the_feed_delivers_it(load):
    h, live = _live(load)
    h.install_runners(h.runner(reply="Added milk."))
    _turn(h, "add milk")
    ctx = live.recent_context()
    assert ctx.index("You: add milk") < ctx.index("Assistant: Added milk.")


def test_the_fed_rows_replace_the_workers_own_copy(load):
    h, live = _live(load)
    h.install_runners(h.runner(reply="Added milk."))
    req = _turn(h, "add milk")
    for r in h.pg.rows("voice_messages"):
        assert r["request_id"] == req["id"]
        live.live_event("voice_messages", "INSERT", dict(r), {})
    ctx = live.recent_context()
    assert ctx.count("add milk") == 1 and ctx.count("Added milk.") == 1


def test_a_reload_that_read_the_rows_drops_the_own_copy(load):
    h, live = _live(load)
    h.install_runners(h.runner(reply="Added milk."))
    _turn(h, "add milk")
    live.live_load()
    assert live.recent_context().count("add milk") == 1
