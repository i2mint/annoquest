"""The server owner's commands, run where the data directory is (e.g. ``ssh <host> python -m annoquest_server …``).

    python -m annoquest_server link <url> [--reader ID] [--lang fr] [--group NAME] [--agent] [--viewer URL]   a content link for any page
    python -m annoquest_server put-request <request.json>                register a request (write-once)
    python -m annoquest_server events <request id>                       its event batches, as JSON (for `annoquest export`)
    python -m annoquest_server publish-setup <request id> --target NAME [--check] [--recreate]   bind a request to a publish target and set up its Discussion
    python -m annoquest_server publish-status <request id>              each reader's submission and its copy; what is flagged
    python -m annoquest_server publish-approve <request id> <reader>    let a reader's submissions be published (public mode)
    python -m annoquest_server publish-stop <request id> [--resume]     the stop switch: store submissions, publish nothing (--resume: publish again)
    python -m annoquest_server publish-reset <request id> <key> [--reader R]   clear a flagged note (or a reader's reply): the next write replaces it
    python -m annoquest_server publish-run [<request id>]               publish what is pending now, in the foreground

The data directory is ``$ANNOQUEST_SERVER_DATA_DIR`` (else ``~/.local/share/annoquest/server``),
the same one the app uses; ``--data-dir`` overrides it. Output is JSON, errors exit non-zero.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .content import content_link, load_secret, origin_of
from .store import Store, valid_id
from .web import default_data_dir


def _out(value) -> None:
    sys.stdout.write(json.dumps(value, indent=2, ensure_ascii=False) + "\n")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m annoquest_server", description=__doc__.splitlines()[0])
    p.add_argument("--data-dir", default=None, help="the app's data directory")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("link", help="a content link for a page (its site's token included)")
    lk.add_argument("url")
    lk.add_argument("--reader", default=None, help="the reader's id (else each browser gets its own)")
    lk.add_argument("--group", default=None, help="a review group: its links' readers see, answer and resolve each other's comments")
    lk.add_argument("--agent", action="store_true", help="the page carries the annoquest agent (agent.js): annotate it live, scripts running")
    lk.add_argument("--lang", default=None, help="the viewer's language for this link, e.g. fr (else the page's, then the browser's)")
    lk.add_argument("--viewer", default=os.environ.get("ANNOQUEST_VIEWER_URL", ""), help="where the viewer is served (default: $ANNOQUEST_VIEWER_URL)")
    pr = sub.add_parser("put-request", help="register a request (a file, or - for stdin)")
    pr.add_argument("file")
    ev = sub.add_parser("events", help="a request's event batches")
    ev.add_argument("request_id")
    ps = sub.add_parser("publish-setup", help="bind a request to a publish target (targets.json) and set up its Discussion (docs/adr/0001-publish-targets.md)")
    ps.add_argument("request_id")
    ps.add_argument("--target", required=True, help="a target named in the data directory's targets.json")
    ps.add_argument("--check", action="store_true", help="first run the target's live check (creates and deletes a test Discussion)")
    ps.add_argument("--recreate", action="store_true", help="make the Discussion again if it was deleted on GitHub")
    pst = sub.add_parser("publish-status", help="a request's publishing: each reader's state, what is flagged")
    pst.add_argument("request_id")
    pa = sub.add_parser("publish-approve", help="let a reader's submissions be published (public mode: their first waits for you)")
    pa.add_argument("request_id")
    pa.add_argument("reader", help="the reader key publish-status shows")
    pstop = sub.add_parser("publish-stop", help="stop publishing a request (submissions are still stored)")
    pstop.add_argument("request_id")
    pstop.add_argument("--resume", action="store_true", help="publish again, starting with what is pending")
    prs = sub.add_parser("publish-reset", help="clear a flagged or deleted note (or a reader's reply): the next write replaces it")
    prs.add_argument("request_id")
    prs.add_argument("key", help="the key publish-status shows, e.g. note:A1")
    prs.add_argument("--reader", default=None, help="the reader whose reply it is")
    prun = sub.add_parser("publish-run", help="publish every pending submission now, in the foreground")
    prun.add_argument("request_id", nargs="?", default=None)
    a = p.parse_args(argv)
    root = Path(a.data_dir) if a.data_dir else default_data_dir()

    if a.cmd == "link":
        if origin_of(a.url) is None:
            p.error(f"not an http(s) URL: {a.url}")
        if not a.viewer:
            p.error("say where the viewer is: --viewer https://example.org/annoquest/ (or set ANNOQUEST_VIEWER_URL)")
        try:
            link = content_link(load_secret(root), a.url, viewer=a.viewer, reader=a.reader, lang=a.lang, group=a.group, agent=a.agent)
        except ValueError as e:
            p.error(str(e))
        _out({"link": link, "content": a.url, "reader": a.reader, "lang": a.lang, "group": a.group, "agent": a.agent})
        return 0
    if a.cmd == "put-request":
        data = json.loads(sys.stdin.read() if a.file == "-" else Path(a.file).read_text(encoding="utf-8"))
        rid = data.get("id") if isinstance(data, dict) else None
        if not rid or not valid_id(rid) or data.get("schema", "annoquest/request") != "annoquest/request":
            p.error("not an annoquest request with a valid id (run `annoquest create` on it first)")
        data = {**data, "schema": "annoquest/request"}
        store = Store(root)
        if store.get_request(rid):
            same = json.dumps({k: v for k, v in store.get_request(rid)["request"].items() if k != "revision"}, sort_keys=True) == json.dumps(data, sort_keys=True)
            n = store.get_request(rid)["revision"] if same else store.add_revision(data, by="owner")
            _out({"id": rid, "created": False, "revision": n})
        else:
            store.put_request(data, by="owner")
            _out({"id": rid, "created": True, "revision": 1})
        return 0
    if a.cmd == "events":
        if not valid_id(a.request_id):
            p.error("not a request id")
        _out({"request": a.request_id, "batches": Store(root).events(a.request_id)})
        return 0
    if a.cmd == "publish-setup":
        from .publish import (
            GitHubError,
            NotReady,
            load_targets,
            record_check,
            setup_request,
        )

        if not valid_id(a.request_id):
            p.error("not a request id")
        revs = Store(root).revisions(a.request_id)
        if not revs:
            p.error(f"no request {a.request_id} on this server (put-request it first)")
        targets = load_targets(root, secret=load_secret(root))
        if a.target not in targets:
            p.error(f"no target {a.target!r} in {root / 'targets.json'} (known: {', '.join(targets) or 'none'})")
        try:
            target = targets[a.target]()
            out = {}
            if a.check:
                out["check"] = target.check()
                record_check(root, a.target, out["check"])
                if not out["check"]["passed"]:
                    _out(out)  # what failed, and nothing set up
                    return 1
            out["setup"] = setup_request(root, revs[-1]["request"], a.target, target, recreate=a.recreate)
            from .submit import Publishing

            # Copies that failed or were partial (all of them, after --recreate) are due again: the
            # reader app's resumer makes them within a minute.
            out["requeued"] = Publishing(root, targets, spawn=lambda fn: None).requeue(a.request_id, why="publish-setup", every=a.recreate)
        except (NotReady, GitHubError, ValueError, OSError, ImportError) as e:
            p.error(str(e))
        _out(out)
        return 0
    if a.cmd.startswith("publish-"):
        return _publish_command(p, a, root)
    return 2


def _publish_command(p: argparse.ArgumentParser, a: argparse.Namespace, root: Path) -> int:
    """The owner's publishing controls (the owner page offers the same)."""
    from .publish import GitHubError, NotReady, load_targets
    from .submit import Publishing

    if not valid_id(a.request_id or "x" * 8):
        p.error("not a request id")
    # Never public here: whether readers need approval is stored by the reader app (submit.py).
    service = Publishing(root, load_targets(root, secret=load_secret(root)), spawn=lambda fn: fn())
    try:
        if a.cmd == "publish-status":
            _out(service.overview(a.request_id))
        elif a.cmd == "publish-approve":
            _out(service.approve(a.request_id, a.reader, by="owner"))
        elif a.cmd == "publish-stop":
            _out({"stopped": service.set_stopped(a.request_id, not a.resume, by="owner")})
        elif a.cmd == "publish-reset":
            _out({"key": a.key, "reset": service.reset(a.request_id, a.key, reader=a.reader)})
        elif a.cmd == "publish-run":
            if a.request_id:
                for reader in service.readers(a.request_id):
                    service.run(a.request_id, reader)
                _out(service.overview(a.request_id))
            else:
                _out({"started": service.resume_all()})
    except (NotReady, GitHubError, ValueError, OSError, ImportError) as e:
        p.error(str(e))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
