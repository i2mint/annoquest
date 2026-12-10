"""The owner's app: list requests, read every reader's events, make content links.

A second app over the reader app's data directory, meant to sit behind the platform's
sign-in with the owner as its only allowed user (on enlace: ``access = "protected:user"``
and ``allowed_users``). Access is decided per app on such a platform, which is why this is
not a mode of the public reader app: every caller of this app is the owner. For defence in
depth, given ``owners`` and an ``identity`` function, a caller who is not an owner is refused
(so a manifest that forgot the gate fails closed); with no ``owners``, the gate is trusted.

It reads (requests, events), signs (links), and writes one thing of its own: the owner's
resolve of a comment, stored as an owner event that a review group's readers see. The
stats and exports are computed by the page with the library's fold (``foldBatches``), so
the page, the CLI and agents read one implementation.
"""

from __future__ import annotations

import json
import os
import secrets
import time
from collections.abc import Callable
from pathlib import Path

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.routing import Route

from .content import content_link, load_secret, origin_of
from .publish import GitHubError, NotReady
from .store import Store, reader_key, valid_group, valid_id
from .web import _publishing, default_data_dir

MAX_LINK_BODY_BYTES = 8 * 1024
MAX_URL_CHARS = 2048
MAX_READER_CHARS = 200

_HERE = Path(__file__).resolve().parent
#: Where the built owner page is looked for: the deployed ref first, then a local build.
OWNER_PAGE_CANDIDATES = (_HERE.parent / "frontend" / "dist" / "owner.html", _HERE.parent / "dist" / "owner.html")


def _err(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


def enlace_identity(req: Request) -> str | None:
    """The signed-in user's address as enlace's auth layer puts it on the request (``request.state.user_email``)."""
    return getattr(req.state, "user_email", None)


def mk_owner_app(
    *,
    data_dir: str | os.PathLike | None = None,
    viewer_url: str | None = None,
    owners: list[str] | None = None,
    identity: Callable[[Request], str | None] | None = None,
    page: str | os.PathLike | None = None,
    api_prefix: str = "/api",
    targets: dict | None = None,
    public: bool | None = None,
    publish_options: dict | None = None,
) -> Starlette:
    """Make the owner's app.

    :param data_dir: the reader app's data directory (default: ``$ANNOQUEST_SERVER_DATA_DIR``,
        else ``~/.local/share/annoquest/server``).
    :param viewer_url: where readers open the viewer, for links (default: ``$ANNOQUEST_VIEWER_URL``).
    :param owners: who may use it; with ``identity``, anyone else is refused (default: trust the gate in front).
    :param identity: how to read the caller's identity from a request (e.g. :func:`enlace_identity`).
    :param page: the built owner page, served at ``/`` (default: ``frontend/dist/owner.html``, then ``dist/owner.html``).
    :param api_prefix: where the API lives (``""`` under a platform that mounts it at an API path).
    :param targets: publish targets by name, as for the reader app (default: the data directory's
        ``targets.json``; none without it). The owner approves readers, stops and resumes
        publishing, and clears flags here (docs/adr/0001-publish-targets.md).
    :param public: whether the reader app is public, so a reader's first submission waits for the
        owner's approval (default: ``$ANNOQUEST_PUBLIC``, and true when unset: a wrong guess then
        only delays a reader until the reader app publishes it).
    :param publish_options: keyword arguments for ``submit.Publishing`` (no resumer thread by
        default here: the reader app runs it).
    """
    store = Store(Path(data_dir) if data_dir else default_data_dir())
    viewer = viewer_url if viewer_url is not None else os.environ.get("ANNOQUEST_VIEWER_URL", "")
    owner_set = {o.strip().lower() for o in owners or [] if o.strip()}
    api = api_prefix.rstrip("/")
    page_path = Path(page) if page else next((p for p in OWNER_PAGE_CANDIDATES if p.is_file()), None)
    env_public = os.environ.get("ANNOQUEST_PUBLIC", "").lower()
    public = (env_public in ("1", "true", "yes") or not env_public) if public is None else public
    publishing = _publishing(store, targets, lambda: load_secret(store.root), public=public, options={"resume_every": None, **(publish_options or {})})

    def refused(req: Request) -> Response | None:
        if not owner_set:
            return None
        who = (identity(req) if identity else None) or ""
        return None if who.strip().lower() in owner_set else _err(403, "This page is its owner's.")

    def guarded(endpoint):
        async def run(req: Request):
            return refused(req) or await endpoint(req)

        return run

    async def config(req: Request):
        return JSONResponse({"viewer": viewer or None})

    async def requests(req: Request):
        rows = [s for s in map(store.summary, store.request_ids()) if s]
        rows.sort(key=lambda s: s["lastAt"] or s["registeredAt"] or "", reverse=True)
        return JSONResponse({"requests": rows})

    async def request(req: Request):
        rid = req.path_params["rid"]
        rec = store.get_request(rid) if valid_id(rid) else None
        return JSONResponse({**rec["request"], "revision": rec["revision"]}) if rec else _err(404, "No such request.")

    async def events(req: Request):
        rid = req.path_params["rid"]
        if not valid_id(rid) or not store.get_request(rid):
            return _err(404, "No such request.")
        return JSONResponse({"request": rid, "batches": store.events(rid)})

    async def links(req: Request):
        raw = await req.body()
        if len(raw) > MAX_LINK_BODY_BYTES:
            return _err(413, "Body too large.")
        try:
            data = json.loads(raw)
        except ValueError:
            return _err(400, "Body is not JSON.")
        url = (data.get("url") or "").strip() if isinstance(data, dict) else ""
        reader = ((data.get("reader") or "").strip() or None) if isinstance(data, dict) else None
        group = ((data.get("group") or "").strip() or None) if isinstance(data, dict) else None
        if group and not valid_group(group):
            return _err(400, "A group name is letters, digits, '_', '.' or '-', at most 64.")
        if len(url) > MAX_URL_CHARS or origin_of(url) is None:
            return _err(400, "Give the page's full address (http:// or https://).")
        if reader and len(reader) > MAX_READER_CHARS:
            return _err(400, "That reader id is too long.")
        if not viewer:
            return _err(503, "This server does not know where the viewer is (set viewer_url or $ANNOQUEST_VIEWER_URL).")
        link = content_link(load_secret(store.root), url, viewer=viewer, reader=reader, group=group)
        return JSONResponse({"link": link, "content": url, "reader": reader, "group": group})

    async def resolve(req: Request):
        """The owner marks a comment resolved (or open again): stored as the owner's own event, which
        the readers of a review group see and the export shows."""
        rid = req.path_params["rid"]
        if not valid_id(rid) or not store.get_request(rid):
            return _err(404, "No such request.")
        raw = await req.body()
        if len(raw) > MAX_LINK_BODY_BYTES:
            return _err(413, "Body too large.")
        try:
            data = json.loads(raw)
        except ValueError:
            return _err(400, "Body is not JSON.")
        extra = data.get("extra") if isinstance(data, dict) else None
        resolved = data.get("resolved", True) if isinstance(data, dict) else None
        if not isinstance(extra, str) or not extra or len(extra) > 200 or not isinstance(resolved, bool):
            return _err(400, 'Send {"extra": "<comment id>", "resolved": true|false}.')
        now_ms = time.time_ns() // 1_000_000
        at = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now_ms / 1000)) + f".{now_ms % 1000:03d}Z"  # as a browser's toISOString
        event = {"id": secrets.token_urlsafe(9), "session": "owner", "seq": now_ms, "at": at, "type": "resolve", "extra": extra, "resolved": resolved}
        # A device id nobody can guess (it is the key to reading a device's events back): the owner's
        # events are read only through the owner app and, reduced, through a group read.
        device = "owner-" + reader_key("owner-device", store.salt)[:24]
        batch = {"schema": "annoquest/events", "request": rid, "reader": "owner", "device": device, "role": "owner", "events": [event]}
        who = (identity(req) if identity else None) or None
        store.add_events(rid, batch, by=who)
        return JSONResponse({"saved": True, "event": event}, status_code=201)

    async def publish(req: Request):
        """GET: a request's publishing (the switch, each reader's state, what is flagged). POST: one of
        ``{"action": "approve", "reader"}``, ``{"action": "stop"}``, ``{"action": "resume"}``,
        ``{"action": "reset", "key", "reader"?}``."""
        rid = req.path_params["rid"]
        if not valid_id(rid) or not store.get_request(rid):
            return _err(404, "No such request.")
        if publishing is None:
            return JSONResponse({"bound": False, "configured": False})
        if req.method == "GET":
            return JSONResponse(await run_in_threadpool(publishing.overview, rid))
        if not publishing.bound(rid):
            return _err(404, "This request is not bound to a publish target (publish-setup).")
        raw = await req.body()
        if len(raw) > MAX_LINK_BODY_BYTES:
            return _err(413, "Body too large.")
        try:
            data = json.loads(raw)
        except ValueError:
            return _err(400, "Body is not JSON.")
        action = data.get("action") if isinstance(data, dict) else None
        who = (identity(req) if identity else None) or None
        try:
            if action == "approve":
                await run_in_threadpool(lambda: publishing.approve(rid, str(data.get("reader") or ""), by=who))
            elif action in ("stop", "resume"):
                await run_in_threadpool(lambda: publishing.set_stopped(rid, action == "stop", by=who))
            elif action == "reset":
                key, reader = data.get("key"), data.get("reader")
                if not isinstance(key, str) or not key or len(key) > 300:
                    return _err(400, "Say which key to reset.")
                done = await run_in_threadpool(lambda: publishing.reset(rid, key, reader=reader if isinstance(reader, str) and reader else None))
                return JSONResponse({**publishing.overview(rid), "reset": done})
            else:
                return _err(400, 'Send {"action": "approve" | "stop" | "resume" | "reset", ...}.')
        except (ValueError, NotReady, GitHubError) as e:
            return _err(400, str(e))
        return JSONResponse(await run_in_threadpool(publishing.overview, rid))

    async def home(req: Request):
        if page_path and page_path.is_file():
            return FileResponse(page_path, media_type="text/html", headers={"Cache-Control": "no-cache"})
        return HTMLResponse("<h1>annoquest owner</h1><p>The owner page is not built. Run <code>pnpm build</code>.</p>", status_code=503)

    async def api_404(req: Request):
        return _err(404, f"{req.url.path} is not in the API.")

    routes = [
        Route("/", guarded(home)),
        Route(f"{api}/config", guarded(config)),
        Route(f"{api}/requests", guarded(requests)),
        Route(f"{api}/requests/{{rid}}", guarded(request)),
        Route(f"{api}/requests/{{rid}}/events", guarded(events)),
        Route(f"{api}/links", guarded(links), methods=["POST"]),
        Route(f"{api}/requests/{{rid}}/resolve", guarded(resolve), methods=["POST"]),
        Route(f"{api}/requests/{{rid}}/publish", guarded(publish), methods=["GET", "POST"]),
        Route(f"{api}/{{rest:path}}", guarded(api_404), methods=["GET", "POST", "PUT", "DELETE"]),
    ]
    return Starlette(routes=routes)
