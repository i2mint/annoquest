# annoquest — design

*2026-10-02 · v0.1; 2026-10-19 · v0.2 (freeform, event log, content links: see [below](#v02-freeform-annotation-the-event-log-and-content-links)) · research: [prior-art.md](research/prior-art.md), [browser-techniques.md](research/browser-techniques.md)*

## What it is

A **guided annotation request**: someone (usually an agent acting for a requester) gives a reader a set of documents plus a prioritised list of **items**. Each item points at a section or a passage, asks something, and says how to answer: a "read" tick, agree / discuss / disagree, implemented / will implement, a free comment, a label. The reader opens one link, is walked through the most important items first, answers, and can annotate anything else they notice. Every answer is saved on the device as it is given and, when a sink is configured, submitted automatically. The requester (or their agent) collects the answers and sees where people are aligned, where they are not, and what is still unanswered.

Alignment between two people is one use. Sign-off, read-and-acknowledge, structured feedback on a draft, and labelling a document are others. The vocabulary is therefore the general one: *request*, *item*, *response type*, *answer*, *tone*. Nothing in the core says "alignment".

The research found nothing that joins the three families this needs: web annotation overlays (anchoring, highlights), review and sign-off tools (dispositions, per-section states), and human-in-the-loop primitives for agents (an agent asks a person for structured input and gets it back). annoquest is that join. It takes the anchoring model from W3C Web Annotation and Hypothesis, the response states from Reviewable, Gerrit, the IETF ballot and Kaner's gradients of agreement, and the agent shape from MCP elicitation.

## The data model (the SSOT is `src/spec.ts`, in Zod)

- **Request**: `id` (random, unguessable), `title`, `intro`, `requester`, optional `readers`, `mode` (`guided` one card at a time, or `checklist` the full list), `documents`, `items`, `responseTypes` (custom presets), `sink`, `allowExtra`.
- **Document**: `id`, `title`, and a `source`: `{kind: 'url', url}` (live) or `{kind: 'inline', html}` (a snapshot baked in).
- **Item**: `id`, `doc`, `target` (`section`: an element id; `quote`: W3C `TextQuoteSelector` `{exact, prefix, suffix}`; both optional), `title`, `prompt`, `priority` (`must` / `should` / `could`), `response` (a preset name or an inline response type), `labels` (per-item option wording), `comment` (`none` / `optional` / `required`), `minutes`, `readers` (a subset), `passageHash`.
- **Response type**: `kind` (`ack`, `choice`, `multi`, `text`) and `options`, each `{value, label, tone}` with tone one of `positive`, `neutral`, `attention`, `blocking`. A blocking option always requires a comment. Built-in presets: `read`, `noted`, `agree`, `consent`, `implement`, `approve`, `gradient`, `fist-to-five`, `moscow`, `comment`, `label`.
- **Responses** (one document per request and reader): `answers` keyed by item id (`value`, `comment`, `at`, `rev`, `passageHash`), `extras` (the reader's own annotations, with a quote target), `finishedAt`.

Tones are what make collection preset-agnostic: an item is **aligned** when every answer is positive, **blocked** when any is blocking, **to discuss** when any needs attention, and **pending** while someone has not answered. A stored `passageHash` lets the summary flag an answer as **stale** when the passage it answered has since changed (GitHub's "Viewed" box does the same).

## Seams

Each seam is one argument or one tagged field of the spec. The default is the strongest implementation that needs no server; the replacement in the right-hand column is built, not imagined.

| # | Seam | v1 default (no server) | Other implementation in v1 |
|---|---|---|---|
| 1 | **Document source**: how the document reaches the viewer | `inline`: the CLI reads the HTML (file or URL; no CORS in Node) and bakes it into the request page. It is shown in a script-less same-origin frame, or, when the viewer itself runs in an opaque origin (a host that sandboxes it without `allow-same-origin`, a file opened from mail), parsed inertly, sanitised and rendered into a shadow root of the viewer, so highlighting and navigation still work | `url`: a live same-origin page loaded in the frame; cross-origin pages degrade to the passage-in-card view with a `#:~:text=` link to the original. `scripts: true` lets a trusted page run its own scripts (dashboards, SPAs), re-anchoring after each re-render; never for inline snapshots, whose scripts would run in the viewer's origin |
| 2 | **Delivery**: how the reader gets the request | `bake`: one self-contained HTML file (viewer + request + snapshot), hostable anywhere, or attachable | `#r=<z1 payload>` in a link (holdall's codec; fine to ~2 KB for email, longer for chat), and `?spec=<url>` pointing at hosted JSON |
| 3 | **Client storage**: where answers live on the device | `@zodal/store-localstorage` `DataProvider`, one record per request and reader, merged with what is stored and written on every change | any zodal `DataProvider` (IndexedDB, HTTP) passed to `mountViewer(root, {store})` (`viewer/main.tsx`) |
| 4 | **Sink**: how answers come back | `local`: kept on the device; the done screen gives a reply link and a JSON download | `http`: every change is an **event** (v0.2), queued on the device and posted in small batches (debounced, `keepalive` on `pagehide` / hidden, retried with backoff, kept in an outbox across reloads, where a newer answer replaces the one still waiting) to an endpoint that keeps one write-once file per batch; the state is a pure fold of the events. A new sink kind is a new `sink.kind` in the spec plus one case in `makeSink` (`viewer/persist.ts`) |
| 5 | **Identity**: who answered | self-declared: `?reader=<id>` (alias `?user_id=`) from the link, else a random device id kept in this browser, plus the name the reader types | server-asserted: the `http` sink's server stamps the gateway's user header on every write and answers `/whoami` for display |

The server adapter is a small Python ASGI app (`annoquest_server`, in this repo) that serves the viewer at `/`, stores requests write-once and responses append-only, reads identity from a configurable forward-auth header, and lets a request's requester read every reader's answers while a reader reads only their own. It is one deployment of seam 4 + 5, not part of the core.

**Revisions.** A request id names one request with revisions: its sender publishes new versions under the same id (each stored once, never overwritten), the server serves the latest, and the link already sent keeps working. Answers bind by item id; each answer records a hash of the item it answered (`itemHash`), so an answered item a revision changed reads *updated since you last answered*, and answers to items a revision removed stay in the reader's responses and in the summary's *removed* list.

**Registration rule.** Only a request's sender (its `requester.email`, or a configured owner) can register it on a server, and a request is registered once. The sender therefore opens the link before sending it: the viewer registers it and shows a *preview* banner, and nothing the sender clicks is sent. If someone else registers the id first, they can only do it by naming themselves as sender, and the real sender's preview then gets a conflict (HTTP 409) and an error saying the link does not match. Nothing is taken over quietly, but the sender must make a fresh request. The residual risk is a reader who gets the link before the sender has opened it: that is the step the sender must not skip. A reader who opens a request that is not yet registered keeps their answers on the device; they are sent once it exists.

**Publish targets** (designed in [ADR 0001](adr/0001-publish-targets.md)): on Submit, the server copies a reader's answers to a target the owner bound to the request, a GitHub Discussion first. It is a copy, made by the server and redone or refused there; the sink and the event log stay the record.

**NOT seams** (written directly, on purpose): the anchoring algorithm (exact match, then context-scored fuzzy match), the highlight mechanism (CSS Custom Highlight API with a `<mark>` fallback), the guide panel's layout, the summary's markdown format, the CLI's argument parsing.

## Surfaces

- **Agent primitives** (`src/index.ts`): `createRequest`, `checkRequest` (anchors resolve uniquely against the document text), `bakeRequest`, `requestLink`, `parseResponses`, `summarize`, `summaryMarkdown`, `presets`, `toElicitation` (an item as an MCP elicitation schema). Plain functions, JSON in, JSON out.
- **CLI** (`annoquest`): `schema`, `presets`, `check`, `bake`, `link`, `collect`. JSON on stdout, errors with a non-zero exit, nothing interactive.
- **Viewer**: a single-file web app (React, zustand) built into `dist/viewer.html`; `bake` injects a request into it, and the server serves it as is.
- **Shipped agent skill**: `skills/annoquest/SKILL.md`, the procedure for an agent building a request.
- Asked and not built: MCP server (the primitives are already JSON-in/JSON-out and `toElicitation` exists; adding it needs no core change), encrypted `ntfy` sink (zero-config autosubmit through a third party; see Open questions), browser extension. The owner web page came in v0.3 (below).

## Guidance UX (from the research)

- One primary action, **Next**, walking items by priority, then document order. Within a tier, quick items (`read`, `noted`) come first: progress that starts fast reduces drop-off.
- Tiers are the two-level disclosure: the current tier expanded, later tiers collapsed with their counts; nothing is hidden without a count. Per-tier progress, and a pause point at the end of each tier ("the must-dos are done — keep going?").
- The card shows the passage itself, not only a pointer to it (a "read" tick is weak evidence of reading).
- Blocking answers ask for a reason; every preset has a neutral escape ("not my area").
- The save state is always visible and honest: *saved on this device*, *sent*, *will send when online*, *sign in again*.

## Open questions

- **Zero-config autosubmit.** The only autosubmit that needs neither setup nor a server of one's own is a public relay such as ntfy.sh, with the payload encrypted in the browser under a key carried in the link fragment. It keeps messages only hours and its operator sees metadata. v1 ships `local` (reply link + download) as the default and `http` for real autosubmit; an encrypted-relay sink is the next sink if wanted.
- **Multiple rounds** (Delphi-style: show the aggregate, let people revise) fit the model as a `round` field; not built.

## v0.2: freeform annotation, the event log, and content links

*2026-10-19.* The ask: send someone one link that shows a page from another address, lets them highlight passages and comment on them, follows the links they click, records which pages they open and for how long, sends everything as it happens (no submit button), lets them come back and edit, and lets the requester rebuild the final state from what was sent. Guided requests keep working, and one request can be guided, freeform, or both.

### One model: a request with items, freeform, or both

- `items` may be empty. A request with no items and `allowExtra` (already "let the reader annotate passages no item points at", so it keeps its name) is a **freeform** request: the panel shows the instructions, the reader's comments (editable, grouped by page), and nothing to walk through. With items, the guide is as before and the comments list sits under it.
- `track: true` asks the viewer to record navigation and reading time (below). Off by default; content links turn it on, and their instructions say so.
- An **extra** (the reader's own annotation) gains `url`, the page it was made on (a reader can follow links away from the document), and `rev`, so an edited comment wins over its earlier text in any merge or fold, exactly as answers already do.
- **Anchors** stay the W3C `TextQuoteSelector` (`exact`, `prefix`, `suffix`), which survives edits to the page, plus a new `occurrence`: which match of `exact` in the page this is, from 1. The viewer always records it, so an export reads as the asked-for *(page, text, occurrence, comment)*; anchoring uses it only to break a tie the context cannot.

### Identity: `reader`, with `user_id` as an alias

The link's `?reader=` was already the self-declared id; `?user_id=` is accepted as the same thing, so a link written either way works. Without either, the viewer makes a random id on first visit and keeps it in this browser's storage (`annoquest:device`); it is the reader's id until a link names one, and is sent with every event as `device`. No fingerprinting: an IP plus browser signature is personal data whose use needs consent under GDPR / ePrivacy, is unstable (mobile networks, updates), and adds nothing a stored random id does not. The instructions shown on opening say plainly that everything, including which pages are opened and for how long, is sent automatically; that is the notice. A reader who clears site data (or Safari's 7-day rule for script-written storage) starts with a new id: nothing on the server is lost, it is simply a second reader key in the export.

### The event log is the truth

Every change the reader makes, and every page they look at, is an **event**: small, append-only, with a random `id` (so a resend is harmless), the `session` (one per page load), a per-session `seq`, the client time `at`, the `reader` and `device`. Types:

| type | payload | when |
|---|---|---|
| `open` | viewport size | a session starts |
| `view` | `url`, `title` | a page is shown in the frame: the first load, a followed link, an in-app route (`#/…`) |
| `visibility` | `state` | the tab is hidden or shown again |
| `beat` | `url`, `active`, `depth` | every 15 s while visible; `active` if the reader scrolled, pointed or typed since the last one; `depth` the furthest fraction of the page scrolled to |
| `answer` | `item`, the whole `answer` (with its `rev`) | an item is answered or the answer changes |
| `extra` | the whole extra (with its `rev`) | a comment is added or edited |
| `remove` | `extra` id | a comment is deleted (a tombstone) |
| `name`, `finish` | the name; nothing | as before |

Events carry *states*, not diffs: an `answer` or `extra` event holds the full record at that revision, so the **fold** (`foldEvents`, pure, in `src/events.ts`) is: dedupe by id, order by `(at, seq)`, keep per answer and per extra the highest `(rev, at)`, apply tombstones. It gives back the same `Responses` document the viewer holds, so `collect`, `summarize` and the reply link work unchanged on it. The viewer does not decide what to send in the UI code: it diffs the previous and next `Responses` on every store change and emits what changed, so the state code stays as it was. On reload the viewer folds what it kept and what the server holds for this device, and resends anything the server lacks (closed offline) the same way.

**Analytics** come from the same fold: per reader and per page, the views, first and last time seen, *dwell* (time the page was on screen with the tab visible, each gap capped at 45 s so a laptop left open does not read as an hour of reading), *active* time (the part with interaction), and the furthest scroll depth; plus sessions and a timeline. That is the export: `annoquest export <events…> [--request] --format json|markdown`, final state plus analytics per reader.

### Content links, and why a proxy

`thorwhalen.com/annoquest/?content=<url>&t=<token>[&reader=<id>]` opens any page for freeform annotation; the viewer builds the request itself (one document, no items, `allowExtra`, `track`, the default instructions, the server's sink), with an id derived from the token and the URL so every reader of one link lands in one request.

Highlighting needs the page's DOM, which a frame from another origin hides. So:

- **A page on the viewer's own origin** (e.g. `thorwhalen.com/cosmo_compass/`) is framed directly, with its scripts on: it already runs on this origin when visited, so framing it adds no trust, and single-page apps (Cosmo Compass is one) only render with scripts. Its in-app routes count as pages.
- **A page anywhere else** goes through the server's **proxy**: it fetches the HTML, makes every subresource absolute to the original host (images and styles load from there), rewrites same-site links back through the proxy (so following them stays annotatable) and other links to open a new tab, drops scripts, `<base>` and meta refreshes, and serves it with `Content-Security-Policy: sandbox allow-same-origin allow-popups …` and no `script-src`: no script runs in it, framed or visited directly. Pages drawn by JavaScript therefore show only their server-rendered part; that is the price of not running a stranger's code on this origin.
- **Not an open proxy.** The token is an HMAC, under a secret the server makes for itself in its data directory, of the page's *origin*: it lets that one site be proxied (and its links followed) and lets a content request for it be registered, nothing else. Links are made by the server's owner (`python -m annoquest_server link <url>`, which prints the link). The proxy also refuses non-http(s), non-default ports, and any host that resolves to a private, loopback, link-local or reserved address (checked on the resolved address it then connects to, and on every redirect hop, so DNS rebinding cannot slip through), caps the page at 5 MB and 10 s, and only proxies HTML (anything else gets a page with a link to open it in a new tab).
- Same origin, honestly stated: a proxied page is served from the viewer's origin, without scripts or forms, so it cannot read storage or post anything; its images can still request URLs on this origin, which is why only sites the owner chose are proxied.

### Server: a public mode beside the gateway mode

`mk_app(public=True)` is the deployment for a site with no sign-in in front (tw): readers are who their events say; requests are readable by anyone holding their (unguessable) id; a request is registered by its owner on the server (`python -m annoquest_server put-request <file>`, the same write-once store) or, for a content request, by any viewer holding a valid token; events are accepted for registered requests, size-capped per batch and per reader; a device reads back only its own events (its id is random, so nobody else can ask for them); nobody reads everyone's answers over HTTP; the owner exports from the data directory. `api_prefix` (default `/api`) lets a platform that mounts the app under its own path (enlace mounts it at `/api/annoquest`) drop the inner `/api`. The gateway mode (iq) is unchanged, with events added beside the old whole-document saves, which it still reads.

Storage adds `events/<request id>/<device>/<stamp>.json` (`{"events", "by", "at"}`), write-once like everything else.

### Deployment on tw

A path, `thorwhalen.com/annoquest/`, not a subdomain: on the same origin as every page the owner hosts, those are annotated live with their scripts, with no proxy; enlace mounts apps by path, so it needs no new DNS name, certificate or edge route. The tw_platform app is a page shell (the built viewer with `<meta name="annoquest-api" content="/api/annoquest">`) and a three-line `server.py` over `annoquest_server.mk_app(public=True, api_prefix="")`, `access = "public"`, unlisted.

### Not built in v0.2

Reading answers back across devices for a self-declared reader: it would let anyone who knows a reader's id read their comments.

## v0.3: the owner page

The owner lists their requests, reads each reader's comments, answers and reading times, downloads the export, and makes links, from a phone. Nobody else sees any of it.

### A second app over the same data directory

The reader app stays public and owner-less (v0.2). The owner page is a separate app, `annoquest_server.mk_owner_app`, over the same data directory, meant to be mounted behind the platform's sign-in with the owner as its only allowed user (on tw: its own enlace app, `access = "protected:user"`, `allowed_users` the owner's addresses, like the other owner pages). Two apps because access is decided per app on the platform: one app cannot be public for readers and signed-in for its owner without the app judging identity itself, which is the platform's job. Every caller of the owner app is the owner. For defence in depth it takes `owners` and an `identity` function (default: none, trust the gate); given both, a caller whose identity is not an owner is refused, so a mistaken manifest fails closed.

Its API (no prefix under a platform that mounts it at an API path, `/api` when served alone):

| route | what |
|---|---|
| `GET /requests` | every request: id, title, kind (content or guided), the page for a content request, revisions, registered at, readers, devices, events, last activity |
| `GET /requests/{id}` | the latest revision |
| `GET /requests/{id}/events` | every event batch (what `python -m annoquest_server events` prints) |
| `POST /links` `{url, reader?}` | a content link for a page, signed with the server's secret (what `python -m annoquest_server link` prints) |
| `GET /config` | the viewer's address, so the page can show the link of an existing content request |

It never writes events or requests: readers write, the owner reads. Deleting a reader's data stays a deliberate act on the server (move their event folders out), not a button.

### The page: one more single-file build, the same fold

`dist/owner.html` is built like the viewer (vite, one file, the same `</head>` escaping), from `owner/`. Stats and exports are computed in the browser with `foldBatches`, `exportLog` and `exportMarkdown` from the library, so the page, the CLI's `export` and any agent read one fold. `annoquest owner-page --api <path>` writes it with the API address baked in (as `annoquest viewer` does).

Views are hash routes, each a history entry so Back walks back through them: `#/` (requests, newest activity first, and the link maker), `#/r/<id>` (the request: its link, its readers with time and comment counts, downloads for everyone), `#/r/<id>/<reader>` (one reader: comments with their passages, answers, a page table with time on screen, active time and furthest scroll, a download for that reader). Phone first: one column, tables become stacked rows below 600 px.

### Scroll depth on in-app routes

The tracker measured depth only on scroll events, so a page reached by an in-app route without scrolling had none (and so did a short page). It now also measures at every beat, on the document currently shown; depth stays the furthest seen per page.

## v0.4: review groups

*2026-11-22.* A small group reviewing one page needs to see and answer each other's comments, and the owner needs to mark a point as handled, without the discussion moving to a chat. Opt-in per link set; without a group nothing changes (a browser reads only its own events).

- **Replies.** An extra gains `parent`, the id of the comment it answers (any member's). A reply keeps its parent's target, so it highlights the same passage. Nested replies are shown flat under the first comment of their thread.
- **Resolve.** A new event, `resolve {extra, resolved}`, folded per reader into `Responses.resolutions` (latest wins). For the group, a comment is resolved by the latest resolve or reopen of its **author** or of the **owner** (the owner wins a tie); anyone else's is ignored. The result says `byOwner`, and labels come from that, never from the reader key, which a reader chooses (`groupThreads` in `src/events.ts`, which the viewer, the owner page and the export share; given a `group`, it counts only that group's readers).
- **The group.** `python -m annoquest_server link <url> --group <name>` (and the owner page's link maker) adds `g=<name>&gt=<token>`, the token an HMAC under the server's secret of the group name and the content request's site, so one group can review several pages of one site. **A group name therefore belongs to its group on the whole site: reuse a name only for the same people.** Names are `[A-Za-z0-9_.-]{1,64}`. Groups exist for content links only. Batches sent through such a link carry `group`; the server stores them only with a valid token, and never stores the token.
- **Reading.** When a grouped (or owner) batch arrives, the server also writes a reduced copy to `groups/<request id>/<salted group key>/` (`_owner/` for the owner): its `extra`, `remove`, `resolve` and `name` events, under its reader key (the signed-in identity behind a gateway), with the device id replaced by a salted hash, since a device id is the key to reading that device's events back. `GET /requests/<id>/groups/<name>?t=<token>` reads only that folder: comments, never reading times, client details or device ids, and never a walk over every device's events. The viewer reads it on load and every 20 s while visible, and shows a **Discussion** (threads, Reply, Resolve on one's own comments) in place of "Your comments"; the other members' passages are highlighted too.
- **The owner** resolves from the owner page (`POST /requests/<id>/resolve`), stored as an event batch with `role: "owner"`, set by the server only (a client's `role` is stripped), under a device id derived from the data directory's salt, which nobody can name to read it back. The owner's events fold as their own reader, kept apart from any reader who calls themselves `owner`.
- **Export.** The Markdown export adds a *Discussion* section: each thread, its replies indented under it, and who resolved it.

In public mode identity stays self-declared inside a group, as before: a member could send events under another member's reader key. The group token keeps strangers out; it does not authenticate members to each other. Behind a gateway, a member's reader key in the group is their signed-in identity.

## v0.5: the remote surface, and never losing a comment

*2026-12-08.* A page whose DOM the viewer cannot read (another origin, or a page served in a sandbox without `allow-same-origin`, as a share page is) could only be annotated through the proxy, which drops its scripts: an interactive page showed only its static part. Issue #41.

### The surface seam

The guide's document side is an operations interface, `DocSurface` (`viewer/surface.ts`): `anchor(item)` (a `Placement`: how and where a passage was found, no live `Range`), `paint(state)` (this document's items, which is current and done, and the comments shown on it, by id and target), `reveal(item)`, `unplaced()`, and events back: a selection, a pick (an item's passage or a comment's highlight was clicked), a page (address, title, language), placements changed, activity. Two implementations:

- **local**: a `DocFrame` the viewer can reach (a same-origin frame, a shadow root), with its click and selection listeners and, for a live page, the re-read after it re-renders. A page that never goes quiet (a clock, an animation) is re-read at least once a second while it changes.
- **remote**: each operation is a message to an **agent** inside the page; the agent is the same local implementation running there, plus a message adapter (`viewer/agent.ts`, built as one classic script, `dist/agent.js`, about 18 KB).

The viewer chooses per document: a frame it can read is local; else, if the page's agent connects within 2.5 s, remote; else the document's `agent.fallback` (for a content link, the proxy's copy); else it is shown detached, as before. A `url` document with `agent` is framed **isolated** (`allow-scripts allow-forms allow-popups`, no `allow-same-origin`): its scripts run in an opaque origin, never the viewer's, so even a page that redirects to the viewer's own origin cannot reach the viewer's storage. A content link asks for this with `agent=1` (`link --agent`, `content_link(..., agent=True)`); the request id is unchanged, so readers of one page share one request either way.

Everything durable stays in the viewer (drafts, outbox, event log, identity): the page holds nothing a reader could lose.

### The protocol (version 1)

```
agent  → parent   hello {protocol, capabilities}   on start, and in answer to probe; to any origin (it carries nothing)
viewer → frame    probe                            until an agent answers or the wait ends
viewer → frame    connect {protocol}               the agent fixes the viewer's origin: from then on it hears and posts to that origin only
agent  → viewer   ready {page, capabilities}       now the page is remote; the viewer paints
viewer → frame    paint {state}, reveal {item}
agent  → viewer   placement {anchors, unplaced}, selection {target, text}|null, pick {item|extra}, page {url, title, lang}, activity {depth}
```

Every message is `{annoquest: 1, type, …}`; another version is ignored, so the viewer falls back. A bad entry in a placement report is dropped, not the whole report, and the agent cuts what it sends to the sizes the viewer accepts.

**Navigation.** A page that navigates (a reload, a followed link) gets a fresh agent, which says hello again. The viewer connects it but sends it nothing until it is ready and has said which page it is: the same page is painted again; another page on the document's site is painted for that page (only the comments made on it); a page on another site is not the document, so the view detaches and the page gets nothing. A frame that loads a page without an agent detaches too.

**Trust.** The viewer takes messages only from its document frame's window (`event.source`) and, unless the page is opaque, only from the document's origin; the agent takes them only from `window.parent`, only from an allowed origin (those named in `data-viewer` on its script tag, `*` for any; by default the origin the script was served from, which is the viewer's host), and then only from the origin that connected first. Both sides check every message's shape and sizes (`readFromAgent`, `readToAgent`) and treat it as untrusted input. The viewer sends the page only what it shows: passage targets and opaque ids, never a comment's text, a name, the device key or a token. Since an opaque page cannot be named as a target, the viewer posts to it with `*`, and a page in an opaque origin cannot be told from another page on any site by its origin: the page's own report of its address is what decides which comments are painted on it, which is why other sites get nothing (above) and nothing but targets is ever sent. Page addresses and titles reported this way go into the reader's log and the owner's export as plain, escaped text.

**Known limit: `agent=1` is not signed.** The content token covers the page, not the mode, so whoever forwards a content link can add `agent=1`: the reader's browser then loads the page directly (with its scripts) instead of the proxy's copy, and falls back to the copy after 2.5 s if no agent answers. Signing the mode changes the token format; it waits for the next change to content links.

### Hooks, for pages whose text is not in the DOM

A page sets `window.annotationHooks = { describe(), paint(state), reveal(target, id) }` and signals with DOM events (`annoquest:selectionchange`, `annoquest:pick`). The hooks are read by the local surface, so they work wherever the page runs: through its agent, and in a live frame on the viewer's own origin. A comment with only a selector that no hook placed is listed as unplaced. `describe` returns the reader's selection as a target with a W3C `FragmentSelector` or `SvgSelector` (`Target.selector`, new and optional: the viewer stores it, only the page interprets it); `paint` draws the highlights and says which comments it placed. DOM text keeps working beside the hooks: both paint, and either may place a comment.

### Never losing a comment

- **Couldn't place.** Painting reports the comments whose passage the page no longer has; the panel lists them, with their quote, above the comments. They stay editable and are never dropped.
- **Download my comments**, Markdown (`readerMarkdown`) or JSON, in the panel whenever the reader has written anything.
- **The resume link.** The server reads a reader's own events back by their device id (`/events/mine?device=`), so that id is a bearer secret. "Copy my private link" puts it in the URL fragment (`#aqk=`, which the browser does not send with the page request). Opening the link takes the key out of the address bar (the browser's history may keep it) and **asks** the reader whether to continue those comments here: a link anyone could forward must not switch a reader's identity silently. On yes, this browser first sends what it has not sent yet under its own device, then uses the resumed one for that request only; nothing written before is merged into the resumed identity, and the panel shows the switch with a way back. It is offered only where the server keeps the comments by device (an http sink, nobody signed in) and says plainly that whoever holds it can read and change the comments. If the clipboard refuses, the link is shown to copy by hand.
- **Scrolling.** The guide scrolls to a passage when the reader moves to it, never because the page re-rendered or a comment arrived; a reader who scrolls while the guide is still settling wins.

