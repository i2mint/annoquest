"""Publish targets (docs/adr/0001-publish-targets.md): on Submit, the server copies a reader's
answers to a target the owner bound to the request. annoquest's store stays the record; a target
holds a copy the server can always redo or refuse.

The first target is a GitHub Discussion, written by a GitHub App on the reader's behalf
(`GitHubDiscussionTarget`). For a request of pre-indexed notes (case 1), `setup` makes one
Discussion per request with a top-level comment per note (and one, first, for answers without
text), and `publish` puts a reader's answers under them as replies.

What makes it safe to retry:

- **A journal** (`Journal`): an intent before every GitHub write and its result after. Its fold
  keeps, per key, the node, the last confirmed body hash and the hashes of writes not yet
  confirmed, so a write whose answer was lost is still recognised as ours. A create whose result
  was lost is found again by listing the container (never by search, which lags) and matching the
  bot's own marker; a dedupe pass deletes the bot's own duplicates of a marker, keeping the one
  the journal holds (else the oldest).
- **Markers** carry HMACs under the server's secret (domain-separated; the reader's is per
  request), never the ids themselves, and count only on the bot's own comments.
- **Rendering** never trusts a reader's text: names are one escaped line, HTML is escaped, and
  mentions, references, links to GitHub and images are defused, so nobody is notified and nothing
  fakes the attribution line or a marker. A rendered body over GitHub's limit is refused before
  anything is written.
- **Pacing** (`Pacer`): one write budget for the whole server, under a file lock, well below
  GitHub's secondary limits, with a share per request; rate limits hold every caller.
- **Errors** are retried only when retrying can help (network, 5xx, rate limits); a refused write
  is recorded with its reason and the rest carries on.

Seams: `graphql` (the standard-library transport, or the tests' in-memory fake), `token` (an App
installation token from `app_token`, which needs the `github` extra, or a fixed token in tests),
`ours` (how a node is recognised as the target's own). New target kinds register in
`TARGET_KINDS`.

Invariant: one writer per journal key at a time (the owner's setup holds the request's setup
lease; a reader's publish will hold that reader's lease), so the entries of one key are in order.
"""

from __future__ import annotations

import fcntl
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import unicodedata
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from .store import _write_once

GITHUB_GRAPHQL = "https://api.github.com/graphql"
#: The longest display name posted; longer ones are cut.
NAME_MAX = 60
#: The longest body posted; GitHub's own limit is 65,536 characters.
BODY_MAX = 60_000
#: The longest wait on a rate limit before a job stops (to resume later) rather than sleep on.
MAX_HOLD = 900.0
#: Shown in place of a note the request no longer has.
REMOVED_NOTE = "*(removed from the request)*"
SUMMARY_ITEM = "_answers"
_DELETE = "delete"  # the pending "hash" of a withdrawal in flight

Graphql = Callable[[str, str, dict], dict]
"""``graphql(token, query, variables) -> data``; raises `GitHubError`."""


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---------------------------------------------------------------------------
# Errors


class GitHubError(Exception):
    """A GitHub call that did not succeed.

    ``kind``: ``retry`` (network, 5xx: try again), ``rate`` (a rate limit: wait ``wait`` seconds,
    then try again), ``auth`` (the token was refused: mint a new one once), ``fail`` (refused for
    good: not found, forbidden, invalid, locked). ``ambiguous``: the write may have happened.
    """

    def __init__(self, kind: str, message: str, *, wait: float = 0.0, ambiguous: bool = False):
        super().__init__(message)
        self.kind, self.wait, self.ambiguous = kind, wait, ambiguous


#: The kinds of `GitHubError` that stop a publish to be resumed later, rather than fail an item.
#: (A token refused twice in a row is not one of them: `_call` turns it into ``fail``.)
RESUMABLE = ("retry", "rate", "auth")


class Halted(Exception):
    """The owner's stop switch, seen before a write: the run stops there, to resume when switched on again."""


class NotReady(Exception):
    """The request is not bound, not set up, or its target has not passed its check."""


def _rate_wait(headers) -> float:
    """Seconds to wait after a rate-limit answer: `retry-after`, else the reset time, else a minute."""
    try:
        if headers.get("retry-after"):
            return max(1.0, float(headers["retry-after"]))
        if headers.get("x-ratelimit-remaining") == "0" and headers.get("x-ratelimit-reset"):
            return max(1.0, float(headers["x-ratelimit-reset"]) - time.time())
    except (TypeError, ValueError):
        pass
    return 60.0


def _http_error(e: urllib.error.HTTPError, *, write: bool) -> GitHubError:
    text = e.read().decode("utf-8", "replace")[:500]
    if e.code == 401:
        return GitHubError("auth", f"401: {text}")
    if e.code in (403, 429) and ("rate limit" in text.lower() or e.headers.get("retry-after")):
        return GitHubError("rate", f"{e.code}: {text}", wait=_rate_wait(e.headers))
    if e.code >= 500:
        return GitHubError("retry", f"{e.code}: {text}", ambiguous=write)
    return GitHubError("fail", f"{e.code}: {text}")


def http_graphql(token: str, query: str, variables: dict, *, url: str = GITHUB_GRAPHQL, timeout: float = 30.0) -> dict:
    """POST a GraphQL query to GitHub with the standard library; the ``data`` of the answer."""
    mutation = query.lstrip().startswith("mutation")
    req = urllib.request.Request(
        url,
        data=json.dumps({"query": query, "variables": variables}).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "annoquest-server"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode("utf-8") or "{}")
            headers = resp.headers
    except urllib.error.HTTPError as e:
        raise _http_error(e, write=mutation) from e
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
        raise GitHubError("retry", f"network: {e}", ambiguous=mutation) from e
    errors = body.get("errors") or []
    if errors and not mutation and body.get("data") is not None and all(x.get("type") == "NOT_FOUND" for x in errors):
        return body["data"]  # a query for an id that is gone: GitHub answers null *and* NOT_FOUND
    if errors:
        # A secondary rate limit can come back as HTTP 200 with the error in `errors`.
        msg = "; ".join(str(x.get("message", x)) for x in errors)[:500]
        types = {x.get("type") for x in errors}
        if "RATE_LIMITED" in types or "rate limit" in msg.lower():
            raise GitHubError("rate", msg, wait=_rate_wait(headers))
        raise GitHubError("fail", msg)
    return body.get("data") or {}


class AppToken:
    """Installation tokens for a GitHub App installed on `repo`, minted when the last nears expiry.

    `app` is the App's id or its slug (looked up, publicly, on first use). Needs PyJWT with
    cryptography (``pip install 'annoquest-server[github]'``) to sign the App's JWT. Every failure
    is a `GitHubError`: an App not installed on `repo` is ``fail``.
    """

    def __init__(self, app: str | int, private_key_pem: str, repo: str, *, api: str = "https://api.github.com"):
        try:
            import jwt  # PyJWT
        except ImportError as e:  # pragma: no cover - depends on the extra
            raise ImportError("Publishing to GitHub as an App needs PyJWT: pip install 'annoquest-server[github]'") from e
        self._jwt, self._app, self._pem, self._repo, self._api = jwt, app, private_key_pem, repo, api
        self._app_id: int | None = int(app) if str(app).isdigit() else None
        self._token: str | None = None
        self._until = 0.0
        self._installation: int | None = None

    def _rest(self, method: str, path: str, bearer: str | None) -> dict:
        auth = {"Authorization": f"Bearer {bearer}"} if bearer else {}
        req = urllib.request.Request(f"{self._api}{path}", method=method, headers={"Accept": "application/vnd.github+json", "User-Agent": "annoquest-server", **auth})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as e:
            if e.code == 404:
                raise GitHubError("fail", f"{path}: not found (is the App installed on {self._repo}?)") from e
            raise _http_error(e, write=False) from e
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            raise GitHubError("retry", f"network: {e}") from e

    def _bearer(self) -> str:
        if self._app_id is None:
            self._app_id = int(self._rest("GET", f"/apps/{self._app}", None)["id"])
        now = int(time.time())
        try:
            return self._jwt.encode({"iat": now - 60, "exp": now + 540, "iss": str(self._app_id)}, self._pem, algorithm="RS256")
        except Exception as e:  # a malformed key: PyJWT and cryptography raise their own types
            raise GitHubError("fail", f"signing the App's token with its private key: {e}") from e

    def invalidate(self) -> None:
        """Forget the current token (it was refused): the next call mints a new one."""
        self._token, self._until = None, 0.0

    def __call__(self) -> str:
        if self._token and time.time() < self._until - 300:
            return self._token
        if self._installation is None:
            self._installation = int(self._rest("GET", f"/repos/{self._repo}/installation", self._bearer())["id"])
        try:
            got = self._rest("POST", f"/app/installations/{self._installation}/access_tokens", self._bearer())
        except GitHubError:
            self._installation = None  # reinstalled (a transfer makes a new installation): look it up again next time
            raise
        self._token, self._until = got["token"], time.time() + 3300
        return self._token


def app_token(app: str | int, private_key_pem: str, repo: str) -> AppToken:
    """A token provider for a GitHub App installed on `repo` (see `AppToken`)."""
    return AppToken(app, private_key_pem, repo)


# ---------------------------------------------------------------------------
# The journal, the lease and the pacer


def _fold(state: dict[str, dict], e: dict) -> None:
    """Fold one journal entry into the per-key state: ``op``, ``node`` (carried forward), ``hash``
    (the last confirmed body), ``pending`` (hashes written but not confirmed), ``why``."""
    s = state.setdefault(e["key"], {"op": None, "node": None, "hash": None, "pending": []})
    s["op"], s["why"] = e["op"], e.get("why")
    if e.get("node"):
        s["node"] = e["node"]
    if e["op"] == "intent":
        s["pending"] = [*s["pending"], e["hash"]]
    elif e["op"] == "done":
        s["hash"], s["pending"] = e["hash"], []
    elif e["op"] in ("flagged", "gone", "deleted"):
        s["pending"] = []
        if e["op"] == "deleted":
            s["node"] = None


@dataclass
class Journal:
    """Append-only entries under ``root`` (one write-once file each); the state is a fold of them.

    File names are strictly increasing nanosecond stamps within a process; across processes, the
    entries of one key come from one writer at a time (see the module's invariant).

    With a `parent`, the journal reads the parent's entries and its own, in stamp order, and
    writes only its own: a reader's journal sees the setup's notes without one reader's entries
    ever being read for another's.
    """

    root: Path
    parent: Journal | None = None
    _last: int = field(default=0, init=False, repr=False)

    def _files(self) -> list[Path]:
        d = Path(self.root)
        own = list(d.glob("*.json")) if d.is_dir() else []
        return sorted([*own, *(self.parent._files() if self.parent else [])], key=lambda p: p.name)

    def append(self, entry: dict, state: dict | None = None) -> None:
        """Write `entry`; fold it into `state` too, when given, so a caller's snapshot stays current."""
        d = Path(self.root)
        newest = max((int(p.stem.split("-")[0]) for p in self._files()), default=0)
        self._last = max(time.time_ns(), self._last + 1, newest + 1)
        if not _write_once(d / f"{self._last:020d}-{secrets.token_hex(3)}.json", {**entry, "at": _now()}):
            raise OSError("journal entry not written")
        if state is not None:
            _fold(state, entry)

    def entries(self) -> list[dict]:
        return [json.loads(p.read_text(encoding="utf-8")) for p in self._files()]

    def state(self) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for e in self.entries():
            _fold(out, e)
        return out


@contextmanager
def lease(path: Path) -> Iterator[None]:
    """Hold an exclusive lock on `path` (blocking); the OS releases it if the process dies."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a+") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


@dataclass
class Pacer:
    """One write budget for the whole server (every request, every process), kept in a locked file.

    Defaults are well below GitHub's secondary limits (80 creations a minute, 500 an hour), so the
    owner's other use of the App keeps room. One request (`key`) may use at most `share` of the
    minute's budget, so a busy request cannot starve the others. `hold` makes every caller wait
    (after a rate limit).
    """

    path: Path
    per_minute: int = 20
    per_hour: int = 300
    share: float = 0.5
    gap: float = 1.0
    sleep: Callable[[float], None] = time.sleep
    clock: Callable[[], float] = time.time

    def _read(self) -> dict:
        try:
            s = json.loads(Path(self.path).read_text())
            return s if isinstance(s, dict) and isinstance(s.get("writes"), list) else {"writes": [], "hold": 0.0}
        except (OSError, ValueError):
            return {"writes": [], "hold": 0.0}

    def _save(self, s: dict) -> None:
        p = Path(self.path)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".{p.name}.{secrets.token_hex(4)}.tmp")
        tmp.write_text(json.dumps(s))
        os.replace(tmp, p)

    def _wait(self, key: str | None) -> float:
        with lease(Path(self.path).with_suffix(".lock")):
            s = self._read()
            now = self.clock()
            writes = [w for w in s["writes"] if isinstance(w, list) and len(w) == 2 and now - w[0] < 3600]
            last_min = [w for w in writes if now - w[0] < 60]
            mine = [w for w in last_min if key is not None and w[1] == key]
            waits = [s.get("hold", 0.0) - now]
            if writes:
                waits.append(writes[-1][0] + self.gap - now)
            if len(last_min) >= self.per_minute:
                waits.append(last_min[0][0] + 60 - now)
            if key is not None and len(mine) >= max(1, int(self.per_minute * self.share)):
                waits.append(mine[0][0] + 60 - now)
            mine_hour = [w for w in writes if key is not None and w[1] == key]
            if key is not None and len(mine_hour) >= max(1, int(self.per_hour * self.share)):
                waits.append(mine_hour[0][0] + 3600 - now)
            if len(writes) >= self.per_hour:
                waits.append(writes[0][0] + 3600 - now)
            wait = max(waits)
            if wait <= 0:
                writes.append([now, key])
            self._save({"writes": writes, "hold": s.get("hold", 0.0)})
            return max(0.0, wait)

    def acquire(self, key: str | None = None, *, max_wait: float | None = None) -> None:
        """Wait for a write slot (for `key`, a request id), then take it. A wait longer than
        `max_wait` raises a ``retry`` `GitHubError`: the job stops, to be resumed later."""
        waited = 0.0
        while (wait := self._wait(key)) > 0:
            if max_wait is not None and waited + wait > max_wait:
                raise GitHubError("retry", f"the write budget is spent for {wait:.0f}s: stopping, to resume later")
            self.sleep(wait)
            waited += wait

    def held(self) -> float:
        """Seconds left on the current hold (0 when none)."""
        with lease(Path(self.path).with_suffix(".lock")):
            return max(0.0, self._read().get("hold", 0.0) - self.clock())

    def hold(self, seconds: float) -> None:
        with lease(Path(self.path).with_suffix(".lock")):
            s = self._read()
            s["hold"] = max(s.get("hold", 0.0), self.clock() + seconds)
            self._save(s)


# ---------------------------------------------------------------------------
# Markers and rendering


def tag(secret: bytes, *parts: str) -> str:
    """An HMAC of `parts` under the server's secret, domain-separated from the secret's other uses."""
    msg = "\n".join(("annoquest-marker", *parts)).encode("utf-8")
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()[:20]


_MARKER = re.compile(r"^<!-- annoquest (\{[^\n]*\}) -->$")


def marker(**fields: str) -> str:
    return f"<!-- annoquest {json.dumps(fields, sort_keys=True, separators=(',', ':'))} -->"


def read_marker(body: str) -> dict | None:
    """The marker on a body's last line (where the templates put it), or None."""
    lines = (body or "").rstrip().splitlines()
    m = _MARKER.match(lines[-1]) if lines else None
    try:
        return json.loads(m.group(1)) if m else None
    except ValueError:
        return None


_ZW = "⁠"  # word joiner: invisible, and breaks @mentions, references, GitHub links and images
_INVISIBLE = {"Cf", "Cc", "Zl", "Zp", "Co", "Cs"}


def _visible(text: str, *, keep: str = "\n\t") -> str:
    """Drop control, format (bidi overrides, zero-width), separator and private-use characters."""
    return "".join(c for c in text if c in keep or unicodedata.category(c) not in _INVISIBLE)


def safe_text(text: str) -> str:
    """A reader's text as Markdown that renders as written but cannot act: no HTML, no mentions,
    no references or links to GitHub items, no images."""
    t = _visible(str(text or "").replace("\r\n", "\n").replace("\r", "\n"), keep="\n\t\u200d")
    t = t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    t = re.sub(r"@(?=[A-Za-z0-9])", "@" + _ZW, t)
    t = re.sub(r"#(?=\d)", "#" + _ZW, t)
    t = re.sub(r"(?i)\bGH-(?=\d)", lambda m: m.group(0) + _ZW, t)
    t = re.sub(r"(?i)github\.com", lambda m: m.group(0)[:6] + _ZW + m.group(0)[6:], t)
    t = t.replace("![", "!" + _ZW + "[")
    return t


_EMAILISH = re.compile(r"\S+@\S+\.\S+")


def plain_name(name: str | None) -> str:
    """A name as one line of visible text, at most `NAME_MAX` characters; never an email address (then "A reader")."""
    n = " ".join(_visible(str(name or ""), keep="\u200d").split())
    return "A reader" if not n or _EMAILISH.search(n) else n[:NAME_MAX]


def display_name(name: str | None) -> str:
    """A name as one escaped line of plain text, at most `NAME_MAX` characters; never an email address."""
    n = plain_name(name)
    n = re.sub(r"([\\`*_{}\[\]()#+\-.!|~])", r"\\\1", n)
    return safe_text(n)


def _quote_block(text: str) -> str:
    return "\n".join("> " + line for line in safe_text(text).splitlines() or [""])


def note_body(item: dict, rtag: str) -> str:
    quote = ((item.get("target") or {}).get("quote") or {}).get("exact")
    parts = [f"**{safe_text(item['id'])}**" + (f" · {safe_text(item['title'])}" if item.get("title") else "")]
    if quote:
        parts.append(_quote_block(quote))
    parts.append(safe_text(item.get("prompt", "")))
    parts.append(marker(r=rtag, i=item["id"]))
    return "\n\n".join(parts)


def removed_body(item_id: str, rtag: str) -> str:
    return "\n\n".join([f"**{safe_text(item_id)}**", REMOVED_NOTE, marker(r=rtag, i=item_id)])


def summary_body(rtag: str) -> str:
    return "\n\n".join(["Answers without a comment, one reply per reader.", marker(r=rtag, i=SUMMARY_ITEM)])


def discussion_body(rtag: str) -> str:
    """Fixed text: the Discussion is created once and never edited (its title carries the request's title)."""
    return "\n\n".join(["One comment per note, and readers' replies under each, posted through annoquest.", marker(r=rtag)])


def _answer_text(answer: dict) -> str:
    v = answer.get("value")
    value = "" if v is None or v is True else ", ".join(str(x) for x in v) if isinstance(v, list) else str(v)
    comment = str(answer.get("comment") or "").strip()
    if value and comment:
        return f"**{safe_text(value)}**: {safe_text(comment)}"
    return safe_text(comment) if comment else safe_text(value) or "✓"


def reply_body(name: str, text: str, *, rtag: str, item: str, ktag: str) -> str:
    return "\n\n".join([f"**{display_name(name)}** (via annoquest)", text, marker(r=rtag, i=item, k=ktag)])


def _hash(body: str) -> str:
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]


def _has_text(a: dict) -> bool:
    return bool(str(a.get("comment") or "").strip())


# ---------------------------------------------------------------------------
# The target


@dataclass(frozen=True)
class PublishJob:
    """One reader's submission, to publish. `reader` is their key (it reaches GitHub only as an HMAC)."""

    request: dict
    answers: dict
    reader: str
    display_name: str
    author: str = "bot"  # who posts; "reader" (option A, their own token) is not built


class Target(Protocol):
    """A publish target: idempotent, recorded in the journal it is given."""

    def check(self) -> dict: ...
    def place(self) -> str: ...
    def setup(self, request: dict, *, journal: Journal) -> dict: ...
    def publish(self, job: PublishJob, *, journal: Journal) -> dict: ...
    def reset(self, key: str, *, journal: Journal) -> str: ...


_PACE_KEY: ContextVar[str | None] = ContextVar("annoquest_pace_key", default=None)
_HALT: ContextVar[Callable[[], bool] | None] = ContextVar("annoquest_halt", default=None)
"""Asked before every write of a publish: true stops the run there (the owner's stop switch), to resume later."""


@contextmanager
def halting(should_stop: Callable[[], bool]) -> Iterator[None]:
    """Within this block, a write first asks `should_stop()`; true raises `Halted`."""
    token = _HALT.set(should_stop)
    try:
        yield
    finally:
        _HALT.reset(token)
"""The request a write is paced for: per call context, so one target may serve several threads."""

_NODE = "id body viewerDidAuthor isMinimized"
Q_REPO = """query Repo($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id visibility discussionCategories(first: 50) { nodes { id name } } }
}"""
Q_DISCUSSIONS = """query Discussions($owner: String!, $name: String!, $category: ID!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: 50, after: $after, categoryId: $category, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor } nodes { id url body viewerDidAuthor comments { totalCount } }
    }
  }
}"""
Q_DISCUSSION = """query Discussion($id: ID!) { node(id: $id) { ... on Discussion { id } } }"""
Q_COMMENTS = f"""query Comments($id: ID!, $after: String) {{
  node(id: $id) {{ ... on Discussion {{ comments(first: 100, after: $after) {{
    pageInfo {{ hasNextPage endCursor }}
    nodes {{ {_NODE} replies(first: 100) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {_NODE} }} }} }}
  }} }} }}
}}"""
Q_REPLIES = f"""query Replies($id: ID!, $after: String) {{
  node(id: $id) {{ ... on DiscussionComment {{ replies(first: 100, after: $after) {{ pageInfo {{ hasNextPage endCursor }} nodes {{ {_NODE} }} }} }} }}
}}"""
Q_COMMENT = f"""query Comment($id: ID!) {{ node(id: $id) {{ ... on DiscussionComment {{ {_NODE} }} }} }}"""
M_CREATE_DISCUSSION = """mutation CreateDiscussion($repo: ID!, $category: ID!, $title: String!, $body: String!) {
  createDiscussion(input: {repositoryId: $repo, categoryId: $category, title: $title, body: $body}) { discussion { id url } }
}"""
M_ADD_COMMENT = """mutation AddComment($discussion: ID!, $body: String!, $replyTo: ID) {
  addDiscussionComment(input: {discussionId: $discussion, body: $body, replyToId: $replyTo}) { comment { id url } }
}"""
M_UPDATE_COMMENT = """mutation UpdateComment($id: ID!, $body: String!) { updateDiscussionComment(input: {commentId: $id, body: $body}) { comment { id } } }"""
M_DELETE_COMMENT = """mutation DeleteComment($id: ID!) { deleteDiscussionComment(input: {id: $id}) { comment { id } } }"""
M_DELETE_DISCUSSION = """mutation DeleteDiscussion($id: ID!) { deleteDiscussion(input: {id: $id}) { discussion { id } } }"""


def _by_author(node: dict) -> bool:
    return bool(node.get("viewerDidAuthor"))


@dataclass
class GitHubDiscussionTarget:
    """Pre-indexed notes as a GitHub Discussion: a comment per note, readers' replies under each.

    `repo` is ``owner/name``, `category` a discussion category's name. `secret` is the server's
    secret (for the markers' HMACs). A public repository is refused unless `allow_public`.
    """

    repo: str
    category: str
    secret: bytes
    token: Callable[[], str]
    graphql: Graphql = http_graphql
    pacer: Pacer | None = None
    allow_public: bool = False
    #: How a listed node is recognised as the target's own (the App's bot wrote it).
    ours: Callable[[dict], bool] = _by_author
    #: How long to wait before listing again after a write whose outcome is unknown (then twice that).
    settle: float = 5.0
    attempts: int = 5
    sleep: Callable[[float], None] = time.sleep
    _repo: dict | None = field(default=None, init=False, repr=False)
    #: The longest a write waits for the pacer before the job stops (to resume later); None waits.
    max_wait: float | None = None

    # ---- calls ----
    def _call(self, query: str, variables: dict, *, write: bool = False) -> dict:
        """One call, retried while retrying can help; a write waits its turn in the pacer."""
        refreshed = False
        for attempt in range(self.attempts):
            halt = _HALT.get()
            if write and halt and halt():
                raise Halted("stopped by the owner")
            if write and self.pacer:
                self.pacer.acquire(_PACE_KEY.get(), max_wait=self.max_wait)
            if write and halt and halt():  # the pacer may have waited: ask again just before writing
                raise Halted("stopped by the owner")
            try:
                return self.graphql(self.token(), query, variables)
            except GitHubError as e:
                if e.kind == "auth" and not refreshed:
                    refreshed = True
                    getattr(self.token, "invalidate", lambda: None)()
                    continue
                if e.kind == "auth":  # a fresh token refused too: the App lost access, which waiting will not fix
                    raise GitHubError("fail", f"the App's token is refused: {e}") from e
                if e.kind == "rate":
                    if e.wait > MAX_HOLD or (self.max_wait is not None and e.wait > self.max_wait):
                        if self.pacer:
                            self.pacer.hold(e.wait)
                        raise GitHubError("retry", f"rate limited for {e.wait:.0f}s: stopping, to resume later") from e
                    if self.pacer:
                        self.pacer.hold(e.wait)
                        self.sleep(self.pacer.held())
                    else:
                        self.sleep(e.wait)
                    continue
                if e.kind == "retry" and not e.ambiguous and attempt + 1 < self.attempts:
                    self.sleep(min(60.0, 2.0**attempt))
                    continue
                raise
        raise GitHubError("retry", "gave up after retries")

    def _info(self) -> dict:
        if self._repo is None:
            owner, name = self.repo.split("/", 1)
            r = self._call(Q_REPO, {"owner": owner, "name": name})["repository"]
            cat = next((c["id"] for c in r["discussionCategories"]["nodes"] if c["name"] == self.category), None)
            if cat is None:
                raise GitHubError("fail", f"{self.repo} has no discussion category named {self.category!r}")
            self._repo = {"id": r["id"], "visibility": r["visibility"], "category": cat, "owner": owner, "name": name}
        return self._repo

    def place(self) -> str:
        """Where this target writes, by an id that survives a rename or a transfer: the repository's node id."""
        return self._info()["id"]

    def _discussions(self) -> list[dict]:
        """Every discussion of the category, oldest first."""
        info = self._info()
        out, after = [], None
        while True:
            d = self._call(Q_DISCUSSIONS, {"owner": info["owner"], "name": info["name"], "category": info["category"], "after": after})["repository"]["discussions"]
            out += d["nodes"]
            if not d["pageInfo"]["hasNextPage"]:
                return out
            after = d["pageInfo"]["endCursor"]

    def _live_discussion(self, journal: Journal, state: dict, *, record: bool = True) -> str:
        """The journal's Discussion, checked on GitHub; one deleted there is journalled as gone (only by
        the setup's writer, `record`: a reader's journal never writes the Discussion's key, which
        would outlive the owner's `--recreate`)."""
        s = state.get("discussion") or {}
        if s.get("op") == "gone":
            raise NotReady("the Discussion was deleted on GitHub: run publish-setup with --recreate to make a new one")
        if not s.get("node"):
            raise NotReady("not set up: run publish-setup first")
        n = self._call(Q_DISCUSSION, {"id": s["node"]}).get("node")
        if n is None:
            if record:
                journal.append({"op": "gone", "key": "discussion", "node": s["node"], "why": "deleted on GitHub"}, state)
            raise NotReady("the Discussion was deleted on GitHub: run publish-setup with --recreate to make a new one")
        if "id" not in n:
            raise GitHubError("fail", f"{s['node']} is not a discussion")
        return s["node"]

    def _replies_after(self, comment: str, after: str | None) -> list[dict]:
        out = []
        while after:
            r = self._call(Q_REPLIES, {"id": comment, "after": after})["node"]["replies"]
            out += r["nodes"]
            after = r["pageInfo"]["endCursor"] if r["pageInfo"]["hasNextPage"] else None
        return out

    def _comments(self, discussion: str) -> list[dict]:
        """Every top-level comment, each with all its replies (both paginated)."""
        out, after = [], None
        while True:
            c = self._call(Q_COMMENTS, {"id": discussion, "after": after})["node"]["comments"]
            for n in c["nodes"]:
                r = n["replies"]
                n["replies"] = r["nodes"] + (self._replies_after(n["id"], r["pageInfo"]["endCursor"]) if r["pageInfo"]["hasNextPage"] else [])
            out += c["nodes"]
            if not c["pageInfo"]["hasNextPage"]:
                return out
            after = c["pageInfo"]["endCursor"]

    def _comment(self, node: str) -> dict | None:
        """A comment as GitHub has it now; None when it is gone. A node of another type is an error, never 'gone'."""
        n = self._call(Q_COMMENT, {"id": node}).get("node")
        if n is None:
            return None
        if "id" not in n:
            raise GitHubError("fail", f"{node} is not a discussion comment")
        return n

    def _matching(self, nodes: list[dict], want: dict) -> list[dict]:
        """The target's own nodes whose marker is exactly `want`, oldest first (as listed)."""
        return [n for n in nodes if self.ours(n) and read_marker(n.get("body", "")) == want]

    # ---- the one write path ----
    def _ensure(self, journal: Journal, state: dict, key: str, body: str, *, create: Callable[[], str], find: Callable[[bool], dict | None], report: dict, editable: bool = True) -> str | None:
        """Make the node at `key` say `body`: create it once, update it while it is ours, leave it if someone changed it on GitHub.

        `find(fresh)` returns the target's own node with this key's marker, from the current listing
        (or a new one, when `fresh`): it is asked before any create, so a lost journal never duplicates.
        """
        if len(body) > BODY_MAX:
            raise ValueError(f"{key}: {len(body)} characters, over the {BODY_MAX} a comment may have")
        h = _hash(body)
        s = state.get(key)
        if s and s["op"] == "gone":
            report["flagged"].append(key)
            return None  # deleted on GitHub: never recreated without the owner
        if s and s["op"] == "flagged":
            report["flagged"].append(key)
            return s["node"]
        if s and s["node"] and _DELETE in s["pending"] and self._comment(s["node"]) is None:  # a withdrawal that went through
            journal.append({"op": "deleted", "key": key, "node": s["node"]}, state)
            s = state[key]
        if not s or (not s["node"] and s["op"] in ("intent", "failed")):
            found = find(bool(s))  # look before creating (afresh when a create's result is unknown)
            if found:
                seen = _hash(found["body"])
                if s is None and seen != h:  # ours, but the journal never saw this body: maybe moderated, so leave it
                    journal.append({"op": "flagged", "key": key, "node": found["id"], "why": "found with a body this journal never wrote"}, state)
                    report["flagged"].append(key)
                    return found["id"]
                journal.append({"op": "done", "key": key, "node": found["id"], "hash": seen}, state)
                s = state[key]
        if s and s["node"]:
            if not editable or (s["hash"] == h and not s["pending"]):
                return s["node"]
            now = self._comment(s["node"])
            if now is None:
                journal.append({"op": "gone", "key": key, "node": s["node"], "why": "deleted on GitHub"}, state)
                report["flagged"].append(key)
                return None
            current = _hash(now["body"])
            if now.get("isMinimized") or current not in {s["hash"], *s["pending"]}:
                journal.append({"op": "flagged", "key": key, "node": s["node"], "why": "changed or hidden on GitHub"}, state)
                report["flagged"].append(key)
                return s["node"]
            if current != h:
                journal.append({"op": "intent", "key": key, "node": s["node"], "hash": h}, state)
                try:
                    self._call(M_UPDATE_COMMENT, {"id": s["node"], "body": body}, write=True)
                except GitHubError as e:
                    journal.append({"op": "failed", "key": key, "why": str(e)}, state)
                    raise
                report["updated"].append(key)
            journal.append({"op": "done", "key": key, "node": s["node"], "hash": h}, state)
            return s["node"]
        journal.append({"op": "intent", "key": key, "hash": h}, state)
        try:
            node = create()
        except GitHubError as e:
            found = None
            if e.ambiguous:
                for wait in (self.settle, 2 * self.settle):
                    self.sleep(wait)
                    if found := find(True):
                        break
            if not found:
                journal.append({"op": "failed", "key": key, "why": str(e)}, state)
                raise
            node = found["id"]
        journal.append({"op": "done", "key": key, "node": node, "hash": h}, state)
        report["created"].append(key)
        return node

    def _dedupe(self, journal: Journal, state: dict, nodes: list[dict], key_of: Callable[[dict], str | None], delete: str, report: dict) -> None:
        """Delete the target's own duplicates of a marker: keep the journal's node, else the oldest with
        replies, else the oldest; never delete one with replies. A failed delete is reported, never raised."""
        groups: dict[str, list[dict]] = {}
        for n in nodes:
            k = key_of(n) if self.ours(n) else None
            if k:
                groups.setdefault(k, []).append(n)
        for k, ns in groups.items():
            s = state.get(k) or {}
            ids = [n["id"] for n in ns]
            if s.get("op") in ("deleted", "gone") or (s.get("node") and s["node"] not in ids):
                continue  # the journal says there is none, or holds a node not listed: leave it to the owner
            busy = [n["id"] for n in ns if n.get("replies") or (n.get("comments") or {}).get("totalCount")]
            keep = s.get("node") or (busy or ids)[0]
            for n in ns:
                if n["id"] == keep:
                    continue
                if n["id"] in busy:
                    report["flagged"].append(f"{k} (a duplicate with replies, kept)")
                    continue
                try:
                    self._call(delete, {"id": n["id"]}, write=True)
                    report.setdefault("deduped", []).append(k)
                except GitHubError as e:
                    if e.kind in RESUMABLE:
                        raise  # resumed later; the duplicate is found again then
                    report["flagged"].append(f"{k} (a duplicate not deleted: {e})")

    # ---- the live check ----
    def check(self) -> dict:
        """What the design assumes, against the real API: create a discussion, a comment and a reply
        with real template bodies; read them back (authorship, markers, exact bodies); update a
        reply; delete it; delete the discussion."""
        info = self._info()
        if info["visibility"] != "PRIVATE" and not self.allow_public:
            raise NotReady(f"{self.repo} is {info['visibility'].lower()}: this target is not configured for a public repository (allow_public)")
        _PACE_KEY.set("check")
        mk = tag(self.secret, "check", secrets.token_hex(4))
        tricky = 'A "quote" & <tag> @someone #1 GH-2 github.com/o/r/issues/1 ![i](x) \\ é \u202e'
        top_body = note_body({"id": "C1", "prompt": tricky, "target": {"quote": {"exact": "a passage"}}}, mk)
        reply1 = reply_body("Ana \u202e <b>", safe_text(tricky), rtag=mk, item="C1", ktag="k")
        reply2 = reply_body("Ana", "changed", rtag=mk, item="C1", ktag="k")
        ok: dict = {}
        d_id = None
        try:
            try:
                d_id = self._call(M_CREATE_DISCUSSION, {"repo": info["id"], "category": info["category"], "title": "annoquest check (deleted at once)", "body": discussion_body(mk)}, write=True)["createDiscussion"]["discussion"]["id"]
            except GitHubError as e:
                if not e.ambiguous:
                    raise
                self.sleep(self.settle)
                found = self._matching(self._discussions(), {"r": mk})
                if not found:
                    raise
                d_id = found[0]["id"]
            top = self._call(M_ADD_COMMENT, {"discussion": d_id, "body": top_body, "replyTo": None}, write=True)["addDiscussionComment"]["comment"]["id"]
            rep = self._call(M_ADD_COMMENT, {"discussion": d_id, "body": reply1, "replyTo": top}, write=True)["addDiscussionComment"]["comment"]["id"]
            ok["lists_discussions"] = any(n["id"] == d_id and self.ours(n) for n in self._discussions())
            listed = self._comments(d_id)
            t = next((n for n in listed if n["id"] == top), None)
            r = next((n for n in (t or {}).get("replies", []) if n["id"] == rep), None)
            ok["authored_by_us"] = bool(t and r and self.ours(t) and self.ours(r))
            ok["bodies_round_trip"] = bool(t and r and t["body"] == top_body and r["body"] == reply1)
            ok["keeps_marker"] = bool(r and read_marker(r["body"]) == {"r": mk, "i": "C1", "k": "k"})
            self._call(M_UPDATE_COMMENT, {"id": rep, "body": reply2}, write=True)
            ok["updates_own_comment"] = (self._comment(rep) or {}).get("body") == reply2
            self._call(M_DELETE_COMMENT, {"id": rep}, write=True)
            ok["deletes_own_reply"] = self._comment(rep) is None
        finally:
            if d_id:
                try:
                    self._call(M_DELETE_DISCUSSION, {"id": d_id}, write=True)
                except GitHubError as e:
                    ok["cleanup"] = f"the check discussion was not deleted: {e}"
        return {"passed": bool(ok) and all(v is True for v in ok.values()), **ok, "repo": self.repo, "visibility": info["visibility"]}

    # ---- setup ----
    def setup(self, request: dict, *, journal: Journal, recreate: bool = False) -> dict:
        """Reconcile the Discussion with this revision of the request: idempotent, run by the owner.

        A Discussion deleted on GitHub is made again only with `recreate` (readers' replies are not reposted
        until they submit again)."""
        info = self._info()
        if info["visibility"] != "PRIVATE" and not self.allow_public:
            raise NotReady(f"{self.repo} is {info['visibility'].lower()}: this target is not configured for a public repository (allow_public)")
        items = request.get("items") or []
        if any(i["id"] == SUMMARY_ITEM for i in items):
            raise ValueError(f"an item may not be called {SUMMARY_ITEM!r}")
        _PACE_KEY.set(request["id"])
        rtag = tag(self.secret, "request", request["id"])
        report: dict = {"created": [], "updated": [], "flagged": [], "failed": [], "errors": {}}
        notes = {SUMMARY_ITEM: summary_body(rtag), **{i["id"]: note_body(i, rtag) for i in items}}
        too_long = sorted(k for k, b in notes.items() if len(b) > BODY_MAX)
        if too_long:
            raise ValueError(f"too long to post (over {BODY_MAX} characters once rendered): {', '.join(too_long)}")
        state = journal.state()
        if recreate and (state.get("discussion") or {}).get("node") and state["discussion"]["op"] != "gone":
            try:  # a reader's publish may have been the one to find it deleted (in their own journal)
                self._live_discussion(journal, state)
            except NotReady:
                pass  # now journalled as gone here too
        if recreate and (state.get("discussion") or {}).get("op") == "gone":
            for key, s in list(state.items()):
                if s["node"] or key == "discussion":
                    journal.append({"op": "deleted", "key": key, "node": s["node"], "why": "the Discussion was recreated"}, state)

        def create_discussion() -> str:
            title = f"Notes: {_visible(str(request.get('title', '')), keep='')}"[:250]
            return self._call(M_CREATE_DISCUSSION, {"repo": info["id"], "category": info["category"], "title": title, "body": discussion_body(rtag)}, write=True)["createDiscussion"]["discussion"]["id"]

        find_discussion = lambda fresh: next(iter(self._matching(self._discussions(), {"r": rtag})), None)
        if (state.get("discussion") or {}).get("node"):
            self._live_discussion(journal, state)  # raises if it was deleted on GitHub
        discussion = self._ensure(journal, state, "discussion", discussion_body(rtag), create=create_discussion, find=find_discussion, report=report, editable=False)
        if not discussion:
            raise NotReady("the Discussion was deleted on GitHub: run publish-setup with --recreate to make a new one")
        self._dedupe(journal, state, self._discussions(), lambda n: "discussion" if read_marker(n.get("body", "")) == {"r": rtag} else None, M_DELETE_DISCUSSION, report)
        cache: dict = {}

        def tops() -> list[dict]:
            if "c" not in cache:
                cache["c"] = self._comments(discussion)
            return cache["c"]

        def note_key(n: dict) -> str | None:
            m = read_marker(n.get("body", ""))
            return f"note:{m['i']}" if m and m.get("r") == rtag and set(m) == {"r", "i"} else None

        self._dedupe(journal, state, tops(), note_key, M_DELETE_COMMENT, report)
        cache.pop("c", None)  # deletions changed the listing

        def top(item_id: str, body: str) -> None:
            try:
                self._ensure(
                    journal,
                    state,
                    f"note:{item_id}",
                    body,
                    create=lambda: self._call(M_ADD_COMMENT, {"discussion": discussion, "body": body, "replyTo": None}, write=True)["addDiscussionComment"]["comment"]["id"],
                    find=lambda fresh: (fresh and cache.pop("c", None), next(iter(self._matching(tops(), {"r": rtag, "i": item_id})), None))[1],
                    report=report,
                )
            except GitHubError as e:
                report["failed"].append(f"note:{item_id}")
                report["errors"][f"note:{item_id}"] = str(e)

        for item_id, body in notes.items():  # the summary first, so it is the Discussion's first comment
            top(item_id, body)
        ids = {i["id"] for i in items}
        for key, s in list(state.items()):
            item_id = key.split(":", 1)[1] if key.startswith("note:") else None
            if item_id and item_id != SUMMARY_ITEM and item_id not in ids and s["node"]:
                top(item_id, removed_body(item_id, rtag))
        report["discussion"] = discussion
        return report

    # ---- the owner's reset ----
    def reset(self, key: str, *, journal: Journal) -> str:
        """Clear a flag (or a 'gone') on one key: re-adopt the node's current body as ours, so the next
        setup or submit writes over it; a node gone from GitHub is forgotten, so it is made again.
        Run under the lease of the journal's writer. Returns what was done."""
        state = journal.state()
        s = state.get(key)
        if not s:
            raise ValueError(f"nothing is journalled under {key!r}")
        if key == "discussion":
            raise ValueError("a deleted Discussion is made again with publish-setup --recreate")
        now = self._comment(s["node"]) if s.get("node") else None
        if now is None:
            journal.append({"op": "deleted", "key": key, "node": s.get("node"), "why": "reset by the owner: gone from GitHub"}, state)
            return "forgotten (it will be made again)"
        journal.append({"op": "done", "key": key, "node": s["node"], "hash": _hash(now["body"]), "why": "reset by the owner"}, state)
        return "re-adopted (the next write replaces it)"

    # ---- publish ----
    def publish(self, job: PublishJob, *, journal: Journal) -> dict:
        """Put one reader's answers under the notes: create, update or withdraw their replies; idempotent."""
        if job.author != "bot":
            raise NotImplementedError("only the App posts in this version (ADR 0001, option B)")
        state = journal.state()

        def live(key: str) -> str | None:
            s = state.get(key) or {}
            return s.get("node") if s.get("op") not in ("gone", "deleted") else None

        _PACE_KEY.set(job.request["id"])
        discussion = self._live_discussion(journal, state, record=False)
        rtag = tag(self.secret, "request", job.request["id"])
        ktag = tag(self.secret, "reader", job.request["id"], job.reader)
        # Reply keys name their Discussion: after `--recreate`, a reader's replies in the deleted one are not theirs to keep.
        prefix = f"reply:{hashlib.sha256(discussion.encode('utf-8')).hexdigest()[:8]}:{ktag}:"
        report: dict = {"created": [], "updated": [], "flagged": [], "failed": [], "errors": {}, "deleted": []}

        def failed(item_id: str, why: str) -> None:
            report["failed"].append(item_id)
            report["errors"][item_id] = why

        items = {i["id"] for i in job.request.get("items") or []} - {SUMMARY_ITEM}
        answers = {k: a for k, a in (job.answers or {}).items() if k in items and isinstance(a, dict)}
        with_text = {k: a for k, a in answers.items() if _has_text(a)}
        values_only = {k: a for k, a in answers.items() if k not in with_text and a.get("value") not in (None, [], "")}
        bodies = {k: reply_body(job.display_name, _answer_text(a), rtag=rtag, item=k, ktag=ktag) for k, a in with_text.items()}
        if values_only:
            lines = "\n".join(f"- **{safe_text(k)}**: {_answer_text(a)}" for k, a in sorted(values_only.items()))
            bodies[SUMMARY_ITEM] = reply_body(job.display_name, lines, rtag=rtag, item=SUMMARY_ITEM, ktag=ktag)
        too_long = sorted(k for k, b in bodies.items() if len(b) > BODY_MAX)
        if too_long:
            raise ValueError(f"too long to post (over {BODY_MAX} characters once rendered): {', '.join(too_long)}")
        cache: dict = {}

        def listing() -> list[dict]:
            if "c" not in cache:
                cache["c"] = self._comments(discussion)
            return cache["c"]

        def replies_of(parent: str) -> list[dict]:
            return next((c["replies"] for c in listing() if c["id"] == parent), [])

        def reply_key(n: dict) -> str | None:
            m = read_marker(n.get("body", ""))
            return f"{prefix}{m['i']}" if m and m.get("r") == rtag and m.get("k") == ktag else None

        self._dedupe(journal, state, [r for c in listing() for r in c["replies"]], reply_key, M_DELETE_COMMENT, report)
        cache.pop("c", None)  # deletions changed the listing
        for item_id, body in bodies.items():
            parent = live(f"note:{item_id}")
            if not parent:
                failed(item_id, "no comment for this note (run publish-setup for this revision)")
                continue
            try:
                self._ensure(
                    journal,
                    state,
                    f"{prefix}{item_id}",
                    body,
                    create=lambda parent=parent, body=body: self._call(M_ADD_COMMENT, {"discussion": discussion, "body": body, "replyTo": parent}, write=True)["addDiscussionComment"]["comment"]["id"],
                    find=lambda fresh, parent=parent, item_id=item_id: (fresh and cache.pop("c", None), next(iter(self._matching(replies_of(parent), {"r": rtag, "i": item_id, "k": ktag})), None))[1],
                    report=report,
                )
            except GitHubError as e:
                if e.kind in RESUMABLE:
                    raise  # GitHub is unavailable or the owner stopped: the whole run resumes later (the journal holds the intent)
                failed(item_id, str(e))
        # Withdrawn: a reply of this reader for an answer they no longer give is deleted (an edit would keep its history).
        for key, s in list(state.items()):
            item_id = key[len(prefix):] if key.startswith(prefix) else None
            if item_id is None or item_id in bodies or not s["node"] or s["op"] in ("gone", "flagged"):
                continue
            journal.append({"op": "intent", "key": key, "node": s["node"], "hash": _DELETE}, state)
            try:
                self._call(M_DELETE_COMMENT, {"id": s["node"]}, write=True)
            except GitHubError as e:
                if e.kind in RESUMABLE:
                    raise  # resumed later: the journal's intent makes the retry safe
                try:
                    gone = e.kind == "fail" and self._comment(s["node"]) is None  # already gone: the withdrawal holds
                except GitHubError as e2:
                    if e2.kind in RESUMABLE:
                        raise
                    gone = False
                if not gone:
                    journal.append({"op": "failed", "key": key, "why": str(e)}, state)
                    failed(item_id, str(e))
                    continue
            journal.append({"op": "deleted", "key": key, "node": s["node"]}, state)
            report["deleted"].append(item_id)
        # By item, for the reader: what was not copied, and why (the keys above are the journal's).
        moderated = {k.split(" ")[0][len(prefix) :] for k in report["flagged"] if k.startswith(prefix)}
        report["problems"] = {**{i: "changed or deleted on GitHub, so left as it is" for i in moderated}, **report["errors"]}
        # Items someone changed or deleted on GitHub: submitting again cannot change them (the owner's reset can).
        report["moderated"] = sorted(moderated - set(report["errors"]))
        return report


# ---------------------------------------------------------------------------
# The operator's targets and the owner's binding (on disk, under the data directory)

#: The operator's targets: ``{"<name>": {"kind": "github-discussion", "repo": "owner/name",
#: "category": "...", "app": "<App slug or id>", "allow_public": false}}``. The App's private key
#: is read from the environment variable named by ``key_env`` (base64 of the PEM).
TARGETS_FILE = "targets.json"
KEY_ENV = "ANNOQUEST_GITHUB_PRIVATE_KEY_B64"


def publish_dir(root: Path, request_id: str | None = None) -> Path:
    return Path(root) / "publish" / (request_id or "_server")


def _github_discussion(name: str, c: dict, *, root: Path, secret: bytes, env, graphql: Graphql) -> GitHubDiscussionTarget:
    import base64

    key_b64 = env.get(c.get("key_env", KEY_ENV))
    if not key_b64:
        raise NotReady(f"target {name}: the App's private key is not set (${c.get('key_env', KEY_ENV)})")
    pem = base64.b64decode(key_b64).decode("utf-8")
    pacer = Pacer(publish_dir(root) / "pace.json")
    return GitHubDiscussionTarget(c["repo"], c["category"], secret=secret, token=app_token(c["app"], pem, c["repo"]), graphql=graphql, pacer=pacer, allow_public=bool(c.get("allow_public")))


#: Target kinds by the name `targets.json` gives them: a new kind (a GitHub issue, …) is one entry.
TARGET_KINDS: dict[str, Callable[..., Target]] = {"github-discussion": _github_discussion}


def load_targets(root: Path, *, secret: bytes, env: dict | None = None, graphql: Graphql = http_graphql) -> dict[str, Callable[[], Target]]:
    """The operator's targets by name, each built on first use (so a missing key fails only when used)."""
    env = os.environ if env is None else env
    config = target_config(root)

    def build(name: str, c: dict) -> Callable[[], Target]:
        def make() -> Target:
            kind = TARGET_KINDS.get(c.get("kind"))
            if kind is None:
                raise ValueError(f"target {name}: unknown kind {c.get('kind')!r} (known: {', '.join(TARGET_KINDS)})")
            return kind(name, c, root=Path(root), secret=secret, env=env, graphql=graphql)

        return make

    return {name: build(name, c) for name, c in config.items()}


def _check_dir(root: Path, target: str, repo: str) -> Path:
    return publish_dir(root) / "checks" / target / hashlib.sha256(repo.encode("utf-8")).hexdigest()[:16]


def check_passed(root: Path, target: str, repo: str) -> bool:
    """Whether this target's latest live check, for this repository, passed (a changed repo needs a new check)."""
    checks = Journal(_check_dir(root, target, repo)).entries()
    return bool(checks and checks[-1].get("passed"))


def record_check(root: Path, target: str, result: dict) -> None:
    Journal(_check_dir(root, target, result.get("repo", ""))).append({"key": "check", "op": "done", **result})


def journal_for(root: Path, request_id: str, target: str, place: str) -> Journal:
    """A request's journal for one target at one place (`Target.place`: for GitHub, the repository's
    node id, which a rename or a transfer keeps): node ids never leak from one repository to another,
    and a transferred repository keeps its journal."""
    return Journal(publish_dir(root, request_id) / "journal" / f"{re.sub(r'[^A-Za-z0-9_-]', '_', target)}-{hashlib.sha256(place.encode('utf-8')).hexdigest()[:12]}")


def reader_journal(root: Path, request_id: str, target: str, place: str, reader: str) -> Journal:
    """One reader's journal: their own folder under the request's, reading the request's notes too."""
    base = journal_for(root, request_id, target, place)
    return Journal(Path(base.root) / "readers" / reader, parent=base)


def binding(root: Path, request_id: str) -> str | None:
    p = publish_dir(root, request_id) / "binding.json"
    return json.loads(p.read_text())["target"] if p.is_file() else None


def target_config(root: Path) -> dict[str, dict]:
    """The operator's targets file as written (no secrets in it): what a reader is told about where replies go."""
    p = Path(root) / TARGETS_FILE
    return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}


def setup_request(root: Path, request: dict, target_name: str, target: Target, *, recreate: bool = False) -> dict:
    """The owner's `publish-setup`, under the request's lease: refuse another target, set up, then bind for good."""
    repo = getattr(target, "repo", "")
    if not check_passed(root, target_name, repo):
        raise NotReady(f"target {target_name!r} has not passed its live check on {repo}: run publish-setup with --check first")
    d = publish_dir(root, request["id"])
    with lease(d / "setup.lock"):
        bound = binding(root, request["id"])
        if bound not in (None, target_name):
            raise NotReady(f"request {request['id']} is bound to target {bound!r}, not {target_name!r}")
        place = target.place()
        report = target.setup(request, journal=journal_for(root, request["id"], target_name, place), recreate=recreate)
        if bound is None:
            _write_once(d / "binding.json", {"target": target_name, "at": _now()})
        if current_place(root, request["id"]) != place:
            Journal(d / "places").append({"key": "place", "op": "done", "target": target_name, "place": place})
        new_generation(root, request["id"], why="recreate" if recreate else "setup")
        return report


def new_generation(root: Path, request_id: str, *, why: str) -> None:
    """Mark that the target changed under the readers' copies (a setup, a recreate, a reset): a copy made
    before it that failed or was partial is due again, and after a recreate every copy is."""
    Journal(publish_dir(root, request_id) / "generations").append({"key": "generation", "op": "done", "why": why})


def generations(root: Path, request_id: str) -> list[dict]:
    """The request's generations, oldest first (see `new_generation`)."""
    return Journal(publish_dir(root, request_id) / "generations").entries()


def current_place(root: Path, request_id: str) -> str | None:
    """Where the request's target last set it up (`Target.place`), as recorded by `setup_request`: read without GitHub."""
    entries = Journal(publish_dir(root, request_id) / "places").entries()
    return entries[-1]["place"] if entries else None
