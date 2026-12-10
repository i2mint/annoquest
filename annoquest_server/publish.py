"""Publish targets (docs/adr/0001-publish-targets.md): on Submit, the server copies a reader's
answers to a target the owner bound to the request. annoquest's store stays the record; a target
holds a copy the server can always redo or refuse.

The first target is a GitHub Discussion, written by a GitHub App on the reader's behalf
(`GitHubDiscussionTarget`). For a request of pre-indexed notes (case 1), `setup` makes one
Discussion per request with a top-level comment per note (and one, first, for answers without
text), and `publish` puts a reader's answers under them as replies.

What makes it safe to retry:

- **A journal** (`Journal`): append-only files, an intent before every GitHub write and its
  result after. A write whose result was lost (a crash, a timeout after GitHub committed it) is
  found again by listing the container, never by search, which lags, and matching the bot's own
  marker; only then is it written again.
- **Markers** carry HMACs of the request id and the reader key under the server's secret, never
  the ids themselves (a request id is a bearer secret), and count only on the bot's own comments.
- **Rendering** never trusts a reader's text: names are one escaped line, HTML is escaped, and
  mentions, references and images are defused, so nobody is notified and nothing fakes the
  attribution line or a marker.
- **Pacing** (`Pacer`): one budget for every writer on the server, under a file lock, well below
  GitHub's secondary limits; rate-limit answers hold everyone back.
- **Errors** are retried only when retrying can help (network, 5xx, rate limits); a refused write
  is recorded with its reason and the rest carries on.

The GitHub transport (`graphql`) and the token (`token`) are keyword seams: the tests use an
in-memory fake of the GraphQL API and a fixed token. `app_token` mints an installation token for
the App (it needs the `github` extra, for signing the App's JWT).
"""

from __future__ import annotations

import fcntl
import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from .store import _write_once

GITHUB_GRAPHQL = "https://api.github.com/graphql"
#: The longest display name posted; longer ones are cut.
NAME_MAX = 60
#: The longest answer published; a longer one is refused at submit (GitHub's own limit is 65,536).
TEXT_MAX = 20_000
#: Shown in place of a note the request no longer has.
REMOVED_NOTE = "*(removed from the request)*"
SUMMARY_ITEM = "_answers"

Graphql = Callable[[str, str, dict], dict]
"""``graphql(token, query, variables) -> data``; raises `GitHubError`."""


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


class NotReady(Exception):
    """The request is not bound, not set up, stopped, or its target has not passed its check."""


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
        text = e.read().decode("utf-8", "replace")[:500]
        if e.code == 401:
            raise GitHubError("auth", f"401: {text}") from e
        if e.code in (403, 429) and ("rate limit" in text.lower() or e.headers.get("retry-after")):
            raise GitHubError("rate", f"{e.code}: {text}", wait=_rate_wait(e.headers)) from e
        if e.code >= 500:
            raise GitHubError("retry", f"{e.code}: {text}", ambiguous=mutation) from e
        raise GitHubError("fail", f"{e.code}: {text}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GitHubError("retry", f"network: {e}", ambiguous=mutation) from e
    errors = body.get("errors") or []
    if errors:
        # A secondary rate limit can come back as HTTP 200 with the error in `errors`.
        msg = "; ".join(str(x.get("message", x)) for x in errors)[:500]
        types = {x.get("type") for x in errors}
        if "RATE_LIMITED" in types or "rate limit" in msg.lower():
            raise GitHubError("rate", msg, wait=_rate_wait(headers))
        raise GitHubError("fail", msg)
    return body.get("data") or {}


def app_token(app: str | int, private_key_pem: str, repo: str, *, graphql_url: str = GITHUB_GRAPHQL) -> Callable[[], str]:
    """A token provider for a GitHub App installed on `repo`: a fresh installation token when the last is near expiry.

    `app` is the App's id or its slug (looked up, publicly). Needs PyJWT with cryptography
    (``pip install 'annoquest-server[github]'``) to sign the App's JWT.
    """
    try:
        import jwt  # PyJWT
    except ImportError as e:  # pragma: no cover - depends on the extra
        raise ImportError("Publishing to GitHub as an App needs PyJWT: pip install 'annoquest-server[github]'") from e
    api = graphql_url.rsplit("/graphql", 1)[0]

    def rest(method: str, path: str, bearer: str | None) -> dict:
        req = urllib.request.Request(f"{api}{path}", method=method, headers={"Accept": "application/vnd.github+json", "User-Agent": "annoquest-server", **({"Authorization": f"Bearer {bearer}"} if bearer else {})})
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")

    app_id = int(app) if str(app).isdigit() else int(rest("GET", f"/apps/{app}", None)["id"])
    state: dict = {"token": None, "until": 0.0, "installation": None}

    def bearer_jwt() -> str:
        now = int(time.time())
        return jwt.encode({"iat": now - 60, "exp": now + 540, "iss": str(app_id)}, private_key_pem, algorithm="RS256")

    def token() -> str:
        if state["token"] and time.time() < state["until"] - 300:
            return state["token"]
        if state["installation"] is None:
            state["installation"] = rest("GET", f"/repos/{repo}/installation", bearer_jwt())["id"]
        got = rest("POST", f"/app/installations/{state['installation']}/access_tokens", bearer_jwt())
        state["token"], state["until"] = got["token"], time.time() + 3300
        return state["token"]

    return token


# ---------------------------------------------------------------------------
# The journal, the lease and the pacer


@dataclass
class Journal:
    """Append-only entries under ``root`` (one write-once file each); the state is a fold of them.

    File names are strictly increasing nanosecond stamps, so the fold reads entries in the order
    they were written (writers of one journal hold its lease, see `lease`).
    """

    root: Path
    _last: int = field(default=0, init=False, repr=False)

    def append(self, entry: dict) -> None:
        d = Path(self.root)
        newest = max((int(p.stem.split("-")[0]) for p in d.glob("*.json")), default=0) if d.is_dir() else 0
        self._last = max(time.time_ns(), self._last + 1, newest + 1)
        if not _write_once(d / f"{self._last:020d}-{secrets.token_hex(3)}.json", {**entry, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}):
            raise OSError("journal entry not written")

    def entries(self) -> list[dict]:
        d = Path(self.root)
        return [json.loads(p.read_text(encoding="utf-8")) for p in sorted(d.glob("*.json"))] if d.is_dir() else []

    def state(self) -> dict[str, dict]:
        """Per key, the latest entry (``op``: ``intent``, ``done``, ``deleted``, ``failed``, ``flagged``)."""
        out: dict[str, dict] = {}
        for e in self.entries():
            out[e["key"]] = e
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
    owner's other use of the App keeps room. `hold` makes every writer wait (after a rate limit).
    """

    path: Path
    per_minute: int = 20
    per_hour: int = 300
    gap: float = 1.0
    sleep: Callable[[float], None] = time.sleep
    clock: Callable[[], float] = time.time

    def _wait(self) -> float:
        with lease(Path(self.path).with_suffix(".lock")):
            p = Path(self.path)
            s = json.loads(p.read_text()) if p.is_file() else {"writes": [], "hold": 0.0}
            now = self.clock()
            writes = [t for t in s["writes"] if now - t < 3600]
            last_min = [t for t in writes if now - t < 60]
            waits = [s.get("hold", 0.0) - now]
            if writes:
                waits.append(writes[-1] + self.gap - now)
            if len(last_min) >= self.per_minute:
                waits.append(last_min[0] + 60 - now)
            if len(writes) >= self.per_hour:
                waits.append(writes[0] + 3600 - now)
            wait = max(waits)
            if wait <= 0:
                writes.append(now)
            p.write_text(json.dumps({"writes": writes, "hold": s.get("hold", 0.0)}))
            return max(0.0, wait)

    def acquire(self) -> None:
        while (wait := self._wait()) > 0:
            self.sleep(wait)

    def hold(self, seconds: float) -> None:
        with lease(Path(self.path).with_suffix(".lock")):
            p = Path(self.path)
            s = json.loads(p.read_text()) if p.is_file() else {"writes": [], "hold": 0.0}
            s["hold"] = max(s.get("hold", 0.0), self.clock() + seconds)
            p.write_text(json.dumps(s))


# ---------------------------------------------------------------------------
# Markers and rendering


def tag(secret: bytes, value: str) -> str:
    """An HMAC of `value` under the server's secret: stable, not reversible, not linkable across servers."""
    return hmac.new(secret, value.encode("utf-8"), hashlib.sha256).hexdigest()[:20]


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


_ZW = "⁠"  # word joiner: invisible, and breaks @mentions, #refs and ![images]


def safe_text(text: str, *, limit: int = TEXT_MAX) -> str:
    """A reader's text as Markdown that renders as they wrote it but cannot act: no HTML, no mentions, no references, no images."""
    t = (text or "")[:limit].replace("\r\n", "\n").replace("\r", "\n")
    t = "".join(c for c in t if c in "\n\t" or ord(c) >= 32)
    t = t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    t = re.sub(r"@(?=[A-Za-z0-9])", "@" + _ZW, t)
    t = re.sub(r"#(?=\d)", "#" + _ZW, t)
    t = t.replace("![", "!" + _ZW + "[")
    return t


def display_name(name: str | None) -> str:
    """A name as one escaped line of plain text, at most `NAME_MAX` characters."""
    n = " ".join("".join(c if ord(c) >= 32 else " " for c in (name or "")).split())[:NAME_MAX] or "A reader"
    n = re.sub(r"([\\`*_{}\[\]()#+\-.!|~>])", r"\\\1", n)
    return safe_text(n, limit=NAME_MAX * 3)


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


def summary_body(rtag: str) -> str:
    return "\n\n".join(["Answers without a comment, one reply per reader.", marker(r=rtag, i=SUMMARY_ITEM)])


def discussion_body(request: dict, rtag: str) -> str:
    return "\n\n".join(
        [
            f"Notes on **{safe_text(request.get('title', ''))}**: one comment per note, and readers' replies under each, posted through annoquest.",
            marker(r=rtag),
        ]
    )


def _answer_text(answer: dict) -> str:
    v = answer.get("value")
    value = "" if v is None or v is True else ", ".join(v) if isinstance(v, list) else str(v)
    comment = (answer.get("comment") or "").strip()
    return f"**{safe_text(value)}**: {safe_text(comment)}" if value and comment else safe_text(comment) if comment else safe_text(value) or "✓"


def reply_body(name: str, text: str, *, rtag: str, item: str, ktag: str) -> str:
    return "\n\n".join([f"**{display_name(name)}** (via annoquest)", text, marker(r=rtag, i=item, k=ktag)])


def _hash(body: str) -> str:
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]


# ---------------------------------------------------------------------------
# The target


@dataclass(frozen=True)
class PublishJob:
    """One reader's submission, to publish. `reader` is their key (hashed before it reaches GitHub)."""

    request: dict
    answers: dict
    reader: str
    display_name: str
    author: str = "bot"  # seam for option A (the reader's own token): not built


Q_REPO = """query Repo($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id visibility discussionCategories(first: 50) { nodes { id name } } }
}"""
Q_DISCUSSIONS = """query Discussions($owner: String!, $name: String!, $category: ID!) {
  repository(owner: $owner, name: $name) {
    discussions(first: 50, categoryId: $category, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { id url body viewerDidAuthor } }
  }
}"""
Q_COMMENTS = """query Comments($id: ID!, $after: String) {
  node(id: $id) { ... on Discussion { comments(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id body viewerDidAuthor isMinimized replies(first: 100) { nodes { id body viewerDidAuthor isMinimized } } }
  } } }
}"""
Q_COMMENT = """query Comment($id: ID!) { node(id: $id) { ... on DiscussionComment { id body isMinimized } } }"""
M_CREATE_DISCUSSION = """mutation CreateDiscussion($repo: ID!, $category: ID!, $title: String!, $body: String!) {
  createDiscussion(input: {repositoryId: $repo, categoryId: $category, title: $title, body: $body}) { discussion { id url } }
}"""
M_ADD_COMMENT = """mutation AddComment($discussion: ID!, $body: String!, $replyTo: ID) {
  addDiscussionComment(input: {discussionId: $discussion, body: $body, replyToId: $replyTo}) { comment { id url } }
}"""
M_UPDATE_COMMENT = """mutation UpdateComment($id: ID!, $body: String!) { updateDiscussionComment(input: {commentId: $id, body: $body}) { comment { id } } }"""
M_DELETE_COMMENT = """mutation DeleteComment($id: ID!) { deleteDiscussionComment(input: {id: $id}) { comment { id } } }"""
M_DELETE_DISCUSSION = """mutation DeleteDiscussion($id: ID!) { deleteDiscussion(input: {id: $id}) { discussion { id } } }"""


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
    #: How long to wait before listing again, after a write whose outcome is unknown.
    settle: float = 5.0
    attempts: int = 5
    sleep: Callable[[float], None] = time.sleep
    _repo: dict | None = field(default=None, init=False, repr=False)

    # ---- calls ----
    def _call(self, query: str, variables: dict, *, write: bool = False) -> dict:
        """One call, retried while retrying can help; a write waits its turn in the pacer."""
        refreshed = False
        for attempt in range(self.attempts):
            if write and self.pacer:
                self.pacer.acquire()
            try:
                return self.graphql(self.token(), query, variables)
            except GitHubError as e:
                if e.kind == "auth" and not refreshed:
                    refreshed = True
                    continue
                if e.kind == "rate":
                    if self.pacer:
                        self.pacer.hold(e.wait)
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

    def _comments(self, discussion: str) -> list[dict]:
        out, after = [], None
        while True:
            c = self._call(Q_COMMENTS, {"id": discussion, "after": after})["node"]["comments"]
            out += c["nodes"]
            if not c["pageInfo"]["hasNextPage"]:
                return out
            after = c["pageInfo"]["endCursor"]

    def _find(self, nodes: list[dict], want: dict) -> dict | None:
        """The bot's own node whose marker has these fields (oldest first, as GitHub lists them)."""
        for n in nodes:
            m = read_marker(n.get("body", "")) if n.get("viewerDidAuthor") else None
            if m and all(m.get(k) == v for k, v in want.items()) and set(m) == set(want):
                return n
        return None

    def _write(self, journal: Journal, key: str, body: str, *, create: Callable[[], str], find: Callable[[], dict | None]) -> dict:
        """Create once: journal the intent; on an unknown outcome, settle and look before writing again."""
        journal.append({"op": "intent", "key": key, "hash": _hash(body)})
        try:
            node = create()
        except GitHubError as e:
            if not e.ambiguous:
                raise
            self.sleep(self.settle)
            found = find()
            if not found:
                raise
            node = found["id"]
        entry = {"op": "done", "key": key, "node": node, "hash": _hash(body)}
        journal.append(entry)
        return entry

    def _ensure(self, journal: Journal, state: dict, key: str, body: str, *, create: Callable[[], str], find: Callable[[], dict | None], report: dict) -> str | None:
        """Make the comment at `key` say `body`: create it once, update it if ours, leave it if someone changed it on GitHub."""
        e = state.get(key)
        if e and e["op"] == "gone":
            return None  # deleted on GitHub: never recreated without the owner
        if e and e["op"] in ("done", "flagged") and e.get("node"):
            if e["hash"] == _hash(body) or e["op"] == "flagged":
                return e["node"]
            now = self._call(Q_COMMENT, {"id": e["node"]}).get("node")
            if not now or now.get("isMinimized") or _hash(now["body"]) != e["hash"]:
                gone = not now
                journal.append({"op": "gone" if gone else "flagged", "key": key, "node": e["node"], "hash": e["hash"], "why": "deleted on GitHub" if gone else "changed or hidden on GitHub"})
                report["flagged"].append(key)
                return None if gone else e["node"]
            self._call(M_UPDATE_COMMENT, {"id": e["node"], "body": body}, write=True)
            journal.append({"op": "done", "key": key, "node": e["node"], "hash": _hash(body)})
            report["updated"].append(key)
            return e["node"]
        if e and e["op"] in ("intent", "failed"):  # a write whose result is unknown: look before writing again
            found = find()
            if found:
                journal.append({"op": "done", "key": key, "node": found["id"], "hash": _hash(found["body"])})
                state[key] = {"op": "done", "node": found["id"], "hash": _hash(found["body"])}
                return self._ensure(journal, state, key, body, create=create, find=find, report=report)
        node = self._write(journal, key, body, create=create, find=find)["node"]
        report["created"].append(key)
        return node

    # ---- the live check ----
    def check(self) -> dict:
        """Create a discussion, comment, update, read back, delete: what the design assumes, against the real API."""
        info = self._info()
        mk = marker(r="check", i="check")
        d = self._call(M_CREATE_DISCUSSION, {"repo": info["id"], "category": info["category"], "title": "annoquest check (deleted at once)", "body": "check"}, write=True)["createDiscussion"]["discussion"]
        try:
            c = self._call(M_ADD_COMMENT, {"discussion": d["id"], "body": f"first\n\n{mk}", "replyTo": None}, write=True)["addDiscussionComment"]["comment"]
            self._call(M_UPDATE_COMMENT, {"id": c["id"], "body": f"second\n\n{mk}"}, write=True)
            back = self._call(Q_COMMENT, {"id": c["id"]})["node"]["body"]
            ok = {
                "updates_own_comment": back.startswith("second"),
                "keeps_marker": read_marker(back) == {"r": "check", "i": "check"},
                "body_round_trips": back == f"second\n\n{mk}",
            }
        finally:
            self._call(M_DELETE_DISCUSSION, {"id": d["id"]}, write=True)
        return {"passed": all(ok.values()), **ok, "visibility": info["visibility"]}

    # ---- setup ----
    def setup(self, request: dict, *, journal: Journal) -> dict:
        """Reconcile the Discussion with this revision of the request: idempotent, run by the owner."""
        info = self._info()
        if info["visibility"] != "PRIVATE" and not self.allow_public:
            raise NotReady(f"{self.repo} is {info['visibility'].lower()}: this target is not configured for a public repository (allow_public)")
        rtag = tag(self.secret, request["id"])
        report: dict = {"created": [], "updated": [], "flagged": [], "failed": []}
        state = journal.state()

        def find_discussion() -> dict | None:
            nodes = self._call(Q_DISCUSSIONS, {"owner": info["owner"], "name": info["name"], "category": info["category"]})["repository"]["discussions"]["nodes"]
            return self._find(nodes[::-1], {"r": rtag})

        def create_discussion() -> str:
            title = f"Notes: {request.get('title', '')}"[:250]
            return self._call(M_CREATE_DISCUSSION, {"repo": info["id"], "category": info["category"], "title": title, "body": discussion_body(request, rtag)}, write=True)["createDiscussion"]["discussion"]["id"]

        discussion = self._ensure(journal, state, "discussion", discussion_body(request, rtag), create=create_discussion, find=find_discussion, report=report)
        if not discussion:
            raise NotReady("the Discussion was deleted on GitHub: nothing is recreated without the owner")
        cache: dict = {}

        def comments() -> list[dict]:
            if "c" not in cache:
                cache["c"] = self._comments(discussion)
            return cache["c"]

        def top(item_id: str, body: str) -> None:
            try:
                self._ensure(
                    journal,
                    state,
                    f"note:{item_id}",
                    body,
                    create=lambda: self._call(M_ADD_COMMENT, {"discussion": discussion, "body": body, "replyTo": None}, write=True)["addDiscussionComment"]["comment"]["id"],
                    find=lambda: (cache.pop("c", None), self._find(comments(), {"r": rtag, "i": item_id}))[1],
                    report=report,
                )
            except GitHubError as e:
                journal.append({"op": "failed", "key": f"note:{item_id}", "why": str(e)})
                report["failed"].append(f"note:{item_id}")

        top(SUMMARY_ITEM, summary_body(rtag))  # first, so it is the Discussion's first comment
        items = request.get("items") or []
        for item in items:
            top(item["id"], note_body(item, rtag))
        ids = {i["id"] for i in items}
        for key, e in journal.state().items():
            item_id = key.split(":", 1)[1] if key.startswith("note:") else None
            if item_id and item_id != SUMMARY_ITEM and item_id not in ids and e["op"] == "done":
                top(item_id, "\n\n".join([f"**{safe_text(item_id)}**", REMOVED_NOTE, marker(r=rtag, i=item_id)]))
        report["discussion"] = discussion
        return report

    # ---- publish ----
    def publish(self, job: PublishJob, *, journal: Journal) -> dict:
        """Put one reader's answers under the notes: create, update or withdraw their replies; idempotent."""
        state = journal.state()
        live = lambda key: (state.get(key) or {}).get("node") if (state.get(key) or {}).get("op") in ("done", "flagged") else None  # noqa: E731
        discussion = live("discussion")
        if not discussion:
            raise NotReady("not set up: run publish-setup first")
        rtag, ktag = tag(self.secret, job.request["id"]), tag(self.secret, job.reader)
        report: dict = {"created": [], "updated": [], "flagged": [], "failed": [], "deleted": []}
        answers = {k: a for k, a in (job.answers or {}).items() if isinstance(a, dict)}
        with_text = {k: a for k, a in answers.items() if (a.get("comment") or "").strip()}
        values_only = {k: a for k, a in answers.items() if k not in with_text and a.get("value") not in (None, [], "")}
        for k, a in with_text.items():
            if len(a.get("comment") or "") > TEXT_MAX:
                raise ValueError(f"the answer to {k} is longer than {TEXT_MAX} characters")
        cache: dict = {}

        def replies_of(parent: str) -> list[dict]:
            if "c" not in cache:
                cache["c"] = self._comments(discussion)
            return next((c["replies"]["nodes"] for c in cache["c"] if c["id"] == parent), [])

        def reply(item_id: str, parent_key: str, body: str) -> None:
            parent = live(parent_key)
            if not parent:
                journal.append({"op": "failed", "key": f"reply:{ktag}:{item_id}", "why": f"no comment for {item_id}: run publish-setup for this revision"})
                report["failed"].append(item_id)
                return
            try:
                self._ensure(
                    journal,
                    state,
                    f"reply:{ktag}:{item_id}",
                    body,
                    create=lambda: self._call(M_ADD_COMMENT, {"discussion": discussion, "body": body, "replyTo": parent}, write=True)["addDiscussionComment"]["comment"]["id"],
                    find=lambda: (cache.pop("c", None), self._find(replies_of(parent), {"r": rtag, "i": item_id, "k": ktag}))[1],
                    report=report,
                )
            except GitHubError as e:
                journal.append({"op": "failed", "key": f"reply:{ktag}:{item_id}", "why": str(e)})
                report["failed"].append(item_id)

        for item_id, a in with_text.items():
            reply(item_id, f"note:{item_id}", reply_body(job.display_name, _answer_text(a), rtag=rtag, item=item_id, ktag=ktag))
        if values_only:
            lines = "\n".join(f"- **{safe_text(k)}**: {_answer_text(a)}" for k, a in sorted(values_only.items()))
            reply(SUMMARY_ITEM, f"note:{SUMMARY_ITEM}", reply_body(job.display_name, lines, rtag=rtag, item=SUMMARY_ITEM, ktag=ktag))
        # Withdrawn: a reply of this reader for an answer they no longer give is deleted (edits keep history).
        keep = set(with_text) | ({SUMMARY_ITEM} if values_only else set())
        prefix = f"reply:{ktag}:"
        for key, e in journal.state().items():
            if key.startswith(prefix) and key[len(prefix):] not in keep and e["op"] == "done":
                try:
                    self._call(M_DELETE_COMMENT, {"id": e["node"]}, write=True)
                    journal.append({"op": "deleted", "key": key, "node": e["node"], "hash": e["hash"]})
                    report["deleted"].append(key[len(prefix):])
                except GitHubError as err:
                    journal.append({"op": "failed", "key": key, "why": str(err)})
                    report["failed"].append(key[len(prefix):])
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


def load_targets(root: Path, *, secret: bytes, env: dict | None = None, graphql: Graphql = http_graphql) -> dict[str, Callable[[], GitHubDiscussionTarget]]:
    """The operator's targets by name, each built on first use (so a missing key fails only when used)."""
    import base64
    import os

    env = os.environ if env is None else env
    p = Path(root) / TARGETS_FILE
    config = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}

    def build(name: str, c: dict) -> Callable[[], GitHubDiscussionTarget]:
        def make() -> GitHubDiscussionTarget:
            if c.get("kind") != "github-discussion":
                raise ValueError(f"target {name}: unknown kind {c.get('kind')!r}")
            key_b64 = env.get(c.get("key_env", KEY_ENV))
            if not key_b64:
                raise NotReady(f"target {name}: the App's private key is not set (${c.get('key_env', KEY_ENV)})")
            pem = base64.b64decode(key_b64).decode("utf-8")
            pacer = Pacer(publish_dir(root) / "pace.json")
            return GitHubDiscussionTarget(c["repo"], c["category"], secret=secret, token=app_token(c["app"], pem, c["repo"]), graphql=graphql, pacer=pacer, allow_public=bool(c.get("allow_public")))

        return make

    return {name: build(name, c) for name, c in config.items()}


def check_passed(root: Path, target: str) -> bool:
    return any(json.loads(p.read_text()).get("passed") for p in (publish_dir(root) / "checks" / target).glob("*.json"))


def record_check(root: Path, target: str, result: dict) -> None:
    Journal(publish_dir(root) / "checks" / target).append({"key": "check", "op": "done", **result})


def bind(root: Path, request_id: str, target: str) -> None:
    """Bind a request to a target, once: a request never changes target (nor chooses one)."""
    p = publish_dir(root, request_id) / "binding.json"
    if not _write_once(p, {"target": target, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}):
        bound = json.loads(p.read_text())["target"]
        if bound != target:
            raise NotReady(f"request {request_id} is bound to target {bound!r}, not {target!r}")


def binding(root: Path, request_id: str) -> str | None:
    p = publish_dir(root, request_id) / "binding.json"
    return json.loads(p.read_text())["target"] if p.is_file() else None


def setup_request(root: Path, request: dict, target_name: str, target: GitHubDiscussionTarget) -> dict:
    """The owner's `publish-setup`: bind, then reconcile the Discussion, under the request's lease."""
    if not check_passed(root, target_name):
        raise NotReady(f"target {target_name!r} has not passed its live check: run publish-setup with --check first")
    bind(root, request["id"], target_name)
    d = publish_dir(root, request["id"])
    with lease(d / "setup.lock"):
        return target.setup(request, journal=Journal(d / "journal"))
