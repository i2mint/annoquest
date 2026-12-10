"""Submit: a reader's answers, copied to the publish target the owner bound to the request
(docs/adr/0001-publish-targets.md). The service behind ``POST .../publish``, the owner's controls,
and the workers.

A submission is written once, numbered per reader, before anything else happens: it is what the
reader chose to send, as the viewer folded it, so a GitHub outage can delay the copy but never lose
it. Publishing then runs in a worker, never in the HTTP handler:

- **One publisher per (request, reader)**: a non-blocking lease on ``leases/<reader>.lock``. The
  holder publishes the latest submission, and looks again after letting go, so a submission written
  while it held the lease is never stranded. Workers run in a small pool.
- **Runs** are journalled per reader (``runs/<reader>/``): started; done (with the target's report);
  failed (a refusal that retrying cannot fix); stopped (GitHub unavailable or rate limited, the
  pacer would wait too long, or the owner's stop switch), with a time before which it is not
  retried (doubling, up to an hour); requeued (the owner's setup, reset or approval, or the reader
  submitting the same again, after a failure or a partial copy). A resumer thread starts what is
  due every minute.
- **Limits**: submissions per reader per hour, replies per submission, a stop switch per request
  (``switch/``, checked before every write), and the owner's approval of a reader in public mode.
  That a request needs approval is stored (``approval-required.json``, written by a public reader
  app at the first submission), so no process can publish an unapproved reader by being configured
  differently. An approval names the reader's name: a new name waits for a new approval.

Layout under ``publish/<request id>/`` (beside the binding, the places and the target's journal)::

    submissions/<reader>/<NNNNNN>.json   {"n", "answers", "name", "at", "atEpoch"}   write-once
    runs/<reader>/...                    a Journal of the reader's runs
    approvals/<reader>/...               a Journal of the owner's approvals, by name
    approval-required.json               written once, by a public reader app
    switch/...                           a Journal of the stop switch; the latest entry wins
    leases/<reader>.lock                 the publisher's lease

Reader keys are the store's (a salted hash of the identity, or of the device id), so no identity
appears in a path, and only an HMAC of them reaches GitHub. What a reader is told is a reason code
(``setup``, ``refused``, ``server``, ``unavailable``), never the server's or GitHub's own text,
which only the owner sees.
"""

from __future__ import annotations

import fcntl
import json
import logging
import re
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from .publish import (
    BODY_MAX,
    RESUMABLE,
    GitHubError,
    Journal,
    NotReady,
    PublishJob,
    Target,
    binding,
    current_place,
    halting,
    journal_for,
    lease,
    plain_name,
    publish_dir,
    reader_journal,
    target_config,
)
from .store import Store, _write_once, valid_id

_log = logging.getLogger(__name__)

#: A reader key as the store makes them (``store.reader_key``): what the owner passes to approve or reset.
READER_KEY = re.compile(r"^[0-9a-f]{16}$")
#: The longest a stopped run waits before it is tried again.
MAX_BACKOFF = 3600.0
#: Workers publishing at once, per process.
WORKERS = 4


class SubmitRefused(Exception):
    """A submission the server will not take: `status` is the HTTP status to answer with."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status, self.detail = status, detail


def _pool(workers: int = WORKERS) -> Callable[[Callable[[], None]], None]:
    pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="annoquest-publish")
    return lambda fn: void(pool.submit(fn))


def void(_: object) -> None:
    return None


@contextmanager
def _try_lease(path: Path) -> Iterator[bool]:
    """An exclusive lock on `path` if it is free now (never waits); yields whether it was taken."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def clean_answers(request: dict, answers: object, *, max_replies: int) -> dict:
    """The answers a submission may carry (case 1): for the request's items only, in the viewer's
    `Answer` shape, each field checked. The seam for another kind of submission (`Publishing.accept`)."""
    if not isinstance(answers, dict):
        raise SubmitRefused(400, "answers must be an object, by item id")
    item_ids = {i["id"] for i in request.get("items") or []}
    out = {}
    for k, a in answers.items():
        if k not in item_ids or not isinstance(a, dict):
            continue
        v, c, at, rev = a.get("value"), a.get("comment"), a.get("at"), a.get("rev")
        if not (v is None or v is True or isinstance(v, str) or (isinstance(v, list) and all(isinstance(x, str) for x in v))):
            raise SubmitRefused(400, f"answer {k}: value is not an annoquest answer value")
        if (isinstance(v, str) and len(v) > 200) or (isinstance(v, list) and (len(v) > 50 or any(len(x) > 200 for x in v))):
            raise SubmitRefused(400, f"answer {k}: value too long")
        if c is not None and not isinstance(c, str):
            raise SubmitRefused(400, f"answer {k}: comment is not text")
        if c is not None and len(c) > BODY_MAX:
            raise SubmitRefused(413, f"answer {k}: over {BODY_MAX} characters")
        out[k] = {
            **({"value": v} if v is not None else {}),
            **({"comment": c} if c is not None else {}),
            **({"at": at} if isinstance(at, str) and len(at) <= 40 else {}),
            **({"rev": rev} if isinstance(rev, int) and not isinstance(rev, bool) else {}),
        }
    if sum(1 for a in out.values() if str(a.get("comment") or "").strip()) + 1 > max_replies:
        raise SubmitRefused(413, f"Too many answers to copy at once (at most {max_replies - 1} with text).")
    return out


def _reason(e: BaseException) -> str:
    """What a reader is told about a failure: a code, never the text (which may hold paths or GitHub's words)."""
    if isinstance(e, NotReady):
        return "setup"
    if isinstance(e, GitHubError):
        return "unavailable" if e.kind in RESUMABLE else "refused"
    if isinstance(e, ValueError):
        return "refused"
    return "server"


@dataclass
class Publishing:
    """Submissions and their publishing, for every request bound to one of `targets`.

    `targets` maps the operator's target names to factories (`publish.load_targets`). `spawn` runs a
    worker (a small thread pool by default; tests run it inline). `public`: this process is a
    public reader app, so a reader waits for the owner's approval (and the request is marked so,
    for every other process). `accept` checks a submission's payload (`clean_answers`: case 1).
    """

    root: Path
    targets: dict[str, Callable[[], Target]]
    public: bool = False
    spawn: Callable[[Callable[[], None]], None] | None = None
    clock: Callable[[], float] = time.time
    #: Submissions one reader may make to one request in an hour.
    per_hour: int = 12
    #: Replies one submission may hold (answers with text, plus the summary).
    max_replies: int = 200
    #: The longest a write waits for the pacer before the run stops, to be resumed later.
    max_wait: float = 120.0
    accept: Callable[..., dict] = clean_answers
    _built: dict[str, Target] = field(default_factory=dict, init=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    def __post_init__(self) -> None:
        self.root = Path(self.root)
        self.store = Store(self.root)
        if self.spawn is None:
            self.spawn = _pool()

    # ---- where things are ----
    def _dir(self, rid: str) -> Path:
        return publish_dir(self.root, rid)

    def _subs(self, rid: str, reader: str) -> Path:
        return self._dir(rid) / "submissions" / reader

    def _runs(self, rid: str, reader: str) -> Journal:
        return Journal(self._dir(rid) / "runs" / reader)

    def _target(self, name: str) -> Target:
        with self._lock:
            if name not in self._built:
                make = self.targets.get(name)
                if make is None:
                    raise NotReady(f"target {name!r} is not configured on this server")
                t = make()
                if hasattr(t, "max_wait"):
                    t.max_wait = self.max_wait  # a worker never waits on the pacer for long: it stops and resumes
                self._built[name] = t
            return self._built[name]

    # ---- the binding, as readers see it ----
    def bound(self, rid: str) -> dict | None:
        """Where a request's submissions go, or None when it is not bound to a target of this server."""
        name = binding(self.root, rid) if valid_id(rid) else None
        if not name or name not in self.targets:
            return None
        c = target_config(self.root).get(name, {})
        return {"target": name, "kind": c.get("kind"), "where": c.get("repo")}

    def stopped(self, rid: str) -> bool:
        entries = Journal(self._dir(rid) / "switch").entries()
        return bool(entries and entries[-1].get("stopped"))

    def needs_approval(self, rid: str) -> bool:
        return self.public or (self._dir(rid) / "approval-required.json").is_file()

    def approved(self, rid: str, reader: str) -> bool:
        """Whether the reader's latest submission may be published: no approval needed, or the owner
        approved this reader under the name it carries."""
        if not self.needs_approval(rid):
            return True
        sub = self.latest(rid, reader)
        names = {e.get("name") for e in Journal(self._dir(rid) / "approvals" / reader).entries()}
        return bool(sub) and sub.get("name") in names

    # ---- submissions ----
    def _submissions(self, rid: str, reader: str) -> list[dict]:
        d = self._subs(rid, reader)
        out = []
        for p in sorted(d.glob("*.json")) if d.is_dir() else []:
            try:
                out.append(json.loads(p.read_text(encoding="utf-8")))
            except ValueError:
                continue
        return out

    def latest(self, rid: str, reader: str) -> dict | None:
        subs = self._submissions(rid, reader)
        return subs[-1] if subs else None

    def submit(self, request: dict, *, reader: str, name: str | None, answers: object) -> dict:
        """Store one submission (write-once, numbered) and start publishing it. Returns the reader's state.

        Refused (`SubmitRefused`) when the request is not bound, the answers are malformed or too many,
        or the reader is over the hourly limit. Submitting what was last submitted stores nothing new;
        after a failure or a partial copy it asks for the copy to be made again."""
        rid = request["id"]
        if not self.bound(rid):
            raise SubmitRefused(404, "Submitting is not set up for this request.")
        clean = self.accept(request, answers, max_replies=self.max_replies)
        shown = plain_name(name)  # escaped when rendered, never before
        subs = self._submissions(rid, reader)
        now = self.clock()
        if sum(1 for s in subs if now - float(s.get("atEpoch") or 0) < 3600) >= self.per_hour:
            raise SubmitRefused(429, f"At most {self.per_hour} submissions an hour: your answers are saved, submit again later.")
        if self.public:
            _write_once(self._dir(rid) / "approval-required.json", {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))})
        last = subs[-1] if subs else None
        if last and last.get("answers") == clean and last.get("name") == shown:
            self._requeue_if_unfinished(rid, reader, why="submitted again")
        else:
            d = self._subs(rid, reader)
            for _ in range(20):  # a concurrent submit may take the number: take the next
                n = max([0, *(int(p.stem) for p in d.glob("*.json") if p.stem.isdigit())] if d.is_dir() else [0]) + 1
                if _write_once(d / f"{n:06d}.json", {"n": n, "answers": clean, "name": shown, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), "atEpoch": now}):
                    break
            else:
                raise SubmitRefused(503, "Could not store the submission; try again.")
        if self.pending(rid, reader):
            self.spawn(lambda: self.run(rid, reader))
        return self.status(rid, reader)

    # ---- state ----
    def _last_run(self, rid: str, reader: str, n: int) -> dict | None:
        return next((e for e in reversed(self._runs(rid, reader).entries()) if e.get("n") == n), None)

    def _unfinished(self, run: dict | None) -> bool:
        """A run that ended without copying everything: failed, or done with problems."""
        return bool(run) and (run["op"] == "failed" or (run["op"] == "done" and bool((run.get("report") or {}).get("problems"))))

    def _requeue_if_unfinished(self, rid: str, reader: str, *, why: str) -> bool:
        sub = self.latest(rid, reader)
        if not sub or not self._unfinished(self._last_run(rid, reader, sub["n"])):
            return False
        self._runs(rid, reader).append({"key": "run", "n": sub["n"], "op": "requeued", "why": why})
        return True

    def requeue(self, rid: str, *, why: str, every: bool = False) -> int:
        """After the owner's setup or reset: copy again every reader's latest submission that failed or
        was copied only in part (`every`: all of them, as after ``--recreate``, whose new Discussion has
        no replies yet). Returns how many were requeued."""
        n = 0
        for reader in self.readers(rid):
            sub = self.latest(rid, reader)
            if every and sub and (self._last_run(rid, reader, sub["n"]) or {}).get("op") == "done":
                self._runs(rid, reader).append({"key": "run", "n": sub["n"], "op": "requeued", "why": why})
                requeued = True
            else:
                requeued = self._requeue_if_unfinished(rid, reader, why=why)
            if requeued:
                n += 1
                if self.pending(rid, reader):
                    self.spawn(lambda reader=reader: self.run(rid, reader))
        return n

    def status(self, rid: str, reader: str, *, for_reader: bool = False) -> dict:
        """What the reader is told: what they last submitted and how its copy is going.

        ``state``: ``none`` (nothing submitted), ``waiting-approval``, ``paused`` (the owner's stop
        switch, or the target is gone from this server), ``queued``, ``publishing``, ``retrying``
        (stopped by GitHub, resumed later), ``done`` (``problems`` lists items not copied) or
        ``failed``. For a reader (`for_reader`), the why is a reason code, never the text."""
        out: dict = {**(self.bound(rid) or {}), "state": "none"}
        sub = self.latest(rid, reader)
        if not sub:
            return out
        out["submitted"] = {k: sub[k] for k in ("n", "at", "answers", "name")}
        run = self._last_run(rid, reader, sub["n"])
        op = run and run.get("op")
        why = (run or {}).get("reason" if for_reader else "why")
        if op == "done":
            problems = (run.get("report") or {}).get("problems") or {}
            out |= {"state": "done", "at": run.get("at"), "problems": {k: "refused" for k in problems} if for_reader else problems}
        elif op == "failed":
            out |= {"state": "failed", "why": why}
        elif self.stopped(rid) or not self.bound(rid):
            out["state"] = "paused"
        elif not self.approved(rid, reader):
            out["state"] = "waiting-approval"
        elif op == "stopped":
            out |= {"state": "retrying", "why": why}
        else:
            out["state"] = "publishing" if op == "started" else "queued"
        return out

    def pending(self, rid: str, reader: str) -> bool:
        """Whether the reader's latest submission still has to be published (and may be, now)."""
        sub = self.latest(rid, reader)
        if not sub or self.stopped(rid) or not self.bound(rid) or not self.approved(rid, reader):
            return False
        run = self._last_run(rid, reader, sub["n"])
        return not run or run.get("op") not in ("done", "failed")

    def due(self, rid: str, reader: str) -> bool:
        """Pending, and not waiting out a stopped run's backoff."""
        if not self.pending(rid, reader):
            return False
        run = self._last_run(rid, reader, self.latest(rid, reader)["n"])
        return not run or run.get("op") != "stopped" or self.clock() >= float(run.get("retryAt") or 0)

    # ---- the worker ----
    def run(self, rid: str, reader: str) -> None:
        """Publish the reader's latest submission, if no other worker is: never raises."""
        try:
            self._run(rid, reader)
        except Exception:  # noqa: BLE001 - a worker must never die silently, nor take the server down
            _log.exception("publishing %s for one reader failed", rid)

    def _run(self, rid: str, reader: str) -> None:
        for _ in range(10):  # each pass publishes the latest; a later submission means one more pass
            with _try_lease(self._dir(rid) / "leases" / f"{reader}.lock") as mine:
                if not mine:
                    return  # the holder publishes the latest, and looks again when it lets go
                stopped_now = False
                while self.pending(rid, reader):
                    stopped_now = self._publish_latest(rid, reader)
                    if stopped_now:
                        break
            # Let go, then look again: a submission written while we held the lease is ours to publish.
            if stopped_now or not self.pending(rid, reader):
                return

    def _publish_latest(self, rid: str, reader: str) -> bool:
        """One run. Returns True when it stopped, to be resumed later."""
        sub = self.latest(rid, reader)
        runs = self._runs(rid, reader)
        rec = self.store.get_request(rid)
        name = binding(self.root, rid)
        if not rec or not name:
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": "the request or its binding is gone", "reason": "setup"})
            return False
        runs.append({"key": "run", "n": sub["n"], "op": "started"})
        try:
            target = self._target(name)
            job = PublishJob(request=rec["request"], answers=sub["answers"], reader=reader, display_name=sub["name"])
            with halting(lambda: self.stopped(rid)):
                report = target.publish(job, journal=reader_journal(self.root, rid, name, target.place(), reader))
        except GitHubError as e:
            if e.kind in RESUMABLE:
                streak = 0
                for prev in reversed(runs.entries()):
                    if prev.get("n") != sub["n"] or prev.get("op") not in ("stopped", "started"):
                        break
                    streak += prev.get("op") == "stopped"
                wait = min(MAX_BACKOFF, 60.0 * 2**streak)
                runs.append({"key": "run", "n": sub["n"], "op": "stopped", "why": str(e), "reason": _reason(e), "retryAt": self.clock() + wait})
                return True
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": str(e), "reason": _reason(e)})
            return False
        except (NotReady, ValueError, ImportError, OSError) as e:
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": str(e), "reason": _reason(e)})
            return False
        runs.append({"key": "run", "n": sub["n"], "op": "done", "report": report})
        return False

    def readers(self, rid: str) -> list[str]:
        d = self._dir(rid) / "submissions"
        return sorted(p.name for p in d.iterdir() if p.is_dir() and READER_KEY.match(p.name)) if d.is_dir() else []

    def resume_all(self) -> int:
        """Start a worker for every reader whose latest submission is due. Returns how many."""
        base = self.root / "publish"
        n = 0
        for d in sorted(base.iterdir()) if base.is_dir() else []:
            if not valid_id(d.name) or not self.bound(d.name) or self.stopped(d.name):
                continue
            for reader in self.readers(d.name):
                if self.due(d.name, reader):
                    self.spawn(lambda rid=d.name, reader=reader: self.run(rid, reader))
                    n += 1
        return n

    def start_resumer(self, every: float = 60.0) -> threading.Thread:
        """A daemon thread that starts due work now and every `every` seconds."""

        def loop() -> None:
            while True:
                try:
                    self.resume_all()
                except Exception:  # noqa: BLE001 - the resumer outlives any one failure
                    _log.exception("resuming publishing failed")
                time.sleep(every)

        t = threading.Thread(target=loop, daemon=True, name="annoquest-publish-resumer")
        t.start()
        return t

    # ---- the owner's controls ----
    def approve(self, rid: str, reader: str, *, by: str | None = None) -> dict:
        """Let a reader's submissions be published under the name of their latest one, and publish it now."""
        if not READER_KEY.match(reader):
            raise ValueError(f"not a reader key: {reader!r}")
        sub = self.latest(rid, reader)
        if not sub:
            raise ValueError("this reader has submitted nothing")
        Journal(self._dir(rid) / "approvals" / reader).append({"key": "approval", "op": "done", "name": sub.get("name"), "n": sub["n"], "by": by})
        if self.pending(rid, reader):
            self.spawn(lambda: self.run(rid, reader))
        return self.status(rid, reader)

    def set_stopped(self, rid: str, stopped: bool, *, by: str | None = None) -> bool:
        """The stop switch: while on, submissions are stored and nothing is written (a run in progress
        stops before its next write). Off resumes them."""
        Journal(self._dir(rid) / "switch").append({"key": "switch", "op": "done", "stopped": bool(stopped), "by": by})
        if not stopped:
            for reader in self.readers(rid):
                if self.pending(rid, reader):
                    self.spawn(lambda reader=reader: self.run(rid, reader))
        return self.stopped(rid)

    def _journal(self, rid: str, reader: str | None = None) -> tuple[Target, Journal]:
        name = binding(self.root, rid)
        if not name:
            raise NotReady(f"request {rid} is not bound to a target")
        target = self._target(name)
        place = target.place()
        return target, (journal_for(self.root, rid, name, place) if reader is None else reader_journal(self.root, rid, name, place, reader))

    def reset(self, rid: str, key: str, *, reader: str | None = None) -> str:
        """Clear a flagged or gone note (or, with `reader`, one of that reader's replies), then copy
        again what that left undone: see `Target.reset`."""
        if reader is not None and not READER_KEY.match(reader):
            raise ValueError(f"not a reader key: {reader!r}")
        lock = self._dir(rid) / ("setup.lock" if reader is None else f"leases/{reader}.lock")
        with lease(lock):
            target, journal = self._journal(rid, reader)
            done = target.reset(key, journal=journal)
        self.requeue(rid, why=f"reset {key}")
        return done

    def overview(self, rid: str) -> dict:
        """The owner's view of one request's publishing: the switch, every reader's latest submission
        (what they wrote, so an approval is informed) and its state, and what is flagged (a note or a
        reply changed or deleted on GitHub). Reads files only, never GitHub."""
        b = self.bound(rid)
        if not b:
            return {"bound": False}
        problems: dict[str, str] = {}
        replies: dict[str, dict[str, str]] = {}
        place = current_place(self.root, rid)
        if place:
            notes = journal_for(self.root, rid, b["target"], place)
            for k, s in notes.state().items():
                if s["op"] in ("flagged", "gone", "failed"):
                    problems[k] = f"{s['op']}: {s.get('why') or ''}".strip(": ")
            rdirs = Path(notes.root) / "readers"
            for rdir in sorted(rdirs.iterdir()) if rdirs.is_dir() else []:
                own: dict[str, dict] = {}
                for e in Journal(rdir).entries():
                    own.setdefault(e["key"], {}).update(op=e["op"], why=e.get("why"))
                flagged = {k: f"{s['op']}: {s.get('why') or ''}".strip(": ") for k, s in own.items() if s["op"] in ("flagged", "gone", "failed")}
                if flagged:
                    replies[rdir.name] = flagged
        readers = []
        for reader in self.readers(rid):
            st = self.status(rid, reader)
            sub = st.get("submitted") or {}
            readers.append(
                {
                    "reader": reader,
                    "name": sub.get("name"),
                    "n": sub.get("n"),
                    "at": sub.get("at"),
                    "answers": sub.get("answers") or {},
                    "state": st["state"],
                    "why": st.get("why"),
                    "problems": st.get("problems") or {},
                    "approved": self.approved(rid, reader),
                    "flagged": replies.get(reader, {}),
                }
            )
        return {"bound": True, **b, "stopped": self.stopped(rid), "public": self.needs_approval(rid), "notes": problems, "readers": readers}
