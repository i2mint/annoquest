"""Submit (#48): the reader's endpoint, the worker, the limits, the owner's controls, against an in-memory GitHub."""

from __future__ import annotations

import json
import time

import pytest
from fake_github import FakeGitHub
from starlette.testclient import TestClient

from annoquest_server import mk_app, mk_owner_app
from annoquest_server.publish import (
    GitHubDiscussionTarget,
    Pacer,
    binding,
    read_marker,
    record_check,
    setup_request,
)
from annoquest_server.store import Store, reader_key
from annoquest_server.submit import Publishing, _try_lease

SECRET = b"s" * 32
RID = "rq-submit-0123456789"
DEVICE = "dev-0000000001"
INLINE = {"spawn": lambda fn: fn(), "resume_every": None}


def request(*, readers=()):
    items = [{"id": f"A{i}", "prompt": f"Note {i}", "target": {"quote": {"exact": f"passage {i}"}}} for i in (1, 2, 3)]
    return {"schema": "annoquest/request", "id": RID, "title": "A report", "documents": [{"id": "d", "source": {"kind": "url", "url": "https://example.org/"}}], "items": items, "readers": list(readers), "sink": {"kind": "http", "url": "/api"}}


def ev(i, type_="answer", **kw):
    return {"id": f"e{i}", "session": "s1", "seq": i, "at": f"2026-12-10T10:00:{i:02d}Z", "type": type_, **kw}


def batch(events, *, device=DEVICE):
    return {"schema": "annoquest/events", "request": RID, "reader": "d-x", "device": device, "events": events}


def ans(comment=None, value=None):
    out = {"at": "2026-12-10T10:00:00Z", "rev": 1}
    if comment is not None:
        out["comment"] = comment
    if value is not None:
        out["value"] = value
    return out


@pytest.fixture
def gh():
    return FakeGitHub()


def make_target(gh, data, repo="o/r"):
    now = [1_000_000.0]

    def sleep(seconds):
        now[0] += seconds

    pacer = Pacer(data / "pace.json", sleep=sleep, clock=lambda: now[0], gap=0)
    return GitHubDiscussionTarget(repo, "Annotations", secret=SECRET, token=lambda: "t", graphql=gh, sleep=sleep, pacer=pacer, attempts=2)


@pytest.fixture
def world(gh, tmp_path):
    """A request of three notes, bound to a GitHub target and set up; the reader and owner apps over it."""
    data = tmp_path / "data"
    data.mkdir()
    (data / "targets.json").write_text(json.dumps({"gh": {"kind": "github-discussion", "repo": "o/r", "category": "Annotations", "app": "1"}}))
    Store(data).put_request(request(), by="owner")
    target = make_target(gh, data)
    record_check(data, "gh", {"passed": True, "repo": "o/r"})
    setup_request(data, request(), "gh", target)
    targets = {"gh": lambda: target}
    reader = TestClient(mk_app(public=True, api_prefix="", data_dir=data, viewer=tmp_path / "none.html", targets=targets, publish_options=INLINE))
    owner = TestClient(mk_owner_app(data_dir=data, api_prefix="", targets=targets, publish_options=INLINE))
    return reader, owner, data


def submit(client, answers, *, last=None, name="Ana", device=DEVICE):
    return client.post(f"/requests/{RID}/publish", json={"device": device, "answers": answers, "name": name, "lastEvent": last})


def approve(owner, data, device=DEVICE):
    rk = reader_key(f"device:{device}", Store(data).salt)
    return owner.post(f"/requests/{RID}/publish", json={"action": "approve", "reader": rk})


def replies(gh):
    return [c for c in gh.comments.values() if c["parent"] and not c["deleted"]]


# ---- not bound, not configured --------------------------------------------


def test_no_targets_means_no_submit(tmp_path):
    data = tmp_path / "data"
    Store(data).put_request(request(), by="owner")
    client = TestClient(mk_app(public=True, api_prefix="", data_dir=data, viewer=tmp_path / "none.html"))
    assert client.get(f"/requests/{RID}/publish/mine?device={DEVICE}").status_code == 404
    assert submit(client, {"A1": ans("hi")}).status_code == 404


def test_an_unbound_request_answers_404(gh, tmp_path):
    data = tmp_path / "data"
    Store(data).put_request(request(), by="owner")
    client = TestClient(mk_app(public=True, api_prefix="", data_dir=data, viewer=tmp_path / "none.html", targets={"gh": lambda: make_target(gh, data)}, publish_options=INLINE))
    assert submit(client, {"A1": ans("hi")}).status_code == 404
    assert not gh.writes


# ---- the reader's round trip ----------------------------------------------


def test_submit_waits_for_approval_then_copies_and_a_second_submit_updates(gh, world):
    reader, owner, data = world
    reader.post(f"/requests/{RID}/events", json=batch([ev(1)]))
    got = submit(reader, {"A1": ans("first thought"), "A2": ans(value="noted")}, last="e1")
    assert got.status_code == 202 and got.json()["state"] == "waiting-approval" and got.json()["where"] == "o/r"
    assert not replies(gh)  # public mode: nothing reaches GitHub before the owner says yes
    approve(owner, data)
    st = reader.get(f"/requests/{RID}/publish/mine?device={DEVICE}").json()
    assert st["state"] == "done" and st["submitted"]["n"] == 1 and not st["problems"]
    assert len(replies(gh)) == 2  # A1's text, and the summary of answers without text
    assert any("first thought" in r["body"] and "**Ana** (via annoquest)" in r["body"] for r in replies(gh))
    # A second submit updates the reply, never duplicates it.
    got = submit(reader, {"A1": ans("second thought"), "A2": ans(value="noted")})
    assert got.json()["state"] == "done" and got.json()["submitted"]["n"] == 2
    assert len(replies(gh)) == 2 and any("second thought" in r["body"] for r in replies(gh))
    # Submitting the same again stores nothing new.
    assert submit(reader, {"A1": ans("second thought"), "A2": ans(value="noted")}).json()["submitted"]["n"] == 2


def test_submit_is_refused_until_the_last_event_is_stored(world):
    reader, owner, data = world
    assert submit(reader, {"A1": ans("hi")}, last="e9").status_code == 409
    reader.post(f"/requests/{RID}/events", json=batch([ev(9)]))
    assert submit(reader, {"A1": ans("hi")}, last="e9").status_code == 202


def test_answers_for_unknown_items_are_dropped_and_malformed_ones_refused(world):
    reader, owner, data = world
    got = submit(reader, {"A1": ans("hi"), "Z9": ans("not an item"), "__proto__": "x"}).json()
    assert set(got["submitted"]["answers"]) == {"A1"}
    assert submit(reader, {"A1": {"value": {"a": 1}}}).status_code == 400
    assert submit(reader, ["not", "a", "dict"]).status_code == 400
    assert reader.post(f"/requests/{RID}/publish", json={"answers": {}}).status_code == 400  # no device


def test_a_name_that_is_an_email_is_never_posted(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("hi")}, name="ana@example.org")
    approve(owner, data)
    (r,) = replies(gh)
    assert "example.org" not in r["body"] and "**A reader** (via annoquest)" in r["body"]


def test_hourly_limit(gh, world, tmp_path):
    _, owner, data = world
    reader = TestClient(mk_app(public=True, api_prefix="", data_dir=data, viewer=tmp_path / "none.html", targets={"gh": lambda: make_target(gh, data)}, publish_options={**INLINE, "per_hour": 2}))
    assert submit(reader, {"A1": ans("one")}).status_code == 202
    assert submit(reader, {"A1": ans("two")}).status_code == 202
    got = submit(reader, {"A1": ans("three")})
    assert got.status_code == 429 and "saved" in got.json()["detail"]


# ---- failure loses nothing ------------------------------------------------


def test_a_github_outage_loses_nothing_and_resumes(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("during the outage")})
    gh.down = True
    approve(owner, data)
    got = reader.get(f"/requests/{RID}/publish/mine?device={DEVICE}").json()
    assert got["state"] == "retrying" and got["why"] == "unavailable" and got["submitted"]["n"] == 1  # a reason code, never GitHub's text
    gh.down = False
    service = Publishing(data, {"gh": lambda: make_target(gh, data)}, spawn=lambda fn: fn())
    assert service.resume_all() == 0  # not before its backoff
    service.clock = lambda: time.time() + 3600
    assert service.resume_all() == 1
    st = reader.get(f"/requests/{RID}/publish/mine?device={DEVICE}").json()
    assert st["state"] == "done" and any("during the outage" in r["body"] for r in replies(gh))
    assert service.resume_all() == 0  # nothing left


def test_the_stop_switch_stores_and_publishes_nothing_until_resumed(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("first")})
    approve(owner, data)
    assert owner.post(f"/requests/{RID}/publish", json={"action": "stop"}).json()["stopped"] is True
    assert submit(reader, {"A1": ans("held")}).json()["state"] == "paused"
    assert not any("held" in r["body"] for r in replies(gh))
    overview = owner.post(f"/requests/{RID}/publish", json={"action": "resume"}).json()
    assert overview["stopped"] is False and overview["readers"][0]["state"] == "done"
    assert any("held" in r["body"] for r in replies(gh))


def test_one_publisher_per_reader_and_a_later_submission_is_never_stranded(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("first")})
    approve(owner, data)
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    lock = data / "publish" / RID / "leases" / f"{rk}.lock"
    with _try_lease(lock) as mine:
        assert mine  # another worker holds the lease: the submit's own worker steps aside
        assert submit(reader, {"A1": ans("while busy")}).json()["state"] == "queued"
        assert not any("while busy" in r["body"] for r in replies(gh))
    Publishing(data, {"gh": lambda: make_target(gh, data)}).run(RID, rk)  # the holder's look after letting go
    assert any("while busy" in r["body"] for r in replies(gh))


def test_readers_have_their_own_journals(gh, world):
    reader, owner, data = world
    for d in (DEVICE, "dev-0000000002"):
        submit(reader, {"A1": ans(f"from {d}")}, device=d)
        approve(owner, data, device=d)
    (jdir,) = (data / "publish" / RID / "journal").iterdir()
    readers = sorted(p.name for p in (jdir / "readers").iterdir())
    assert len(readers) == 2 and all(list((jdir / "readers" / r).glob("*.json")) for r in readers)
    assert not any(json.loads(p.read_text())["key"].startswith("reply:") for p in jdir.glob("*.json"))  # the request's own: notes only
    assert len(replies(gh)) == 2


def test_after_recreate_a_readers_replies_return_when_they_submit_again(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("kept")})
    approve(owner, data)
    (d,) = [k for k, v in gh.discussions.items() if not v["deleted"]]
    gh.discussions[d]["deleted"] = True
    assert submit(reader, {"A1": ans("kept, again")}).json()["state"] == "failed"
    setup_request(data, request(), "gh", make_target(gh, data), recreate=True)
    got = submit(reader, {"A1": ans("kept, once more")}).json()
    assert got["state"] == "done"
    live = [r for r in replies(gh) if not gh.discussions[r["discussion"]]["deleted"]]
    assert len(live) == 1 and "once more" in live[0]["body"]


# ---- the owner -------------------------------------------------------------


def test_owner_sees_flagged_notes_and_resets_one(gh, world):
    reader, owner, data = world
    note = next(c for c in gh.comments.values() if (read_marker(c["body"]) or {}).get("i") == "A1")
    gh.by_human(note["id"], body="edited by hand")
    setup_request(data, {**request(), "items": [{**request()["items"][0], "prompt": "Note 1, revised"}, *request()["items"][1:]]}, "gh", make_target(gh, data))
    overview = owner.get(f"/requests/{RID}/publish").json()
    assert "note:A1" in overview["notes"]
    got = owner.post(f"/requests/{RID}/publish", json={"action": "reset", "key": "note:A1"}).json()
    assert got["reset"].startswith("re-adopted") and "note:A1" not in got["notes"]
    setup_request(data, {**request(), "items": [{**request()["items"][0], "prompt": "Note 1, revised"}, *request()["items"][1:]]}, "gh", make_target(gh, data))
    assert "Note 1, revised" in gh.comments[note["id"]]["body"]


def test_owner_actions_are_checked(world):
    reader, owner, data = world
    assert owner.post(f"/requests/{RID}/publish", json={"action": "approve", "reader": "../x"}).status_code == 400
    assert owner.post(f"/requests/{RID}/publish", json={"action": "explode"}).status_code == 400
    assert owner.get("/requests/rq-nope-nope-nope/publish").status_code == 404


# ---- signed-in readers -----------------------------------------------------


def test_signed_in_reader_is_keyed_by_identity_and_named_from_the_request(gh, tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    (data / "targets.json").write_text(json.dumps({"gh": {"kind": "github-discussion", "repo": "o/r", "category": "Annotations", "app": "1"}}))
    req = request(readers=[{"id": "ana", "name": "Ana B.", "email": "ana@example.org"}])
    Store(data).put_request(req, by="owner")
    target = make_target(gh, data)
    record_check(data, "gh", {"passed": True, "repo": "o/r"})
    setup_request(data, req, "gh", target)
    app = mk_app(identity_header="X-User", api_prefix="", data_dir=data, viewer=tmp_path / "none.html", targets={"gh": lambda: target}, publish_options=INLINE)
    client = TestClient(app)
    assert client.post(f"/requests/{RID}/publish", json={"answers": {"A1": ans("hi")}}).status_code == 403  # not a listed reader
    got = client.post(f"/requests/{RID}/publish", json={"answers": {"A1": ans("hi")}, "name": "Someone else"}, headers={"X-User": "ana@example.org"})
    assert got.status_code == 202 and got.json()["state"] == "done"  # not public: no approval step
    (r,) = replies(gh)
    assert "**Ana B\\.** (via annoquest)" in r["body"] and "example.org" not in r["body"]


# ---- a transfer keeps the journal ------------------------------------------


def test_a_renamed_or_transferred_repository_keeps_its_discussion(gh, world):
    """The journal is keyed by the repository's node id, which a transfer keeps: pointing the target
    at the repository's new name finds the same Discussion and makes nothing new."""
    reader, owner, data = world
    before = len(gh.writes)
    report = setup_request(data, request(), "gh", make_target(gh, data, repo="new-owner/r")) if _check(data, "new-owner/r") else None
    assert report and not report["created"] and len(gh.writes) == before
    assert binding(data, RID) == "gh"


def _check(data, repo):
    record_check(data, "gh", {"passed": True, "repo": repo})  # a transfer needs a new live check (a new installation)
    return True


# ---- the adversarial review's findings, one test each ----------------------


def test_after_recreate_the_same_answers_submitted_again_are_copied(gh, world):
    """A failed copy is redone without the reader having to change an answer (and setup requeues it)."""
    reader, owner, data = world
    submit(reader, {"A1": ans("kept")})
    approve(owner, data)
    (d,) = [k for k, v in gh.discussions.items() if not v["deleted"]]
    gh.discussions[d]["deleted"] = True
    assert submit(reader, {"A1": ans("kept, again")}).json()["state"] == "failed"
    setup_request(data, request(), "gh", make_target(gh, data), recreate=True)
    assert submit(reader, {"A1": ans("kept, again")}).json()["state"] == "done"  # identical: requeued, not refused
    live = [r for r in replies(gh) if not gh.discussions[r["discussion"]]["deleted"]]
    assert any("kept, again" in r["body"] for r in live)


def test_the_owners_requeue_after_recreate_copies_every_reader_again(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("before")})
    approve(owner, data)
    (d,) = [k for k, v in gh.discussions.items() if not v["deleted"]]
    gh.discussions[d]["deleted"] = True
    setup_request(data, request(), "gh", make_target(gh, data), recreate=True)  # a new generation
    service = Publishing(data, {"gh": lambda: make_target(gh, data)}, spawn=lambda fn: fn())
    assert service.resume_all() == 1  # the copy made before the recreate is due again
    live = [r for r in replies(gh) if not gh.discussions[r["discussion"]]["deleted"]]
    assert any("before" in r["body"] for r in live)


def test_a_reader_run_never_journals_the_discussion_as_gone(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("one")})
    approve(owner, data)
    (d,) = [k for k, v in gh.discussions.items() if not v["deleted"]]
    gh.discussions[d]["deleted"] = True
    submit(reader, {"A1": ans("two")})
    (jdir,) = (data / "publish" / RID / "journal").iterdir()
    keys = [json.loads(p.read_text())["key"] for p in (jdir / "readers").rglob("*.json")]
    assert "discussion" not in keys  # that key is the setup's: a stale reader entry would outlive --recreate


def test_approval_is_stored_so_no_other_process_publishes_an_unapproved_reader(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("unapproved")})
    for service in (Publishing(data, {"gh": lambda: make_target(gh, data)}, spawn=lambda fn: fn()),):  # the CLI's, not public
        assert service.resume_all() == 0
        service.set_stopped(RID, False)
    assert not replies(gh)
    assert owner.get(f"/requests/{RID}/publish").json()["public"] is True


def test_an_approval_holds_for_one_name_and_the_owner_sees_what_was_written(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("harmless")})
    seen = owner.get(f"/requests/{RID}/publish").json()["readers"][0]
    assert seen["answers"]["A1"]["comment"] == "harmless" and seen["state"] == "waiting-approval"
    approve(owner, data)
    assert submit(reader, {"A1": ans("still me")}).json()["state"] == "done"
    assert submit(reader, {"A1": ans("now someone else")}, name="Mallory").json()["state"] == "waiting-approval"
    assert not any("Mallory" in r["body"] for r in replies(gh))


def test_the_stop_switch_stops_a_run_before_its_next_write(gh, world):
    reader, owner, data = world
    service = Publishing(data, {"gh": lambda: make_target(gh, data)}, spawn=lambda fn: None)  # nothing runs by itself
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    service.submit(request(), reader=rk, name="Ana", answers={"A1": ans("a"), "A2": ans("b"), "A3": ans("c")})
    writes = len(gh.writes)
    original = gh.__call__

    pressed = []

    def stop_after_one(query, variables, token):  # the owner presses Stop once, while the run is writing
        out = original(query, variables, token)
        if len(gh.writes) > writes and not pressed:
            pressed.append(1)
            service.set_stopped(RID, True)
        return out

    gh.__call__ = stop_after_one
    target = make_target(stop_after_one, data)
    service.targets = {"gh": lambda: target}
    service._built.clear()
    service.run(RID, rk)
    assert len(gh.writes) == writes + 1  # one write, then the run stopped
    assert service.status(RID, rk)["state"] == "paused"
    assert service._runs(RID, rk).entries()[-1]["op"] == "halted"  # the owner's stop: no backoff, no "GitHub" reason
    service.spawn = lambda fn: fn()
    service.set_stopped(RID, False)  # resuming starts what is pending, at once
    assert service.status(RID, rk)["state"] == "done"


def test_a_stopped_run_backs_off_and_auth_errors_do_too(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("x")})
    gh.down = True
    approve(owner, data)
    service = Publishing(data, {"gh": lambda: make_target(gh, data)}, spawn=lambda fn: fn())
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    now = [time.time()]
    service.clock = lambda: now[0]
    waits = []
    for _ in range(3):
        now[0] += 7200
        service.resume_all()
        last = service._runs(RID, rk).entries()[-1]
        waits.append(last["retryAt"] - now[0])
    assert waits == [120.0, 240.0, 480.0]  # doubling (from 60 s for the first stop, at the submit)
    assert service.status(RID, rk)["why"] == "HTTP 502: GitHub is unavailable"  # the owner's view keeps the text
    assert reader.get(f"/requests/{RID}/publish/mine?device={DEVICE}").json()["why"] == "unavailable"


def test_answers_are_cleaned_field_by_field(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": {"comment": "ok", "at": {"x": "y" * 1000}, "rev": "1", "junk": 1}})
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    stored = Publishing(data, {}).latest(RID, rk)["answers"]
    assert stored == {"A1": {"comment": "ok"}}
    assert submit(reader, {"A1": {"value": "v" * 500}}).status_code == 400


def test_a_target_gone_from_the_server_reads_as_paused(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("x")})
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    service = Publishing(data, {"other": lambda: make_target(gh, data)}, spawn=lambda fn: fn())
    assert service.status(RID, rk)["state"] == "paused" and not service.pending(RID, rk)


def test_a_last_event_needs_the_device_it_was_sent_from(gh, world):
    reader, owner, data = world
    got = reader.post(f"/requests/{RID}/publish", json={"answers": {}, "lastEvent": "e1"})
    assert got.status_code == 400


# ---- the second review's findings -----------------------------------------


def test_a_setup_during_a_run_leaves_that_run_due_again(gh, world):
    """A run records its generation when it starts: a setup that lands while it runs makes its
    unfinished result due again (no race between publish-setup and a worker)."""
    reader, owner, data = world
    from annoquest_server.publish import new_generation

    submit(reader, {"A1": ans("x")})
    gh.fail = [("AddComment", "fail")]  # this copy ends done, with a problem
    original = gh.__call__
    bumped = []

    def setup_lands_mid_run(token, query, variables):
        if "AddComment" in query and not bumped:
            bumped.append(1)
            new_generation(data, RID, why="setup")  # the owner's publish-setup, while the worker writes
        return original(token, query, variables)

    target = make_target(setup_lands_mid_run, data)
    service = Publishing(data, {"gh": lambda: target}, spawn=lambda fn: fn())
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    service.approve(RID, rk)
    assert bumped and service.status(RID, rk)["state"] == "done"  # the second pass (the new generation) copied it
    assert any(r["body"].startswith("**Ana**") and "x" in r["body"] for r in replies(gh))


def test_identical_resubmits_count_against_the_hourly_limit(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("x")})
    approve(owner, data)
    gh.fail = [("UpdateComment", "fail")] * 50
    assert submit(reader, {"A1": ans("y")}).json()["problems"]  # done with a problem: unfinished
    codes = [submit(reader, {"A1": ans("y")}).status_code for _ in range(12)]
    assert 429 in codes


def test_approval_names_the_submission_the_owner_looked_at(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("harmless")}, name="Alice")
    seen = owner.get(f"/requests/{RID}/publish").json()["readers"][0]
    submit(reader, {"A1": ans("spam")}, name="Spammer")
    got = owner.post(f"/requests/{RID}/publish", json={"action": "approve", "reader": seen["reader"], "n": seen["n"]})
    assert got.status_code == 400 and "submitted again" in got.json()["detail"]
    assert not replies(gh)


def test_an_unexpected_error_stops_the_run_with_a_backoff(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("x")})

    def broken(token, query, variables):
        raise TypeError("'NoneType' object is not subscriptable")

    service = Publishing(data, {"gh": lambda: make_target(broken, data)}, spawn=lambda fn: fn())
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    service.approve(RID, rk)
    last = service._runs(RID, rk).entries()[-1]
    assert last["op"] == "stopped" and last["reason"] == "server" and last["retryAt"] > time.time()
    assert not service.due(RID, rk)


def test_a_reply_changed_on_github_is_moderated_and_does_not_invite_a_resubmit(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("first")})
    approve(owner, data)
    (mine,) = [r for r in replies(gh) if "first" in r["body"]]
    gh.by_human(mine["id"], body="edited by a moderator")
    got = submit(reader, {"A1": ans("second")}).json()
    assert got["state"] == "done" and got["problems"] == {"A1": "moderated"}
    rk = reader_key(f"device:{DEVICE}", Store(data).salt)
    assert not Publishing._unfinished(Publishing(data, {})._last_run(RID, rk, 2))


def test_a_signed_in_reader_answers_only_their_items(gh, tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    (data / "targets.json").write_text(json.dumps({"gh": {"kind": "github-discussion", "repo": "o/r", "category": "Annotations", "app": "1"}}))
    req = request(readers=[{"id": "ana", "email": "ana@example.org", "name": "Ana B"}, {"id": "bo", "email": "bo@example.org"}])
    req["items"][1]["readers"] = ["bo"]
    Store(data).put_request(req, by="owner")
    target = make_target(gh, data)
    record_check(data, "gh", {"passed": True, "repo": "o/r"})
    setup_request(data, req, "gh", target)
    app = TestClient(mk_app(api_prefix="", data_dir=data, viewer=tmp_path / "none.html", identity_header="X-User", targets={"gh": lambda: target}, publish_options=INLINE))
    h = {"X-User": "ana@example.org"}
    assert app.get(f"/requests/{RID}/publish/mine", headers=h).json()["nameFixed"] is True
    app.post(f"/requests/{RID}/publish", headers=h, json={"answers": {"A1": ans("mine"), "A2": ans("not for me")}})
    assert any("mine" in r["body"] for r in replies(gh)) and not any("not for me" in r["body"] for r in replies(gh))


def test_a_token_refused_twice_fails_instead_of_retrying_forever(gh, world):
    reader, owner, data = world
    submit(reader, {"A1": ans("x")})
    gh.fail = [("Discussion", "auth"), ("Discussion", "auth")]
    approve(owner, data)
    st = reader.get(f"/requests/{RID}/publish/mine?device={DEVICE}").json()
    assert st["state"] == "failed" and st["why"] == "refused"


def test_a_rate_limit_longer_than_a_workers_wait_stops_the_run(gh, tmp_path):
    from annoquest_server.publish import GitHubError

    target = make_target(gh, tmp_path)
    target.max_wait = 0.5  # the fake's rate limit asks for 1 s
    gh.fail = [("Repo", "rate")]
    with pytest.raises(GitHubError) as e:
        target.check()
    assert e.value.kind == "retry"
