# annoquest

Guided annotation requests, agent-first. Give a reader one or more documents and a prioritised list of things to read, check and answer; they get one link, are walked through the most important items first, and every answer is saved as they give it (and, with a server, sent automatically). You, or your agent, collect the answers and see what is aligned, what needs discussing, what is blocked and what is still waiting.

Or skip the items: a **freeform** link opens any web page for the reader to highlight passages and comment on them, follow its links, and come back to edit; every comment and every page they open is sent as it happens, and `annoquest export` gives you each reader's comments and how long they spent on each page.

```bash
npm i -g annoquest            # or: npx annoquest …
annoquest bake request.json --inline --out review.html     # one self-contained page: send it, host it anywhere
annoquest collect answers/ --request request.json --format markdown
```

A request is plain JSON (the Zod schema in [`src/spec.ts`](src/spec.ts) is the source of truth; `annoquest schema` prints it as JSON Schema):

```json
{
  "title": "Pilot plan: please review",
  "requester": { "name": "Ada" },
  "readers": [{ "id": "sam", "name": "Sam" }],
  "documents": [{ "id": "plan", "source": { "kind": "url", "url": "pilot-plan.html" } }],
  "items": [
    { "title": "Skim the goals", "prompt": "Read the two goal paragraphs.", "priority": "must", "response": "read", "target": { "section": "goals" } },
    { "title": "Timeline", "prompt": "Is two weeks realistic for three sites?", "priority": "must", "response": "agree",
      "labels": { "agree": "Realistic", "reservations": "Tight but OK", "disagree": "Unrealistic" },
      "target": { "section": "timeline", "quote": { "exact": "ship the pilot to three sites in two weeks" } } }
  ]
}
```

## What the reader gets

The document on the left with every asked-about passage highlighted, a guide on the right. One main button (**Next**), the current priority tier open and the later ones folded with their counts, the passage itself shown in the card, a reason asked for whenever an answer blocks, and a neutral "not my area" in every opinion preset. They can select any other passage and comment on it. The save state is always visible: *saved on this device*, *sent*, *will send when back online*, *sign in again*.

## Freeform links (any page, highlights and comments, reading time)

With the server adapter running, its owner makes a link for any page:

```bash
python -m annoquest_server link https://example.org/essay.html --viewer https://your.site/annoquest/ [--reader ann] [--lang fr] [--group team]
# → https://your.site/annoquest/?content=https%3A%2F%2Fexample.org%2Fessay.html&t=…&reader=ann
```

The reader sees the page with a side panel: the instructions (there is nothing to save or submit; reading is recorded), their comments, editable. They select text and comment; they can follow the page's links (on the same site) and comment there too. Without `reader=` (alias `user_id=`), each browser gets a random id of its own.

With `--group team`, every link made for that group shares one discussion: its readers see each other's comments (never their reading times), reply to them, and resolve their own; the owner resolves any of them from the owner page. Without a group, each reader sees only their own comments.

The viewer speaks English or French (more languages are one catalogue each, in `viewer/i18n.ts`). It takes the link's `lang=` (`--lang fr`), else the page's `<html lang>`, else the reader's browser languages. Only its own words are translated: what you wrote in a request is shown as written, except the content link's default instructions, which are also the notice that reading is recorded and are shown in the reader's language with the same meaning.

Every change is an **event** (a comment added, edited or removed, an answer, a page view, a heartbeat while the page is visible), sent in small batches as it happens and kept in an outbox until the server has it (of an answer still waiting there, only its latest state is sent). The final state is a pure fold of the events, so the server's log alone rebuilds it, edits included:

```bash
python -m annoquest_server events <request id> > events.json     # on the server
annoquest export events.json --format markdown                   # per reader: comments (page, passage, occurrence, comment), answers, time per page
```

Or from a phone: the owner page (`annoquest_server.mk_owner_app`, mounted behind your sign-in) lists the requests, each reader's comments and reading time, downloads the export and makes links.

A page on the viewer's own site is framed live, scripts and all. Any other site goes through the server's proxy, which serves it without scripts and only for sites the server's owner made a link for (the token in the link is an HMAC of the site). See [docs/design.md](docs/design.md#v02-freeform-annotation-the-event-log-and-content-links).

### Pages on another site that keep their scripts: the in-page agent

A page on another origin (an interactive page, a sandboxed share page) can stay live, scripts running, if it carries the **agent**, one classic script served beside the viewer:

```html
<script src="https://your.site/annoquest/agent.js" data-viewer="https://your.site"></script>
```

and the link asks for it (`link … --agent`, which adds `agent=1`). Only the viewer may connect to it: the origins in `data-viewer`, or by default the origin that served the script. The viewer then frames the page itself, isolated (scripts on, opaque origin), and drives it over `postMessage`: it finds and paints passages, scrolls to them, and hears the reader's selections and clicks. When no agent answers it shows the proxy's copy, as without `--agent`. A page whose text is not in the DOM (a canvas, a PDF viewer) registers `window.annotationHooks = { describe, paint, reveal }` and comments carry a W3C `FragmentSelector` or `SvgSelector`. `annoquest agent --out agent.js` writes the script for a host; the server serves it at `/agent.js`. Protocol and trust rules: [docs/design.md](docs/design.md#v05-the-remote-surface-and-never-losing-a-comment).

Readers can **download their comments** (Markdown or JSON), copy a **private link to continue on another device** (it carries their device key: whoever holds it can read and change their comments; opening it asks before switching), and comments whose passage a changed page no longer has are listed as **couldn't place**, never dropped.

## Response types

Built-in presets (`annoquest presets`), each option tagged with a tone (positive, neutral, attention, blocking) so collection works the same for all of them:

| Preset | Options |
|---|---|
| `read` | I've read this |
| `noted` | Noted · I have a question |
| `agree` (default) | Agree · Agree, with reservations · Let's discuss · Disagree · Not my area |
| `consent` | Good enough for now · Concern, but go ahead · Objection · Stand aside |
| `implement` | Already implemented · Will implement · Let's discuss · Won't implement · Not my area |
| `approve` | Approve · Approve with changes · Changes required · Not relevant to me |
| `gradient` | Kaner's eight gradients of agreement |
| `fist-to-five` | 0 to 5 |
| `moscow` | Must · Should · Could · Won't (this time) |
| `comment` | a free comment |
| `label` | your own categories (define `options`) |

Override the wording per item with `labels` (item-specific wording gets better answers than generic agree/disagree), or define new types in the request's `responseTypes`.

## Delivery, storage, sinks: the seams

| Seam | Default (no server) | Also built in |
|---|---|---|
| Document source | `inline`: `bake --inline` snapshots the HTML into the page | `url`: a live page; same-origin gets highlights, cross-origin shows the passage with a `#:~:text=` link. Its scripts stay off unless `"scripts": true` (for a page drawn by JavaScript, that you trust); passages are then re-found whenever it re-renders |
| Delivery | a baked HTML file | `annoquest link`: the request in the link fragment (`#r=`), `?spec=<url>` to a hosted JSON, or `?content=<url>&t=<token>` for freeform on any page |
| Device storage | localStorage, through a zodal `DataProvider` | any `DataProvider` |
| Sink | `local`: answers stay on the device; the reader sends a reply link or a file | `http`: every change sent as an event to an annoquest server (`"sink": {"kind": "http", "url": "/api"}`) |
| Identity | self-declared (`?reader=` or `?user_id=` in the link, else a random id kept in the browser, plus a name) | server-asserted, from a forward-auth header |

See [docs/design.md](docs/design.md) for why, and [docs/research/](docs/research/) for the prior art and the browser techniques behind it.

## CLI

```text
annoquest create <input.json> [--out request.json]           fill ids and defaults, validate
annoquest check <request.json> [--doc id=path|url]... [--write]
annoquest bake <request.json> [--out page.html] [--doc id=path|url]... [--inline]
annoquest link <request.json> --viewer <url> [--reader id] [--lang fr] [--spec-url url]
annoquest collect <file|dir|reply-link>... --request <request.json> [--format json|markdown]
annoquest export <events file|dir>... [--request <request.json>] [--format json|markdown]
                                                              each reader's final state + reading analytics
annoquest viewer [--api <url>] [--out page.html]              the built viewer, pointed at a server's API
annoquest revise <request.json> --viewer <url> [--against <published.json>] [--api <url>]
                                                              a new revision under the same id (and link)
annoquest diff <before.json> <after.json>                     items added, removed, changed
annoquest elicit <request.json> <item-id>                     one item as an MCP elicitation schema
annoquest presets | schema [request|responses]
```

Output is JSON on stdout; errors are `{"error": {"code", "message"}}` on stderr with a non-zero exit. `check` (and `bake`, unless `--no-check`) refuses a request whose passages are missing or ambiguous, and says how to fix each one.

## Library

```ts
import { createRequest, checkRequest, bakeRequest, requestLink, summarize, summaryMarkdown, foldBatches, exportLog } from 'annoquest';
```

Every function is plain data in, plain data out; the CLI is a thin wrapper.

## The server adapter (optional)

For real autosubmit and server-asserted identity, run the small Python app in this repo behind any gateway that overwrites an identity header:

```bash
pip install "annoquest-server[server] @ git+https://github.com/i2mint/annoquest"
ANNOQUEST_IDENTITY_HEADER=X-Forwarded-User uvicorn annoquest_server:mk_app --factory
```

**Revisions.** A request's sender can publish new versions under the same id, so the link already sent keeps working and shows the latest: `annoquest revise new.json --against published.json --viewer <server>` prints the diff and a link; opened by the sender, its preview has a *Publish as a new revision* button (or pass `--api` with a header your gateway accepts). Every revision is kept; answers bind by item id, so answers to unchanged items carry over, an answered item that changed shows *updated since you last answered*, and answers to removed items stay in the history and in `collect`'s summary.

**Open a request's link yourself before sending it**: that registers it (only its sender can), and the viewer shows a preview banner so nothing you click is sent. It serves the viewer at `/`, stores each request once and every save as a new file (`requests/<id>.json`, `responses/<id>/<reader>/<stamp>.json`, no emails in paths), lets a request's listed readers and its requester in, and lets only the requester read everyone's answers. `ANNOQUEST_DOCS_DIR` serves a folder at `/doc/` so documents are same-origin with the viewer. Collect by pointing `annoquest collect` at the data directory. See [annoquest_server/README.md](annoquest_server/README.md).


## The anchoring core alone

`annoquest/anchor` is the part that finds a passage again after the page changed, with nothing else attached (no zod, no zip, no DOM library): `indexText(root)` indexes the text under an element, `describeQuote(index, start, end)` turns a span into a quote with enough context to be unique, `findQuote(index, quote)` finds it (exactly, then approximately); `findQuote(text, quote)` does the same on a plain string with no DOM (exact by default, `{ fuzzy: true }` for approximate), returning offsets into your string, or `ambiguous` when the prefix and suffix cannot single out one occurrence, `positionOf` and `matchToRange` convert between DOM points and index positions.

- Folding expands ligatures (`ﬁ` matches `fi`); `fold(text)` returns the folded text with an `origin` map from each folded char back to your source offset.
- `candidates(text, quote, { spaceless, fuzzy, context })` returns every place a quote could be, each with its surrounding text, without choosing, so a caller can decide between repeats with its own evidence or report them as ambiguous.
- `{ spaceless: true }` (on `findQuote` and `candidates`) also matches with spaces ignored, so `FIELD NOTES` finds a letter-spaced `F I E L D  N O T E S`.
- Ligature folding changes `passageHash` for passages that contain a ligature.

A page that highlights passages of its own can use it without the request machinery.

```ts
import { indexText, describeQuote, findQuote, matchToRange, positionOf } from 'annoquest/anchor';

const index = indexText(article);
const range = getSelection()!.getRangeAt(0);
const quote = describeQuote(index, positionOf(index, range.startContainer, range.startOffset), positionOf(index, range.endContainer, range.endOffset));
// later, on a page that may have changed:
const now = indexText(article);
const found = findQuote(now, quote);
if (found.ok) CSS.highlights.set('kept', new Highlight(matchToRange(now, found.match, document)));
```

## Open a static page on a highlighted passage

A page in a sandboxed frame (no storage, no fetch, no modules) cannot use browser text fragments, which do not activate inside iframes. Add one classic script and the page opens on the passage its URL hash names, scrolled into view, with a small dismissible banner:

```html
<script src="highlight-on-hash.js"></script>   <!-- from annoquest/highlight-on-hash.js, about 8 KB, no dependencies -->
```

The hash is `#p=<element id>&q=<exact>&pre=<prefix>&suf=<suffix>&n=<occurrence>&from=<label>` (values URI-encoded), or a bare `#<element id>`. `p` scopes the search to that element, `from` labels the banner, and the page re-applies on `hashchange`. From code, `annoquest/highlight` has `parseHash`, `buildHash`, `highlightTarget(document, target)`, `clearHighlight` and `installHighlightOnHash(window)`; `annoquest/anchor.iife.js` is the anchoring core alone as a classic script (global `AQ`). Nothing in the format knows who links to the page.

To prepare a static page in one step, `annoquest passages page.html --out page.html --highlight` stamps stable, content-derived ids on its innermost blocks (`<prefix>-<first words>`, made unique with `-2`, `-3`; `--prefix`, `--words`) so `#p=<id>` links survive edits elsewhere on the page, and inlines `highlight-on-hash.js` (`--no-bare-id` adds `data-bare-id="false"`, so in-page anchors such as a table of contents scroll but are not tinted). From code: `stampPassageIds(document, { prefix, words })` and `inlineScript(html, source, attrs)`; `highlightTarget(doc, target, { bareId: false })` is the same switch.

## For agents

`skills/annoquest/SKILL.md` is the procedure for building a request (pick items, anchor them, choose response types, check, deliver, collect). Install it with `gh skill install i2mint/annoquest annoquest`, or read [llms.txt](llms.txt).

## License

MIT. The built viewer bundles [React](https://react.dev) (MIT), [zustand](https://github.com/pmndrs/zustand) (MIT), [immer](https://github.com/immerjs/immer) (MIT), [Zod](https://zod.dev) (MIT), [fflate](https://github.com/101arrowz/fflate) (MIT), [approx-string-match](https://github.com/robertknight/approx-string-match-js) (MIT) and [DOMPurify](https://github.com/cure53/DOMPurify) (Apache-2.0 or MPL-2.0; used here under Apache-2.0).
