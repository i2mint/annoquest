# annoquest-server

The server adapter for [annoquest](../README.md): autosubmit and collection behind a forward-auth gateway.

```bash
pip install -e ".[server]"
ANNOQUEST_IDENTITY_HEADER=Remote-User ANNOQUEST_DOCS_DIR=./docs uvicorn annoquest_server:mk_app --factory --port 8130
```

| Setting | Env | Default |
|---|---|---|
| `identity_header` | `ANNOQUEST_IDENTITY_HEADER` | none: anonymous, for local use |
| `data_dir` | `ANNOQUEST_SERVER_DATA_DIR` | `~/.local/share/annoquest/server` |
| `owners` | `ANNOQUEST_OWNERS` (comma-separated) | none (each request's `requester.email` is its owner) |
| `viewer` | `ANNOQUEST_VIEWER` | `frontend/dist/index.html`, then `dist/viewer.html` |
| `agent` | | `frontend/dist/agent.js`, then `dist/agent.js`: the in-page agent, served at `/agent.js` to any origin |
| `docs_dir` | `ANNOQUEST_DOCS_DIR` | none |
| `public` | `ANNOQUEST_PUBLIC` | off: a site with no sign-in in front (readers self-declared, no owner over HTTP) |
| `api_prefix` | | `/api` (`""` when the platform mounts the app under an API path itself) |

`mk_public_app` is `mk_app(public=True, api_prefix="")`, for a platform that mounts the app at `/api/<name>` with no sign-in (enlace).

Only configure an identity header that your gateway **overwrites** on every request; otherwise a client can send its own. `mk_x_iq_user_app` is a preset for gateways that use `X-Iq-User`.

## API

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/api/whoami` | anyone | `{"user": …}` |
| PUT | `/api/requests/<id>` | the sender (first time); anyone holding a stored revision | register a request once (the viewer does this when opened from a `#r=` link); a body matching no revision is a 409 |
| GET | `/api/requests/<id>` | listed readers, owners | the latest revision of the request (with `revision`) |
| POST | `/api/requests/<id>/revisions` | the sender, owners | publish a new revision (same id and sender; each stored once, never overwritten) |
| GET | `/api/requests/<id>/revisions[/<n>]` | the sender, owners | the history, or one revision |
| POST | `/api/requests/<id>/events` | listed readers, owners (public: anyone with the id) | append an event batch; the server sets `by` |
| GET | `/api/requests/<id>/events/mine[?device=]` | the caller (public: the device named, whose id is random) | their batches |
| GET | `/api/requests/<id>/events` | owners (public: nobody) | every batch |
| GET | `/api/proxy?u=<url>&t=<token>` | anyone holding a link for that site | the page, script-less, links rewritten back through the proxy |
| POST | `/api/requests/<id>/responses` | listed readers, owners (not public) | append a whole-document save (before v0.2; still read) |
| GET | `/api/requests/<id>/responses/mine` | the caller | their latest save |
| GET | `/api/requests/<id>/responses` | owners | everyone's latest |
| GET | `/doc/<path>` | anyone who reaches the app | a file from `docs_dir` |
| POST | `/api/requests/<id>/publish` | a reader (public: by device) | submit `{"device", "name", "answers", "lastEvent"}` to the bound target: 202 with the state; 409 until `lastEvent` is stored; 404 when the request is not bound; 429 over the hourly limit |
| GET | `/api/requests/<id>/publish/mine?device=` | the caller | where Submit copies to, and the state of their latest submission |

In public mode, a request is registered by the owner on the server (`python -m annoquest_server put-request request.json`; a changed file becomes a new revision), or, for a content link, by the viewer (its token is the permission).

## Owner commands

```bash
python -m annoquest_server link <url> --viewer <viewer url> [--reader id]   # a freeform link for any page
python -m annoquest_server put-request <request.json>                      # register (or revise) a request
python -m annoquest_server events <request id>                             # every event batch, for `annoquest export`
```

They use the same data directory as the app (`ANNOQUEST_SERVER_DATA_DIR`, or `--data-dir`). The signing secret for links is made on first use, in `<data dir>/secret`.

## Publishing to a GitHub Discussion

A request of pre-indexed notes can be copied to a GitHub Discussion: one comment per note, and readers' replies under each, posted by a GitHub App on the reader's behalf. annoquest's store stays the record. The design is [ADR 0001](../docs/adr/0001-publish-targets.md).

When a request is bound, the viewer shows a **Submit** button on its last screen and says, under "More information", where replies are copied. A submission is stored first (write-once, numbered), then copied by a worker in the background, so the reader can close the tab and a GitHub outage delays the copy without losing it. A second submit updates the reader's replies, deletes the ones they withdrew, and never duplicates. The app resumes pending work at start and every minute.

1. Register a GitHub App with one permission, Discussions: read and write. Install it on one private repository, and put the base64 of its private key in `ANNOQUEST_GITHUB_PRIVATE_KEY_B64`. Install the `github` extra: `pip install 'annoquest-server[github]'`.
2. Name the target in `<data dir>/targets.json`:

   ```json
   {"notes": {"kind": "github-discussion", "repo": "owner/name", "category": "Annotations", "app": "<the App's slug>"}}
   ```

3. Bind a request to it and set up its Discussion. `--check` runs the live check once per target first: it creates and deletes a test discussion.

   ```bash
   python -m annoquest_server publish-setup <request id> --target notes --check
   ```

   Run it again after each new revision of the request: it adds, rewords or marks removed notes, and never duplicates a comment. A request is bound to one target for good, once its first setup succeeds. A public repository is refused unless the target says `"allow_public": true`. If the Discussion is deleted on GitHub, publishing stops until you run it with `--recreate`.

4. Run the app with the same data directory and environment: `mk_app` reads `targets.json` itself (or pass `targets=`). With no `targets.json` there is no Submit, as before.

The owner's controls, here or on the owner page (its Submit section):

```bash
python -m annoquest_server publish-status <request id>            # each reader's submission and copy; flagged notes and replies
python -m annoquest_server publish-approve <request id> <reader> [--n N]  # public mode: a reader waits for this (per name; --n: the submission you read)
python -m annoquest_server publish-stop <request id> [--resume]   # the stop switch: submissions are stored, nothing more is written
python -m annoquest_server publish-reset <request id> note:A1     # a note changed or deleted on GitHub: the next write replaces it
python -m annoquest_server publish-run [<request id>]             # copy what is pending now, in the foreground
```

Limits: 12 submissions per reader an hour and 200 replies per submission (`publish_options` on `mk_app`), and one write budget for the whole server (20 a minute, 300 an hour). A run that GitHub stops is retried after a wait that doubles from a minute to an hour. `publish-setup` and `publish-reset` make the copies that failed or were partial due again (all of them after `--recreate`). Moving the repository or the App to another owner is in the ADR's [Transfer](../docs/adr/0001-publish-targets.md#transfer) section.

## The owner page

`mk_owner_app` is the same, as a page: every request with its readers, each reader's comments, answers and time per page (with downloads of the export), and a link maker. It reads the same data directory and is meant to be mounted **behind a sign-in that lets only the owner in** (on enlace: its own app with `access = "protected:user"` and `allowed_users`); every caller is treated as the owner. Pass `owners` and `identity` (e.g. `enlace_identity`) to also refuse anyone else in the app itself.

```python
from annoquest_server import enlace_identity, mk_owner_app

app = mk_owner_app(viewer_url="https://your.site/annoquest/", owners=["you@example.org"], identity=enlace_identity, api_prefix="")
```

| method | path | what |
|---|---|---|
| GET | `/api/requests` | every request: title, kind, readers, devices, events, last activity |
| GET | `/api/requests/<id>` | the latest revision |
| GET | `/api/requests/<id>/events` | every event batch |
| POST | `/api/links` `{url, reader?}` | a content link for a page |
| GET | `/api/config` | the viewer's address |

The page (`dist/owner.html`, or `annoquest owner-page --api <path> --out index.html` for a host that serves it separately) computes stats and exports in the browser with the library's fold, the same one `annoquest export` runs.

Storage is write-once files, so a per-file backup keeps the whole history. To collect: copy the data directory and run `annoquest collect <dir>/responses/<id> <dir>/events/<id> --request request.json`, or `annoquest export <dir>/events/<id>` for comments and reading time.
