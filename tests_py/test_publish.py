"""The GitHub Discussion publish target (docs/adr/0001-publish-targets.md), against an in-memory fake of GitHub."""

from __future__ import annotations

import hashlib

import pytest
from fake_github import FakeGitHub

from annoquest_server.publish import (
    SUMMARY_ITEM,
    GitHubDiscussionTarget,
    Journal,
    NotReady,
    Pacer,
    PublishJob,
    display_name,
    read_marker,
    tag,
)

SECRET = b"s" * 32
RID = "rq-0123456789abcdef"
KTAG = tag(SECRET, "reader", RID, "d-reader1")


def rk(journal, item, k=KTAG):
    """A reply's journal key: it names the Discussion (the live one, as the journal holds it)."""
    d = journal.state()["discussion"]["node"]
    return f"reply:{hashlib.sha256(d.encode()).hexdigest()[:8]}:{k}:{item}"


def request(*items, rid=RID, title="A report"):
    return {"id": rid, "title": title, "items": list(items) or [note("A1", "First note"), note("A2", "Second note"), note("A3", "Third note")]}


def note(i, prompt, quote=None):
    return {"id": i, "prompt": prompt, "target": {"quote": {"exact": quote or f"passage {i}"}}}


@pytest.fixture
def gh():
    return FakeGitHub()


@pytest.fixture
def target(gh, tmp_path):
    now = [1_000_000.0]  # a clock that sleeping moves on, so pacing never waits for real

    def sleep(seconds):
        now[0] += seconds

    pacer = Pacer(tmp_path / "pace.json", sleep=sleep, clock=lambda: now[0], gap=0)
    return GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=gh, sleep=sleep, pacer=pacer)


@pytest.fixture
def journal(tmp_path):
    return Journal(tmp_path / "journal")


def job(answers, *, reader="d-reader1", name="Ana"):
    return PublishJob(request=request(), answers=answers, reader=reader, display_name=name)


def ans(comment=None, value=None, rev=0):
    out = {"at": "2026-12-10T00:00:00Z", "rev": rev}
    if comment is not None:
        out["comment"] = comment
    if value is not None:
        out["value"] = value
    return out


def bodies(gh):
    return [c["body"] for c in gh.comments.values()] + [d["body"] for d in gh.discussions.values()]


# ---- setup ----------------------------------------------------------------


def test_setup_makes_one_discussion_with_the_answers_comment_first_then_one_per_note(gh, target, journal):
    report = target.setup(request(), journal=journal)
    assert len(gh.discussions) == 1
    tops = gh.tops(report["discussion"])
    assert [read_marker(c["body"])["i"] for c in tops] == [SUMMARY_ITEM, "A1", "A2", "A3"]
    assert "> passage A2" in tops[2]["body"]


def test_setup_is_idempotent(gh, target, journal):
    target.setup(request(), journal=journal)
    before = list(gh.writes)
    report = target.setup(request(), journal=journal)
    assert gh.writes == before and report["created"] == report["updated"] == []


def test_markers_carry_hmacs_never_the_request_id_or_the_reader(gh, target, journal):
    target.setup(request(), journal=journal)
    target.publish(job({"A1": ans("yes")}, reader="d-secretdevice"), journal=journal)
    for b in bodies(gh):
        assert RID not in b and "secretdevice" not in b
    assert read_marker(gh.tops(next(iter(gh.discussions)))[1]["body"]) == {"r": tag(SECRET, "request", RID), "i": "A1"}


def test_setup_refuses_a_public_repository_unless_allowed(tmp_path, journal):
    gh = FakeGitHub(visibility="PUBLIC")
    t = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=gh, sleep=lambda s: None)
    with pytest.raises(NotReady, match="public"):
        t.setup(request(), journal=journal)
    assert not gh.writes
    t.allow_public = True
    t.setup(request(), journal=journal)
    assert gh.discussions


def test_setup_reconciles_a_revision(gh, target, journal):
    target.setup(request(), journal=journal)
    rev2 = request(note("A1", "First note, reworded"), note("A3", "Third note"), note("A4", "A new note"))
    report = target.setup(rev2, journal=journal)
    assert report["created"] == ["note:A4"]
    assert sorted(report["updated"]) == ["note:A1", "note:A2"]  # A1 reworded, A2 marked removed
    texts = {read_marker(c["body"])["i"]: c["body"] for c in gh.tops(report["discussion"])}
    assert "reworded" in texts["A1"] and "removed from the request" in texts["A2"]


def test_setup_recovers_a_write_whose_answer_was_lost_without_duplicating(gh, target, journal):
    gh.fail = [("CreateDiscussion", "ambiguous")]  # GitHub made it, the answer timed out
    target.setup(request(), journal=journal)
    assert len(gh.discussions) == 1
    gh2_tops = gh.tops(next(iter(gh.discussions)))
    assert len(gh2_tops) == 4


def test_setup_after_a_crash_between_write_and_journal_finds_the_comment(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    rev2 = request(note("A1", "First note"), note("A2", "Second note"), note("A3", "Third note"), note("A4", "New"))
    # The crash: the intent was journalled and GitHub made the comment, but the server died before journalling it.
    from annoquest_server.publish import note_body

    body = note_body(rev2["items"][3], tag(SECRET, "request", RID))
    journal.append({"op": "intent", "key": "note:A4", "hash": "x"})
    gh._AddComment({"discussion": d, "body": body, "replyTo": None})
    n = len(gh.comments)
    report = target.setup(rev2, journal=journal)
    assert len(gh.comments) == n and report["created"] == []
    assert journal.state()["note:A4"]["op"] == "done"


def test_a_comment_by_someone_else_with_a_copied_marker_is_not_taken_for_ours(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    rev2 = request(note("A1", "First note"), note("A2", "Second note"), note("A3", "Third note"), note("A4", "New"))
    from annoquest_server.publish import note_body

    journal.append({"op": "intent", "key": "note:A4", "hash": "x"})
    gh.actor = "someone"
    gh._AddComment({"discussion": d, "body": note_body(rev2["items"][3], tag(SECRET, "request", RID)), "replyTo": None})
    gh.actor = "annoquest[bot]"
    report = target.setup(rev2, journal=journal)
    assert report["created"] == ["note:A4"]


# ---- publish --------------------------------------------------------------


def test_publish_needs_setup(target, journal):
    with pytest.raises(NotReady):
        target.publish(job({"A1": ans("yes")}), journal=journal)


def test_publish_replies_under_each_note_and_sums_up_answers_without_text(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    report = target.publish(job({"A1": ans("I agree"), "A2": ans(value="agree"), "A3": ans("Needs a source", value="discuss")}), journal=journal)
    assert sorted(report["created"]) == sorted([rk(journal, "A1"), rk(journal, "A3"), rk(journal, SUMMARY_ITEM)])
    tops = {read_marker(c["body"])["i"]: c for c in gh.tops(d)}
    (r1,) = gh.replies(tops["A1"]["id"])
    assert r1["body"].startswith("**Ana** (via annoquest)") and "I agree" in r1["body"]
    (r3,) = gh.replies(tops["A3"]["id"])
    assert "**discuss**: Needs a source" in r3["body"]
    (summary,) = gh.replies(tops[SUMMARY_ITEM]["id"])
    assert "- **A2**: agree" in summary["body"]
    assert gh.replies(tops["A2"]["id"]) == []


def test_a_second_submit_updates_changed_replies_deletes_withdrawn_ones_and_leaves_the_rest(gh, target, journal):
    target.setup(request(), journal=journal)
    target.publish(job({"A1": ans("first"), "A2": ans("keep"), "A3": ans("drop me")}), journal=journal)
    writes = len(gh.writes)
    report = target.publish(job({"A1": ans("second", rev=1), "A2": ans("keep")}), journal=journal)
    assert report["updated"] == [rk(journal, "A1")] and report["deleted"] == ["A3"] and not report["created"]
    assert len(gh.writes) == writes + 2
    live = [c["body"] for c in gh.comments.values() if not c["deleted"] and c["parent"]]
    assert any("second" in b for b in live) and not any("drop me" in b for b in live)
    assert target.publish(job({"A1": ans("second", rev=1), "A2": ans("keep")}), journal=journal)["updated"] == []


def test_two_readers_get_their_own_replies(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    target.publish(job({"A1": ans("from Ana")}, reader="d-ana", name="Ana"), journal=journal)
    target.publish(job({"A1": ans("from Bo")}, reader="d-bo", name="Bo"), journal=journal)
    a1 = next(c for c in gh.tops(d) if read_marker(c["body"])["i"] == "A1")
    assert sorted(r["body"].split(" ")[0] for r in gh.replies(a1["id"])) == ["**Ana**", "**Bo**"]


def test_a_reply_edited_or_deleted_on_github_is_left_alone(gh, target, journal):
    target.setup(request(), journal=journal)
    target.publish(job({"A1": ans("one"), "A2": ans("two")}), journal=journal)
    k = tag(SECRET, "reader", RID, "d-reader1")
    st = journal.state()
    gh.by_human(st[rk(journal, "A1", k)]["node"], body="moderated by the owner")
    gh.by_human(st[rk(journal, "A2", k)]["node"], delete=True)
    n = len(gh.comments)
    report = target.publish(job({"A1": ans("one, edited", rev=1), "A2": ans("two, edited", rev=1)}), journal=journal)
    assert sorted(report["flagged"]) == [rk(journal, "A1", k), rk(journal, "A2", k)]
    assert gh.comments[st[rk(journal, "A1", k)]["node"]]["body"] == "moderated by the owner"
    assert len(gh.comments) == n  # nothing recreated
    target.publish(job({"A1": ans("again", rev=2), "A2": ans("again", rev=2)}), journal=journal)
    assert len(gh.comments) == n


def test_a_reply_whose_create_timed_out_is_not_posted_twice(gh, target, journal):
    target.setup(request(), journal=journal)
    gh.fail = [("AddComment", "ambiguous")]
    target.publish(job({"A1": ans("once")}), journal=journal)
    assert len([c for c in gh.comments.values() if c["parent"] and "once" in c["body"]]) == 1


def test_a_refused_write_is_recorded_and_the_rest_goes_on(gh, target, journal):
    target.setup(request(), journal=journal)
    gh.fail = [("AddComment", "fail")]
    report = target.publish(job({"A1": ans("refused"), "A2": ans("fine")}), journal=journal)
    assert report["failed"] == ["A1"] and "refused" in report["errors"]["A1"] and len(report["created"]) == 1
    # Submitting again retries the failed one, after looking for it.
    report = target.publish(job({"A1": ans("refused"), "A2": ans("fine")}), journal=journal)
    assert len(report["created"]) == 1 and not report["failed"]


def test_a_rate_limit_holds_every_writer_then_goes_on(gh, target, journal, tmp_path):
    target.setup(request(), journal=journal)
    gh.fail = [("AddComment", "rate")]
    report = target.publish(job({"A1": ans("after a wait")}), journal=journal)
    assert len(report["created"]) == 1
    import json as _json

    assert _json.loads((tmp_path / "pace.json").read_text())["hold"] > 0  # every writer was held


def test_too_long_an_answer_is_refused_before_anything_is_written(gh, target, journal):
    target.setup(request(), journal=journal)
    n = len(gh.writes)
    with pytest.raises(ValueError):
        target.publish(job({"A1": ans("<" * 16_000)}), journal=journal)  # short as typed, too long once escaped
    assert len(gh.writes) == n


# ---- rendering ------------------------------------------------------------


def test_a_name_cannot_fake_the_attribution_line():
    n = display_name("Thor** (owner): approved\n\n**x")
    assert "\n" not in n and "**" not in n.replace("\\*\\*", "")
    assert len(display_name("x" * 500)) <= 60


def test_reader_text_cannot_mention_reference_embed_or_forge_a_marker(gh, target, journal):
    target.setup(request(), journal=journal)
    forged = '<!-- annoquest {"i":"A2","k":"x","r":"y"} -->'
    target.publish(job({"A1": ans(f"hi @octocat see o/r#12 ![x](http://track.test/p.png)\n{forged}")}), journal=journal)
    (reply,) = [c for c in gh.comments.values() if c["parent"] and "hi" in c["body"]]
    body = reply["body"]
    text = "\n".join(body.splitlines()[2:-1])  # the reader's text, between the attribution line and the marker
    assert "@octocat" not in text and "#12" not in text and "![" not in text and "<!--" not in text
    assert read_marker(body)["i"] == "A1"  # only the template's own last line counts


# ---- the pacer and the live check ------------------------------------------


def test_the_pacer_keeps_to_its_budget(tmp_path):
    now = [1000.0]
    slept = []
    p = Pacer(tmp_path / "pace.json", per_minute=3, per_hour=100, gap=0, clock=lambda: now[0], sleep=lambda s: (slept.append(s), now.__setitem__(0, now[0] + s)))
    for _ in range(4):
        p.acquire()
    assert slept and slept[0] == pytest.approx(60)


def test_the_live_check_passes_against_a_faithful_api(gh, target):
    out = target.check()
    assert out["passed"] and out["repo"] == "o/r" and out["visibility"] == "PRIVATE"
    assert {k for k, v in out.items() if v is True} >= {"authored_by_us", "bodies_round_trip", "keeps_marker", "updates_own_comment", "deletes_own_reply"}
    assert all(d["deleted"] for d in gh.discussions.values())


# ---- the owner's binding and the operator's targets -------------------------


def test_setup_needs_a_passed_check_and_binds_a_request_to_one_target_for_good(gh, target, tmp_path):
    from annoquest_server.publish import binding, record_check, setup_request

    with pytest.raises(NotReady, match="live check"):
        setup_request(tmp_path, request(), "gh", target)
    record_check(tmp_path, "gh", {"passed": False, "repo": "o/r"})
    with pytest.raises(NotReady):
        setup_request(tmp_path, request(), "gh", target)
    record_check(tmp_path, "gh", target.check())
    setup_request(tmp_path, request(), "gh", target)
    assert binding(tmp_path, RID) == "gh"
    record_check(tmp_path, "other", {"passed": True, "repo": "o/r"})
    with pytest.raises(NotReady, match="bound to target 'gh'"):
        setup_request(tmp_path, request(), "other", target)


def test_a_target_without_its_key_fails_only_when_used(tmp_path):
    import json

    from annoquest_server.publish import load_targets

    (tmp_path / "targets.json").write_text(json.dumps({"gh": {"kind": "github-discussion", "repo": "o/r", "category": "Annotations", "app": "annoquest"}}))
    targets = load_targets(tmp_path, secret=SECRET, env={})
    with pytest.raises(NotReady, match="private key"):
        targets["gh"]()


# ---- the HTTP transport's error classes ---------------------------------------


class _Resp:
    def __init__(self, body, headers=None):
        self._b, self.headers = body, headers or {}

    def read(self):
        return self._b

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_http_graphql_classifies_github_answers(monkeypatch):
    import io
    import json
    import urllib.error
    import urllib.request

    from annoquest_server.publish import GitHubError, http_graphql

    def answer(resp):
        def urlopen(req, timeout):
            if isinstance(resp, Exception):
                raise resp
            return resp

        monkeypatch.setattr(urllib.request, "urlopen", urlopen)

    answer(_Resp(json.dumps({"data": {"x": 1}}).encode()))
    assert http_graphql("t", "query Q { x }", {}) == {"x": 1}
    answer(_Resp(json.dumps({"errors": [{"type": "RATE_LIMITED", "message": "slow down"}]}).encode()))
    with pytest.raises(GitHubError) as e:
        http_graphql("t", "mutation M { x }", {})
    assert e.value.kind == "rate" and e.value.wait >= 60
    answer(urllib.error.HTTPError("u", 502, "bad gateway", {}, io.BytesIO(b"")))
    with pytest.raises(GitHubError) as e:
        http_graphql("t", "mutation M { x }", {})
    assert e.value.kind == "retry" and e.value.ambiguous
    answer(urllib.error.HTTPError("u", 403, "forbidden", {"retry-after": "7"}, io.BytesIO(b"You have exceeded a secondary rate limit")))
    with pytest.raises(GitHubError) as e:
        http_graphql("t", "mutation M { x }", {})
    assert e.value.kind == "rate" and e.value.wait == 7
    answer(_Resp(json.dumps({"errors": [{"type": "NOT_FOUND", "message": "gone"}]}).encode()))
    with pytest.raises(GitHubError) as e:
        http_graphql("t", "query Q { x }", {})
    assert e.value.kind == "fail"


def test_app_token_signs_a_jwt_finds_the_installation_and_reuses_the_token(monkeypatch):
    import json
    import urllib.request

    jwt = pytest.importorskip("jwt")
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    from annoquest_server.publish import app_token

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    seen = []

    def urlopen(req, timeout):
        seen.append((req.get_method(), req.full_url))
        auth = req.headers.get("Authorization", "")
        if "/installation" in req.full_url or "/access_tokens" in req.full_url:
            claims = jwt.decode(auth.split(" ", 1)[1], key.public_key(), algorithms=["RS256"])
            assert claims["iss"] == "42"
        body = {"/apps/annoquest": {"id": 42}, "/repos/o/r/installation": {"id": 7}, "/app/installations/7/access_tokens": {"token": "ghs_x"}}
        return _Resp(json.dumps(next(v for k, v in body.items() if req.full_url.endswith(k))).encode())

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    token = app_token("annoquest", pem, "o/r")
    assert hasattr(token, "invalidate")
    assert token() == "ghs_x" and token() == "ghs_x"
    assert [m for m, _ in seen] == ["GET", "GET", "POST"]  # the second call reuses the token


# ---- what the code review found -------------------------------------------


def test_a_new_title_does_not_lose_the_discussion(gh, target, journal):
    target.setup(request(title="First title"), journal=journal)
    report = target.setup(request(title="A new title"), journal=journal)
    assert report["discussion"] and not report["flagged"] and not report["failed"]
    assert Journal(journal.root).state()["discussion"]["op"] == "done"
    assert target.publish(job({"A1": ans("still works")}), journal=journal)["created"]


def test_a_node_of_another_type_is_an_error_never_gone(gh, target, journal):
    from annoquest_server.publish import GitHubError

    d = target.setup(request(), journal=journal)["discussion"]
    with pytest.raises(GitHubError):
        target._comment(d)


def test_a_crash_after_an_update_does_not_flag_our_own_comment(gh, target, journal):
    from annoquest_server.publish import M_UPDATE_COMMENT, reply_body

    target.setup(request(), journal=journal)
    target.publish(job({"A1": ans("first")}), journal=journal)
    s = journal.state()[rk(journal, "A1")]
    new = reply_body("Ana", "second", rtag=tag(SECRET, "request", RID), item="A1", ktag=KTAG)
    from annoquest_server.publish import _hash

    journal.append({"op": "intent", "key": rk(journal, "A1"), "node": s["node"], "hash": _hash(new)})
    gh(None, M_UPDATE_COMMENT, {"id": s["node"], "body": new})  # the update happened; the process died before "done"
    report = target.publish(job({"A1": ans("second")}), journal=journal)
    assert not report["flagged"] and journal.state()[rk(journal, "A1")]["op"] == "done"


def test_a_failed_update_keeps_the_node_so_a_later_withdrawal_still_deletes(gh, target, journal):
    target.setup(request(), journal=journal)
    target.publish(job({"A1": ans("first")}), journal=journal)
    gh.fail = [("UpdateComment", "fail")]
    assert target.publish(job({"A1": ans("second")}), journal=journal)["failed"] == ["A1"]
    assert journal.state()[rk(journal, "A1")]["node"]
    report = target.publish(job({}), journal=journal)
    assert report["deleted"] == ["A1"] and not gh.replies(journal.state()["note:A1"]["node"])


def test_answer_keys_are_untrusted(gh, target, journal):
    target.setup(request(), journal=journal)
    report = target.publish(job({SUMMARY_ITEM: ans("x"), "nope": ans("y"), "A1": "not a dict", "A2": ans("ok")}), journal=journal)
    assert report["created"] == [rk(journal, "A2")] and not report["failed"]
    with pytest.raises(ValueError):
        target.setup(request(note(SUMMARY_ITEM, "clash")), journal=Journal(journal.root.parent / "other"))


def test_duplicates_of_our_own_comment_are_deleted_keeping_the_journals(gh, target, journal):
    report = target.setup(request(), journal=journal)
    d = report["discussion"]
    a1 = journal.state()["note:A1"]["node"]
    dup = gh._AddComment({"discussion": d, "body": gh.comments[a1]["body"], "replyTo": None})["addDiscussionComment"]["comment"]["id"]
    report = target.setup(request(), journal=journal)
    assert report["deduped"] == ["note:A1"] and gh.comments[dup]["deleted"] and not gh.comments[a1]["deleted"]


def test_a_refused_token_is_minted_again_once(gh, journal, tmp_path):
    minted = []

    class Token:
        def __call__(self):
            return f"t{len(minted)}"

        def invalidate(self):
            minted.append(1)

    t = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=Token(), graphql=gh, sleep=lambda s: None)
    gh.fail = [("Repo", "auth")]
    t.setup(request(), journal=journal)
    assert minted == [1]


def test_a_rate_limited_read_waits(gh, journal):
    slept = []
    t = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=gh, sleep=slept.append)
    gh.fail = [("Repo", "rate")]
    t.setup(request(), journal=journal)
    assert slept and slept[0] >= 1.0


def test_replies_and_comments_are_read_past_the_first_page(journal, tmp_path):
    gh = FakeGitHub(page=2)
    t = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=gh, sleep=lambda s: None)
    t.setup(request(), journal=journal)
    readers = [f"d-r{i}" for i in range(5)]
    for r in readers:
        t.publish(PublishJob(request=request(), answers={"A1": ans(f"from {r}")}, reader=r, display_name=r), journal=journal)
    j2 = Journal(tmp_path / "fresh")  # a journal that lost everything: every node must be found by listing
    t.setup(request(), journal=j2)
    t.publish(PublishJob(request=request(), answers={"A1": ans("from d-r4")}, reader="d-r4", display_name="d-r4"), journal=j2)
    assert len(gh.writes) == 1 + 4 + 5 and len(t._comments(journal.state()["discussion"]["node"])[1]["replies"]) == 5


def test_more_ways_to_reach_people_or_hide_text_are_defused():
    from annoquest_server.publish import safe_text

    t = safe_text("see GH-12 and https://github.com/o/r/issues/3 \u202eevil")
    assert "GH-12" not in t and "github.com" not in t and "\u202e" not in t
    assert display_name("ana@example.org") == "A reader"
    assert display_name("A > B") == "A &gt; B"


def test_the_pacer_tolerates_a_corrupt_file_and_shares_the_minute(tmp_path):
    p = tmp_path / "pace.json"
    p.write_text("{not json")
    now = [0.0]
    pacer = Pacer(p, per_minute=4, gap=0, share=0.5, sleep=lambda s: now.__setitem__(0, now[0] + s), clock=lambda: now[0])
    pacer.acquire("a")
    pacer.acquire("a")
    pacer.acquire("b")
    assert now[0] == 0.0
    pacer.acquire("a")  # "a" has used its half of the minute
    assert now[0] >= 60.0


def test_a_check_counts_only_for_the_repository_it_ran_on(tmp_path):
    from annoquest_server.publish import check_passed, record_check

    record_check(tmp_path, "gh", {"passed": True, "repo": "o/r"})
    assert check_passed(tmp_path, "gh", "o/r") and not check_passed(tmp_path, "gh", "o/other")


# ---- what the second review found -----------------------------------------


def test_a_query_for_a_deleted_id_is_null_not_a_failure(monkeypatch):
    import json
    import urllib.request

    from annoquest_server.publish import GitHubError, http_graphql

    gone = {"data": {"node": None}, "errors": [{"type": "NOT_FOUND", "path": ["node"], "message": "Could not resolve to a node"}]}
    monkeypatch.setattr(urllib.request, "urlopen", lambda req, timeout: _Resp(json.dumps(gone).encode()))
    assert http_graphql("t", "query Q { node }", {}) == {"node": None}
    with pytest.raises(GitHubError) as e:
        http_graphql("t", "mutation M { x }", {})
    assert e.value.kind == "fail"


def test_a_request_never_reuses_another_targets_nodes(tmp_path):
    from annoquest_server.publish import binding, record_check, setup_request

    ga, gb = FakeGitHub(), FakeGitHub()
    ta = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=ga, sleep=lambda s: None)
    tb = GitHubDiscussionTarget("o/other", "Annotations", secret=SECRET, token=lambda: "t", graphql=gb, sleep=lambda s: None)
    record_check(tmp_path, "A", {"passed": True, "repo": "o/r"})
    record_check(tmp_path, "B", {"passed": True, "repo": "o/other"})
    ta.setup(request(), journal=Journal(tmp_path / "unused"))  # A's Discussion exists; the request is not bound
    assert binding(tmp_path, RID) is None
    report = setup_request(tmp_path, request(), "B", tb)
    assert report["discussion"] in gb.discussions and binding(tmp_path, RID) == "B"


def test_a_failed_setup_leaves_the_request_unbound(gh, target, tmp_path):
    from annoquest_server.publish import binding, record_check, setup_request

    record_check(tmp_path, "gh", {"passed": True, "repo": "o/r"})
    with pytest.raises(ValueError):
        setup_request(tmp_path, request(note("A1", "x" * 61_000)), "gh", target)
    assert binding(tmp_path, RID) is None and gh.writes == []  # checked before anything was written


def test_a_discussion_deleted_on_github_stops_everything_until_the_owner_recreates_it(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    target.publish(job({"A1": ans("hi")}), journal=journal)
    gh.discussions[d]["deleted"] = True
    with pytest.raises(NotReady):
        target.setup(request(), journal=journal)
    with pytest.raises(NotReady):
        target.publish(job({"A1": ans("hi")}), journal=journal)
    d2 = target.setup(request(), journal=journal, recreate=True)["discussion"]
    assert d2 != d and len(gh.tops(d2)) == 4
    assert target.publish(job({"A1": ans("hi")}), journal=journal)["created"] == [rk(journal, "A1")]


def test_a_duplicate_that_cannot_be_deleted_is_reported_not_raised(gh, target, journal):
    d = target.setup(request(), journal=journal)["discussion"]
    target.publish(job({"A1": ans("hi")}), journal=journal)
    mine = gh.comments[journal.state()[rk(journal, "A1")]["node"]]
    gh._AddComment({"discussion": d, "body": mine["body"], "replyTo": mine["parent"]})
    gh.fail = [("DeleteComment", "fail")]
    report = target.publish(job({"A1": ans("hi")}), journal=journal)
    assert any("not deleted" in f for f in report["flagged"])


def test_a_lost_journal_does_not_undo_a_moderators_edit(gh, target, journal, tmp_path):
    target.setup(request(), journal=journal)
    n = journal.state()["note:A1"]["node"]
    body = gh.comments[n]["body"].replace("First note", "First note (edited by a moderator)")
    gh.comments[n]["body"] = body  # the bot's body, edited by an admin; the marker is still there
    report = target.setup(request(), journal=Journal(tmp_path / "lost"))
    assert "note:A1" in report["flagged"] and gh.comments[n]["body"] == body


def test_after_a_lost_journal_the_duplicate_with_replies_is_kept(gh, target, journal, tmp_path):
    d = target.setup(request(), journal=journal)["discussion"]
    old = journal.state()["note:A1"]["node"]
    new = gh._AddComment({"discussion": d, "body": gh.comments[old]["body"], "replyTo": None})["addDiscussionComment"]["comment"]["id"]
    gh._AddComment({"discussion": d, "body": "a reply", "replyTo": new})
    target.setup(request(), journal=Journal(tmp_path / "lost"))
    assert gh.comments[old]["deleted"] and not gh.comments[new]["deleted"]


def test_names_keep_emoji_and_never_show_a_long_email():
    assert display_name("a" * 70 + "@example.org") == "A reader"
    assert "‍" in display_name("Ana 👩‍💻")


def test_the_check_refuses_a_public_repository_and_only_the_latest_result_counts(tmp_path):
    from annoquest_server.publish import check_passed, record_check

    t = GitHubDiscussionTarget("o/r", "Annotations", secret=SECRET, token=lambda: "t", graphql=FakeGitHub(visibility="PUBLIC"), sleep=lambda s: None)
    with pytest.raises(NotReady):
        t.check()
    record_check(tmp_path, "gh", {"passed": True, "repo": "o/r"})
    record_check(tmp_path, "gh", {"passed": False, "repo": "o/r"})
    assert not check_passed(tmp_path, "gh", "o/r")


def test_the_pacer_shares_the_hour_and_can_refuse_to_wait(tmp_path):
    from annoquest_server.publish import GitHubError

    now = [0.0]
    pacer = Pacer(tmp_path / "pace.json", per_minute=100, per_hour=4, gap=0, sleep=lambda s: now.__setitem__(0, now[0] + s), clock=lambda: now[0])
    pacer.acquire("a")
    pacer.acquire("a")
    with pytest.raises(GitHubError) as e:
        pacer.acquire("a", max_wait=60)  # "a" has used its half of the hour
    assert e.value.kind == "retry"
    pacer.acquire("b")
    assert now[0] == 0.0


def test_markers_are_domain_separated():
    import hashlib
    import hmac

    assert tag(SECRET, "request", RID) != hmac.new(SECRET, RID.encode(), hashlib.sha256).hexdigest()[:20]


def test_a_malformed_app_key_is_a_github_error(monkeypatch):
    pytest.importorskip("jwt")
    from annoquest_server.publish import GitHubError, app_token

    with pytest.raises(GitHubError) as e:
        app_token(42, "not a key", "o/r")._bearer()
    assert e.value.kind == "fail"
