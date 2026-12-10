"""An in-memory fake of the parts of GitHub's GraphQL API that the publish target uses.

It is called like `annoquest_server.publish.http_graphql` (``fake(token, query, variables)``),
dispatches on the operation's name, and keeps discussions, comments and replies with their
authors, so ``viewerDidAuthor`` and the one-level reply rule behave as on GitHub. ``fail`` is a
list of ``(operation, mode)`` consumed in order to inject failures: ``ambiguous`` (the write
happens, then the call fails as a timeout), ``rate`` (refused with a rate limit), ``fail``
(refused for good).
"""

from __future__ import annotations

import itertools
import re

from annoquest_server.publish import GitHubError


class FakeGitHub:
    def __init__(self, *, visibility: str = "PRIVATE", categories=("General", "Annotations"), actor: str = "annoquest[bot]", page: int = 100):
        self.visibility = visibility
        self.categories = {f"CAT_{n}": n for n in categories}
        self.actor = actor
        self.page = page  # page size for comments and replies (small, to test pagination)
        self.discussions: dict[str, dict] = {}
        self.comments: dict[str, dict] = {}
        self.fail: list[tuple[str, str]] = []
        self.calls: list[str] = []
        #: GitHub is down: every call fails as a 5xx would (a read, or a write GitHub did not take).
        self.down = False
        self._ids = itertools.count(1)

    # what the tests read
    @property
    def writes(self) -> list[str]:
        return [c for c in self.calls if c not in ("Repo", "Discussions", "Discussion", "Comments", "Comment", "Replies")]

    def tops(self, discussion: str) -> list[dict]:
        return [c for c in self.comments.values() if c["discussion"] == discussion and c["parent"] is None and not c["deleted"]]

    def replies(self, parent: str) -> list[dict]:
        return [c for c in self.comments.values() if c["parent"] == parent and not c["deleted"]]

    def by_human(self, comment_id: str, *, body: str | None = None, minimize: bool = False, delete: bool = False) -> None:
        """Someone on GitHub edits, hides or deletes a comment."""
        c = self.comments[comment_id]
        if body is not None:
            c["body"] = body
        c["minimized"] = c["minimized"] or minimize
        c["deleted"] = c["deleted"] or delete

    # the API
    def __call__(self, token: str, query: str, variables: dict) -> dict:
        op = re.search(r"(?:query|mutation)\s+(\w+)", query).group(1)
        self.calls.append(op)
        if self.down:
            raise GitHubError("retry", "HTTP 502: GitHub is unavailable")
        mode = None
        if self.fail and self.fail[0][0] == op:
            mode = self.fail.pop(0)[1]
            if mode == "rate":
                raise GitHubError("rate", "secondary rate limit", wait=1.0)
            if mode == "fail":
                raise GitHubError("fail", "UNPROCESSABLE: refused")
            if mode == "auth":
                raise GitHubError("auth", "Bad credentials")
        out = getattr(self, f"_{op}")(variables)
        if mode == "ambiguous":
            raise GitHubError("retry", "timeout", ambiguous=True)
        return out

    def _id(self, kind: str) -> str:
        return f"{kind}_{next(self._ids)}"

    def _view(self, c: dict) -> dict:
        return {"id": c["id"], "body": c["body"], "viewerDidAuthor": c["author"] == self.actor, "isMinimized": c["minimized"]}

    def _Repo(self, v):
        return {"repository": {"id": "REPO_1", "visibility": self.visibility, "discussionCategories": {"nodes": [{"id": k, "name": n} for k, n in self.categories.items()]}}}

    def _Discussions(self, v):
        ds = [d for d in self.discussions.values() if d["category"] == v["category"] and not d["deleted"]]  # oldest first
        page = self._paged([{"id": d["id"], "url": d["url"], "body": d["body"], "viewerDidAuthor": d["author"] == self.actor, "comments": {"totalCount": len(self.tops(d["id"]))}} for d in ds], v.get("after"))
        return {"repository": {"discussions": page}}

    def _Discussion(self, v):
        d = self.discussions.get(v["id"])
        if v["id"] in self.comments:
            return {"node": {}}
        return {"node": None if not d or d["deleted"] else {"id": d["id"]}}

    def _paged(self, items, after):
        start = int(after or 0)
        chunk = items[start : start + self.page]
        more = start + self.page < len(items)
        return {"pageInfo": {"hasNextPage": more, "endCursor": str(start + self.page) if more else None}, "nodes": chunk}

    def _Comments(self, v):
        tops = self._paged(self.tops(v["id"]), v.get("after"))
        tops["nodes"] = [{**self._view(c), "replies": self._paged([self._view(r) for r in self.replies(c["id"])], None)} for c in tops["nodes"]]
        return {"node": {"comments": tops}}

    def _Replies(self, v):
        return {"node": {"replies": self._paged([self._view(r) for r in self.replies(v["id"])], v.get("after"))}}

    def _Comment(self, v):
        if v["id"] in self.discussions:
            return {"node": {}}  # GitHub: a node of another type matches no fragment
        c = self.comments.get(v["id"])
        return {"node": None if not c or c["deleted"] else self._view(c)}

    def _CreateDiscussion(self, v):
        assert v["category"] in self.categories
        i = self._id("D")
        self.discussions[i] = {"id": i, "url": f"https://github.test/d/{i}", "title": v["title"], "body": v["body"], "category": v["category"], "author": self.actor, "deleted": False}
        return {"createDiscussion": {"discussion": {"id": i, "url": self.discussions[i]["url"]}}}

    def _AddComment(self, v):
        d = self.discussions[v["discussion"]]
        assert not d["deleted"]
        parent = v.get("replyTo")
        if parent is not None:
            p = self.comments[parent]
            if p["parent"] is not None:
                raise GitHubError("fail", "Parent comment is already in a thread, cannot reply to it")
            if p["deleted"]:
                raise GitHubError("fail", "NOT_FOUND")
        i = self._id("C")
        self.comments[i] = {"id": i, "discussion": d["id"], "parent": parent, "body": v["body"], "author": self.actor, "minimized": False, "deleted": False}
        return {"addDiscussionComment": {"comment": {"id": i, "url": f"https://github.test/c/{i}"}}}

    def _UpdateComment(self, v):
        c = self.comments[v["id"]]
        if c["author"] != self.actor or c["deleted"]:
            raise GitHubError("fail", "FORBIDDEN")
        c["body"] = v["body"]
        return {"updateDiscussionComment": {"comment": {"id": c["id"]}}}

    def _DeleteComment(self, v):
        c = self.comments.get(v["id"])
        if not c or c["deleted"]:
            raise GitHubError("fail", "NOT_FOUND: Could not resolve to a node")
        if c["author"] != self.actor:
            raise GitHubError("fail", "FORBIDDEN")
        c["deleted"] = True
        return {"deleteDiscussionComment": {"comment": {"id": v["id"]}}}

    def _DeleteDiscussion(self, v):
        self.discussions[v["id"]]["deleted"] = True
        return {"deleteDiscussion": {"discussion": {"id": v["id"]}}}
