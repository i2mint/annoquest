"""Submit: a reader's answers, copied to the publish target the owner bound to the request
(docs/adr/0001-publish-targets.md). The service behind ``POST .../publish``, the owner's controls,
and the workers.

A submission is written once, numbered per reader, before anything else happens: it is what the
reader chose to send, as the viewer folded it, so a GitHub outage can delay the copy but never lose
it. Publishing then runs in a worker, never in the HTTP handler:

- **One publisher per (request, reader)**: a non-blocking lease on ``leases/<reader>.lock``. The
  holder publishes the latest submission, and looks again after letting go, so a submission written
  while it held the lease is never stranded.
- **Runs** are journalled per reader (``runs/<reader>/``): started, done (with the target's report),
  failed (a refusal that retrying cannot fix: the reader may submit again), or stopped (GitHub is
  unavailable or rate limited, or the pacer would wait too long): a stopped run is resumed by the
  next worker, and a resumer thread looks for such work every minute.
- **Limits**: submissions per reader per hour, replies per submission, a stop switch per request
  (``switch/``), and in public mode the owner's approval of a reader's first submission
  (``approvals/<reader>.json``).

Layout under ``publish/<request id>/`` (beside the binding and the target's journal)::

    submissions/<reader>/<NNNNNN>.json   {"n", "answers", "name", "at", "atEpoch"}   write-once
    runs/<reader>/...                    a Journal of the reader's runs
    approvals/<reader>.json              the owner's approval (public mode)
    switch/...                           a Journal of the stop switch; the latest entry wins
    leases/<reader>.lock                 the publisher's lease

Reader keys are the store's (a salted hash of the identity, or of the device id), so no identity
appears in a path, and only an HMAC of them reaches GitHub.
"""

from __future__ import annotations

import fcntl
import json
import logging
import re
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from .publish import (
    BODY_MAX,
    GitHubError,
    Journal,
    NotReady,
    PublishJob,
    Target,
    binding,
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


class SubmitRefused(Exception):
    """A submission the server will not take: `status` is the HTTP status to answer with."""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status, self.detail = status, detail


def _thread(fn: Callable[[], None]) -> None:
    threading.Thread(target=fn, daemon=True, name="annoquest-publish").start()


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


def _clean_answers(answers: object, item_ids: set[str]) -> dict:
    """The answers a submission may carry: for the request's items only, in the viewer's `Answer` shape."""
    if not isinstance(answers, dict):
        raise SubmitRefused(400, "answers must be an object, by item id")
    out = {}
    for k, a in answers.items():
        if k not in item_ids or not isinstance(a, dict):
            continue
        v, c = a.get("value"), a.get("comment")
        if not (v is None or v is True or isinstance(v, str) or (isinstance(v, list) and all(isinstance(x, str) for x in v))):
            raise SubmitRefused(400, f"answer {k}: value is not an annoquest answer value")
        if c is not None and not isinstance(c, str):
            raise SubmitRefused(400, f"answer {k}: comment is not text")
        if c is not None and len(c) > BODY_MAX:
            raise SubmitRefused(413, f"answer {k}: over {BODY_MAX} characters")
        out[k] = {x: a[x] for x in ("value", "comment", "at", "rev") if x in a}
    return out


@dataclass
class Publishing:
    """Submissions and their publishing, for every request bound to one of `targets`.

    `targets` maps the operator's target names to factories (`publish.load_targets`). `spawn` runs a
    worker (a daemon thread by default; tests run it inline). `public`: a reader's first submission
    waits for the owner's approval.
    """

    root: Path
    targets: dict[str, Callable[[], Target]]
    public: bool = False
    spawn: Callable[[Callable[[], None]], None] = _thread
    clock: Callable[[], float] = time.time
    #: Submissions one reader may make to one request in an hour.
    per_hour: int = 12
    #: Replies one submission may hold (answers with text, plus the summary).
    max_replies: int = 200
    #: The longest a write waits for the pacer before the run stops, to be resumed later.
    max_wait: float = 120.0
    _built: dict[str, Target] = field(default_factory=dict, init=False, repr=False)
    _lock: threading.Lock = field(default_factory=threading.Lock, init=False, repr=False)

    def __post_init__(self) -> None:
        self.root = Path(self.root)
        self.store = Store(self.root)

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

    def approved(self, rid: str, reader: str) -> bool:
        return not self.public or (self._dir(rid) / "approvals" / f"{reader}.json").is_file()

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
        or the reader is over the hourly limit. Submitting what was last submitted stores nothing new."""
        rid = request["id"]
        if not self.bound(rid):
            raise SubmitRefused(404, "Submitting is not set up for this request.")
        clean = _clean_answers(answers, {i["id"] for i in request.get("items") or []})
        with_text = sum(1 for a in clean.values() if str(a.get("comment") or "").strip())
        if with_text + 1 > self.max_replies:
            raise SubmitRefused(413, f"Too many answers to copy at once (at most {self.max_replies - 1} with text).")
        shown = plain_name(name)  # escaped when rendered, never before
        subs = self._submissions(rid, reader)
        last = subs[-1] if subs else None
        if last and last.get("answers") == clean and last.get("name") == shown:
            self.spawn(lambda: self.run(rid, reader))  # nothing new to store; make sure it is being published
            return self.status(rid, reader)
        now = self.clock()
        if sum(1 for s in subs if now - float(s.get("atEpoch") or 0) < 3600) >= self.per_hour:
            raise SubmitRefused(429, f"At most {self.per_hour} submissions an hour: your answers are saved, submit again later.")
        d = self._subs(rid, reader)
        for _ in range(20):  # a concurrent submit may take the number: take the next
            n = max([0, *(int(p.stem) for p in d.glob("*.json") if p.stem.isdigit())] if d.is_dir() else [0]) + 1
            if _write_once(d / f"{n:06d}.json", {"n": n, "answers": clean, "name": shown, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), "atEpoch": now}):
                break
        else:
            raise SubmitRefused(503, "Could not store the submission; try again.")
        self.spawn(lambda: self.run(rid, reader))
        return self.status(rid, reader)

    # ---- state ----
    def _last_run(self, rid: str, reader: str, n: int) -> dict | None:
        return next((e for e in reversed(self._runs(rid, reader).entries()) if e.get("n") == n), None)

    def status(self, rid: str, reader: str) -> dict:
        """What the reader is told: what they last submitted and how its copy is going.

        ``state``: ``none`` (nothing submitted), ``waiting-approval``, ``paused`` (the owner's stop
        switch), ``queued``, ``publishing``, ``retrying`` (stopped by GitHub, resumed later),
        ``done`` (``problems`` lists items not copied, with why) or ``failed`` (``why``)."""
        out: dict = {**(self.bound(rid) or {}), "state": "none"}
        sub = self.latest(rid, reader)
        if not sub:
            return out
        out["submitted"] = {k: sub[k] for k in ("n", "at", "answers", "name")}
        run = self._last_run(rid, reader, sub["n"])
        op = run and run.get("op")
        if op == "done":
            report = run.get("report") or {}
            item = lambda k: k.split(" ")[0].rsplit(":", 1)[-1]  # a reply's key ends with its item id
            problems = {**{item(k): "changed or deleted on GitHub: left as it is" for k in report.get("flagged", []) if isinstance(k, str)}, **(report.get("errors") or {})}
            out |= {"state": "done", "at": run.get("at"), "problems": problems}
        elif op == "failed":
            out |= {"state": "failed", "why": run.get("why")}
        elif self.stopped(rid):
            out["state"] = "paused"
        elif not self.approved(rid, reader):
            out["state"] = "waiting-approval"
        elif op == "stopped":
            out |= {"state": "retrying", "why": run.get("why")}
        else:
            out["state"] = "publishing" if op == "started" else "queued"
        return out

    def pending(self, rid: str, reader: str) -> bool:
        """Whether the reader's latest submission still has to be published (and may be, now)."""
        sub = self.latest(rid, reader)
        if not sub or self.stopped(rid) or not self.approved(rid, reader) or not self.bound(rid):
            return False
        run = self._last_run(rid, reader, sub["n"])
        return not run or run.get("op") not in ("done", "failed")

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
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": "the request or its binding is gone"})
            return False
        runs.append({"key": "run", "n": sub["n"], "op": "started"})
        try:
            target = self._target(name)
            job = PublishJob(request=rec["request"], answers=sub["answers"], reader=reader, display_name=sub["name"])
            report = target.publish(job, journal=reader_journal(self.root, rid, name, target.place(), reader))
        except GitHubError as e:
            if e.kind in ("retry", "rate", "auth"):
                runs.append({"key": "run", "n": sub["n"], "op": "stopped", "why": str(e)})
                return True
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": str(e)})
            return False
        except NotReady as e:
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": str(e)})
            return False
        except (ValueError, ImportError, OSError) as e:
            runs.append({"key": "run", "n": sub["n"], "op": "failed", "why": str(e)})
            return False
        runs.append({"key": "run", "n": sub["n"], "op": "done", "report": report})
        return False

    def readers(self, rid: str) -> list[str]:
        d = self._dir(rid) / "submissions"
        return sorted(p.name for p in d.iterdir() if p.is_dir() and READER_KEY.match(p.name)) if d.is_dir() else []

    def resume_all(self) -> int:
        """Start a worker for every reader whose latest submission is still to publish. Returns how many."""
        base = self.root / "publish"
        n = 0
        for d in sorted(base.iterdir()) if base.is_dir() else []:
            if not valid_id(d.name) or not self.bound(d.name):
                continue
            for reader in self.readers(d.name):
                if self.pending(d.name, reader):
                    self.spawn(lambda rid=d.name, reader=reader: self.run(rid, reader))
                    n += 1
        return n

    def start_resumer(self, every: float = 60.0) -> threading.Thread:
        """A daemon thread that resumes pending work now and every `every` seconds."""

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
        """Let a reader's submissions be published (public mode), and publish their latest now."""
        if not READER_KEY.match(reader):
            raise ValueError(f"not a reader key: {reader!r}")
        _write_once(self._dir(rid) / "approvals" / f"{reader}.json", {"by": by, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        self.spawn(lambda: self.run(rid, reader))
        return self.status(rid, reader)

    def set_stopped(self, rid: str, stopped: bool, *, by: str | None = None) -> bool:
        """The stop switch: while on, submissions are stored and nothing is published. Off resumes them."""
        Journal(self._dir(rid) / "switch").append({"key": "switch", "op": "done", "stopped": bool(stopped), "by": by})
        if not stopped:
            for reader in self.readers(rid):
                if self.pending(rid, reader):
                    self.spawn(lambda reader=reader: self.run(rid, reader))
        return self.stopped(rid)

    def reset(self, rid: str, key: str, *, reader: str | None = None) -> str:
        """Clear a flagged or gone note (or, with `reader`, one of that reader's replies): see `Target.reset`."""
        name = binding(self.root, rid)
        if not name:
            raise NotReady(f"request {rid} is not bound to a target")
        target = self._target(name)
        place = target.place()
        if reader is None:
            with lease(self._dir(rid) / "setup.lock"):
                return target.reset(key, journal=journal_for(self.root, rid, name, place))
        if not READER_KEY.match(reader):
            raise ValueError(f"not a reader key: {reader!r}")
        with lease(self._dir(rid) / "leases" / f"{reader}.lock"):
            return target.reset(key, journal=reader_journal(self.root, rid, name, place, reader))

    def overview(self, rid: str) -> dict:
        """The owner's view of one request's publishing: the switch, every reader's state, and what is
        flagged (a note or a reply changed or deleted on GitHub). Reads files only, never GitHub."""
        b = self.bound(rid)
        if not b:
            return {"bound": False}
        problems: dict[str, str] = {}
        replies: dict[str, dict[str, str]] = {}
        base = self._dir(rid) / "journal"
        # The target's journal at its current place: the folder written last (a repository change starts another).
        jdirs = sorted((p for p in base.glob(f"{re.sub(r'[^A-Za-z0-9_-]', '_', b['target'])}-*") if p.is_dir()), key=lambda p: p.stat().st_mtime) if base.is_dir() else []
        if jdirs:
            notes = Journal(jdirs[-1])
            for k, s in notes.state().items():
                if s["op"] in ("flagged", "gone", "failed"):
                    problems[k] = f"{s['op']}: {s.get('why') or ''}".strip(": ")
            for rdir in sorted((jdirs[-1] / "readers").iterdir()) if (jdirs[-1] / "readers").is_dir() else []:
                own: dict[str, dict] = {}
                for e in Journal(rdir).entries():
                    s = own.setdefault(e["key"], {})
                    s.update(op=e["op"], why=e.get("why"))
                flagged = {k: f"{s['op']}: {s.get('why') or ''}".strip(": ") for k, s in own.items() if s["op"] in ("flagged", "gone", "failed")}
                if flagged:
                    replies[rdir.name] = flagged
        readers = []
        for reader in self.readers(rid):
            st = self.status(rid, reader)
            sub = st.get("submitted") or {}
            readers.append({"reader": reader, "name": sub.get("name"), "n": sub.get("n"), "at": sub.get("at"), "state": st["state"], "why": st.get("why"), "problems": st.get("problems") or {}, "approved": self.approved(rid, reader), "flagged": replies.get(reader, {})})
        return {"bound": True, **b, "stopped": self.stopped(rid), "public": self.public, "notes": problems, "readers": readers}
