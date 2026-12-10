# ADR 0001: publish targets, with a GitHub Discussion as the first one

*2026-12-10 · status: accepted (revised after an adversarial review) · issue: [i2mint/annoquest#45](https://github.com/i2mint/annoquest/issues/45)*

## Context

A reader's answers and comments are saved as they type: on the device (seam 3), then to annoquest's server as events (seam 4, the `http` sink), which stores them write-once. The server is the record, and nothing a reader writes is ever lost: the outbox survives reloads, and the server keeps every batch.

A share's author may want the result somewhere else too, where the rest of the conversation already lives. GitHub is the first such place: issues, discussions, notifications, and agents that read through `gh`. The question is how annoquest's persistence gets a seam where GitHub, in one or more ways, plugs in, and which of those ways are robust.

Writing to GitHub as the reader types is wrong (notifications, noise, rate limits), so this is not a new sink. It is a separate step: the reader presses **Submit**, and what they have written is copied to a target.

## What GitHub allows (sources at the end)

- Discussions are GraphQL only: `createDiscussion`, `addDiscussionComment` (with `replyToId` for a reply), `updateDiscussionComment`, `deleteDiscussionComment`. Replies nest one level: a reply goes under a top-level comment, never under another reply [1][2].
- Anyone may edit their own comments, and a repository admin may edit anyone's (checked on 2026-12-10: `viewerCanUpdate` is true for an admin on other people's discussion comments). So whoever posts a comment can update it on a second submit.
- A GitHub App posts with an installation token as `app-name[bot]`. The token lasts 1 hour and is minted from the App's private key, so the server can always get a fresh one. The App needs one permission, Discussions read and write, and reaches only the repositories it is installed on [3][4].
- A reader posting as themselves needs a user-to-server token from the App's OAuth flow. The code exchange needs the App's client secret, and github.com's OAuth endpoints do not answer CORS preflights, so a backend has to do the exchange. The token reaches only repositories that the App is installed on and that the user can access, so a private repository is closed to readers who are not collaborators. It expires after 8 hours, with a 6-month refresh token [5][6].
- giscus and utterances both work this way. They exchange the code on their own backend, keep the encrypted token in the page's localStorage, and post comments from the browser as the user. The container (a discussion or an issue) is created by a bot on first use. Neither edits comments, and giscus requires a public repository [7][8].
- An HTML comment (`<!-- … -->`) is hidden when the Markdown renders and kept in the `body` the API returns. That is checked for issue comments; giscus relies on it for discussion bodies [9].
- Content creation is limited to 80 requests a minute and 500 an hour, and some endpoints are lower. GraphQL can report a secondary limit as an error in a 200 response. Writes should go one at a time, at least a second apart, and honour `retry-after`, waiting at least a minute when there is none [10][11].
- An edited comment keeps its edit history (`userContentEdits`), readable by anyone who can read the repository [12].

## Options

The table compares the options on what the issue asks: what the reader needs, what can be spoofed, the secrets and scopes, edits after a submit, and failure.

| | A. The reader's own account (giscus) | B. The server publishes as an App, for the reader | C. The server publishes with the author's token |
|---|---|---|---|
| The reader needs | a GitHub account; for a private repository, collaborator access; an OAuth sign-in from inside the viewer | nothing new | nothing new |
| Author shown on GitHub | the reader (verified) | `annoquest[bot]`, with "**Ana** (via annoquest)" in the body (claimed, as annoquest's identity is today, or server-asserted where a gateway signs readers in) | the share's author, saying what the reader wrote (misattributed) |
| Spoofing | none | a reader can type any name, exactly as today (seam 5), and the name is shown as a claim; they cannot choose where anything is posted, and their text cannot fake the attribution line or a marker | as B, and the author's own account carries it |
| Secrets, scopes | App client secret, private key and a token-encryption key on the server; a user token in the browser | App private key on the server; installation tokens minted hourly, Discussions only, on the installed repositories | a personal token on the server, for the author's whole account unless fine-grained |
| A second submit | the reader updates their own comments while their token is valid | the bot updates its own comments | the token updates its own comments |
| Failure | an expired token means signing in again; a non-collaborator cannot post to a private repository at all | retried by the server; the reader's answers are already on the server | as B |
| Robust for annoquest's readers? | **No.** annoquest's readers are often clients without GitHub accounts, and they cannot see a private repository | **Yes** | It works, but every comment is attributed to the wrong person |

A fourth way GitHub could hold annoquest's data is as the server's own store: the event files committed to a repository. That moves the record onto a rate-limited, commit-per-write backend in exchange for nothing the reader sees, so it is not proposed. The server's store stays files on disk.

## Decision

**B: a publish target on the server, and a GitHub Discussion target that posts as a GitHub App on the reader's behalf.** annoquest's server remains the record and the default. GitHub is a copy, made on Submit, that the server can always redo or refuse.

A can be added later as a second way of authoring for readers who do have GitHub: the job's `author` field, below. It changes who posts, not the seam, the journal or the mapping. It is not built now.

This revision answers an adversarial review of the first draft. That review's verdict was "robust with the fixes", with three blockers: the request body chose the target, a leaked link could post without limit through the owner's App, and names and text went to GitHub as raw Markdown. Each is fixed below.

### The seam

The target is server-side, because it needs a secret that the browser cannot hold.

```python
@dataclass(frozen=True)
class PublishJob:
    request: dict            # the revision being published
    submission: dict         # what the reader submitted: their answers, as they saw them
    reader: str              # hashed reader key
    display_name: str        # the name to show, never an identity header's value
    author: Author = BOT     # who posts: the App (v1); the reader's own token (option A, later)

class Target(Protocol):
    def setup(self, request: dict, *, journal: Journal) -> None: ...   # idempotent reconcile
    def publish(self, job: PublishJob, *, journal: Journal) -> None: ...  # idempotent
```

- `mk_app(targets=None)` maps **target names** to targets, which the server's operator configures. The default is none: Submit then records the reader's `finish`, and the server's store is the only target, as today.
- **The request never chooses its target.** The owner binds one with `python -m annoquest_server publish-setup <request id> --target <name>`. That command also checks the repository's visibility, reconciles the Discussion and its note comments, and writes the binding to the store. A request with no binding has no Submit button, and its submit endpoint answers 404. A client in gateway mode who can register a request, a content-link holder in public mode, and a later revision all have no say in where anything is posted.
- `Journal` is an append-only writer, injected and called before and after every GitHub write: first the intent, then the result with the node id. The state of a job is a fold of its journal. It lives in files under `publish/<request id>/`, write-once like the rest of the store.
  - The request's journal (the Discussion and its notes) is named by the target and the place it writes to (`Target.place()`: for GitHub, the repository's node id, which a rename or a transfer keeps). Each reader has a journal of their own under it that also reads the request's, so one reader's writes are never read for another's.
  - A reply's key names its Discussion, so after `--recreate` a reader's replies in the deleted one are not theirs to keep, and their next submit posts them again.
- The GitHub target's keyword seams:
  - `graphql`: by default a POST to `api.github.com/graphql` with the standard library; the alternative is the in-memory fake the tests use;
  - `token`: by default an installation token minted from the App's credentials; the alternative is a fixed token, for tests only (a personal token would be option C);
  - `container`: `discussion`; an issue, with flat comments, is the next kind.
  
  An issue target, option A, and case 2 are each a new value at one of these seams, and no caller changes.
- **Reading back** (GitHub replies shown on the page) is a later, optional `read_back(request)` on a target. The markers and the journal already carry what it needs.

NOT seams, written directly: the comment templates, the marker format, the pacing numbers, the journal's file layout.

### Case 1: pre-indexed notes, the reader's replies

The request is a guided request whose items are the notes (`A1`…`A23`, each with its quote target and text), with a comment response.

- **Setup** is `publish-setup`, run by the owner. Nothing is set up on a reader's submit.
  - The command refuses a public repository unless the target is configured with `allow_public=True`. Even then, the Discussion never carries a link that holds the request id or a group token. The request id is a bearer secret in public mode, and anyone holding it could answer and publish.
  - It reconciles per revision, keyed by item id and `itemHash`. It creates the Discussion once, adds a top-level comment for each new item, edits a changed note (the bot wrote it), and marks a removed item "*(removed from the request)*".
  - The Discussion and each comment are journalled as an intent before the call and as a node id after it.
  - To recover from a crash or an ambiguous answer (a timeout or a 5xx after GitHub may have written), the target lists the container rather than searching, because search lags. For a lost Discussion it lists `repository.discussions(categoryId, orderBy: CREATED_AT DESC)`; for a lost comment it lists the Discussion's comments. It matches the bot's own markers, and it looks before every create, so a lost journal never duplicates. After an ambiguous create it waits and lists twice before giving up. A dedupe pass deletes the bot's own duplicates of a marker, keeping the journal's node (else the oldest), and never deletes a duplicate that already has replies.
  - The Discussion's body is fixed text and is never edited; its title carries the request's title. A new title in a later revision changes nothing on GitHub.
- **Submit** (a button on the viewer's last screen, shown when the request is bound; built in `annoquest_server.submit` and `viewer/submit.tsx`):
  - The viewer flushes its outbox first, then sends its folded answers, as the reader sees them, together with the id of the last event it sent. The server answers 409 ("still sending") until it has stored that event. It then writes the submission write-once: this is what the reader chose to send, and nothing is re-derived in Python, so the TypeScript fold stays the only fold.
  - A reader can submit only for their own key: their device id or their sign-in, as for events.
  - Publishing runs in the background, so the reader can close the tab. A run that GitHub stops (an outage, a rate limit, or a pacer wait longer than two minutes) is journalled as stopped and resumed by the next worker; the app looks for such work at start and every minute.
  - **One publisher per (request, reader)**: a lease taken with `fcntl.flock`, which the OS releases when a process dies. Submissions are numbered. A publisher publishes the latest one and stops, so a double click, two tabs, or several workers resuming at startup cannot race. Any worker that wins the lease resumes pending work.
  - Only answers with text become replies, each under its note's comment. Ticks and choices without text go in one summary reply per reader under the Discussion's first comment. This keeps the comment count, and the notifications, near the number of things actually said.
  - The viewer shows the state: submitted, publishing, on GitHub, or not on GitHub yet, with the reason.
- **Rendering** never trusts the reader's text:
  - The name is escaped plain text on a fixed template line: one line, at most 60 characters. Below it goes the answer, from a fixed renderer.
  - `<!--` and `-->` are neutralised. `@` mentions, `owner/repo#N` and `GH-N` references and `github.com` links are defused with a word joiner so they notify and cross-reference no one. Control, format and bidi characters are stripped. Remote images are not rendered as images.
  - A reply whose rendered body (after escaping) is longer than a server cap (60,000 characters, under GitHub's 65,536) is refused before anything is written, never cut off.
  - The name posted is the display name the reader typed, or a listed reader's name. Never an email address, and never an identity header's value.
- **Markers**: `<!-- annoquest {"r":"<HMAC of the request id>","i":"A1"} -->`, and on a reply also `"k":"<HMAC of the request id and the reader key>"`, so a reader's tag differs between requests.
  - They use an HMAC under the server's secret (`content.load_secret`), domain-separated from its other uses, so they cannot be brute-forced back to an id or linked across servers.
  - They map a comment back to its note and reader, both for a later sync and for agents reading through `gh`.
  - A marker counts only on the template's own line, and only on comments the App's bot wrote, so a forged marker in someone's text means nothing.
- **Edits after a submit** stay in annoquest, saved as you type, and the button reads "N changes not submitted".
  - A second submit updates the replies whose text changed and adds new ones.
  - Before updating, the target reads the comment. It compares the comment with the body hash and `updatedAt` in the journal. If someone changed, hid or deleted it on GitHub, it is left alone and flagged on the owner page. A reply deleted on GitHub is never recreated automatically.
  - Withdrawing an answer deletes the bot's reply (a reply has no children, so the thread stays readable). Editing would not hide it: GitHub keeps a comment's edit history (`userContentEdits`), and anyone who can read the repository can open it. The panel tells the reader this before they submit.
- **Limits**, because an App's write budget is shared by every request on the server and by the owner's other use of it:
  - GitHub's secondary limits are 80 content creations a minute and 500 an hour. GraphQL can report them in `errors` on an HTTP 200, and with no `retry-after` the wait is at least a minute [10][11].
  - annoquest budgets well below that: by default 20 writes a minute and 300 an hour, one token bucket shared across processes under a file lock, with a fair share per request.
  - Per request: a cap on submissions per reader per hour and on replies per reader, and a switch the owner turns to stop publishing.
  - In public mode, a new reader's first submission waits for the owner's approval on the owner page, which shows what the reader wrote. A leaked link can then fill annoquest's store, as it can today, but it cannot post through the owner's App.
  - That a request needs approval is stored with it (by the public reader app, at the first submission), so the owner app, the CLI or a resumer configured differently cannot publish an unapproved reader. An approval holds for the name the reader submitted under: a new name waits for a new one. The owner approves the submission they looked at; a newer one arriving meanwhile refuses the approval.
  - The stop switch is checked before every write, so a run in progress stops at its next write.
  - Worked budget: 50 notes cost 51 writes once at setup. A reader who comments on 10 notes costs 10 to 11 writes. That is about 25 such readers an hour within the default budget.
- **Failure**:
  - Only network errors, 5xx, rate-limit and token errors (a token refused twice in a row fails), and unexpected errors, are retried: the run stops and is resumed later, after a wait that doubles from a minute up to an hour, by at most a few workers per process. Pending jobs resume when a worker restarts.
  - A reader is told a reason code (`setup`, `refused`, `unavailable`, `server`), never GitHub's or the server's own text, which the owner sees.
  - A validation error, NOT_FOUND, FORBIDDEN, a locked Discussion or an oversized body fails that one write. The failure is recorded with its reason, and the job carries on with the rest.
  - A deleted Discussion or an uninstalled App (the token mint answers 404) fails the job. The reader is told, the owner page shows it, and only the owner's `publish-setup --recreate` makes a new one. Every setup, recreate and reset starts a new *generation*, and each run records the one it started in: a copy that failed or was partial before a newer generation is due again (every copy, after a recreate), so replies return within a minute, with no race against a run in progress. A reader who submits the same answers again after a failure asks for the copy again (counted in the hourly limit). A reply someone changed on GitHub is reported as such and is not retried: only the owner's reset clears it.
  - In every case the reader's answers are already in annoquest's store and on their device, so a GitHub failure can delay the copy but never lose what was written.
- **Privacy**:
  - The repository is the operator's choice, made once per target and bound per request by the owner.
  - When a request is bound, the viewer's "More information" panel ([i2mint/annoquest#44](https://github.com/i2mint/annoquest/issues/44)) and the Submit button say so: "When you submit, your replies are copied to a GitHub discussion (owner/repo) under the name you gave. Text posted there may stay in GitHub's history and notification emails."
- **The first build step is a live check as the App**, run by `publish-setup --check` on the bound repository. It creates a Discussion, adds a comment, updates it, reads the body back with its marker, then deletes both. Two of the design's assumptions are not documented by GitHub: that an installation token can update its own discussion comments, and that discussion comment bodies keep HTML comments. Publishing stays off for a target until that check has passed, and its recorded exchange is what the in-memory fake is kept honest against.

### Case 2: free highlights

Case 2 stays a design until case 1 has run on a real document. It is the same target, with each highlight sent as a top-level comment carrying its W3C selector (quote, prefix, suffix) in the marker.

## Transfer

A bound repository, or the App, may later move to another owner, typically from a personal account to an organization. What survives, as checked on 2026-12-10 against GitHub's documentation (marked "likely" where GitHub does not say, so the live steps below verify it):

- **The repository**: its id and node id survive a transfer (confirmed for the numeric id; likely for the node id, which is built from it). Its discussions move with it, with the same numbers, node ids and categories (likely), and old URLs redirect (confirmed). A redirect is lost if a repository with the old name is created at the old owner.
- **The App**: a private App can only be installed on the account that owns it, so once the repository belongs to an organization, an App still owned by the person cannot reach it. The App is transferred to the organization (an organization owner approves) and installed there, on that repository only: a new installation, with a new id. Its App id, slug and bot user survive the transfer (likely), so the comments it wrote are still its own to update and delete.
- **annoquest**: the binding names the target, and the journals are named by the repository's node id, so neither changes. The installation is looked up from the repository when a process first mints a token, and again after a mint is refused, so it needs no configuration; but a running app keeps the repository name it read from `targets.json`, so the apps are restarted after that file changes.

What has to be redone, in this order:

1. `publish-stop <id>` for each bound request (submissions are still stored; a run in progress stops at its next write). Wait until `publish-status <id>` shows no reader `publishing`: a run that loses access mid-way would record its notes as deleted.
2. Transfer the repository; the new owner accepts.
3. Transfer the App; an owner of the receiving organization approves. Install it on the organization, for that repository only.
4. The new owner generates a private key. Replace `ANNOQUEST_GITHUB_PRIVATE_KEY_B64` in the server's environment.
5. In `targets.json`, set `repo` to the new `owner/name` (and `app`, if the slug changed). Then restart both apps (the reader app and the owner app), and only then revoke the old key.
6. `publish-setup <id> --target <name> --check`: a new live check for the new name and installation, then a reconcile that should write nothing.
7. `publish-stop <id> --resume`, then `publish-status <id>`: no failures. The next submit that changes a reply checks that the App can still edit its old comments.

If the App cannot be transferred and a new one is registered instead, its bot is a different author, and the old comments are no longer the target's own. Give the target a new name in `targets.json` (a new journal), bind new requests to it, and leave the old Discussion as a record.

## Consequences

- New server state: bindings, submissions and journals, as write-once files under `publish/`, folded like the event log. The sink, the event log and the request schema do not change.
- New HTTP endpoints: `POST /requests/{id}/publish` (submit) and `GET /requests/{id}/publish/mine` (state). The viewer gets a Submit control and a state line. The owner page gets approval and a stop switch.
- New owner commands: `publish-setup <id> --target <name> [--check] [--recreate]`, `publish-status`, `publish-approve`, `publish-stop [--resume]`, `publish-reset` and `publish-run`.
- One optional extra, `annoquest-server[github]`, for signing the App's JWT.
- **What only the owner can do**: register the GitHub App (Discussions read and write, no OAuth), install it on the target repository, and put its id, private key and installation id in the server's environment. That is a manual task. The code and its tests need none of it, because the GitHub target is tested against an in-memory fake of the GraphQL API. Turning publishing on needs the live check, which needs the App.
- The GraphQL client for discussions is an extraction candidate. correspond's GitHub channel already writes discussions, through the `gh` command, which a server cannot rely on.

## References

1. GitHub GraphQL reference, Discussions. https://docs.github.com/en/graphql/reference/discussions
2. Using the GraphQL API for Discussions. https://docs.github.com/en/graphql/guides/using-the-graphql-api-for-discussions ; one-level replies: https://github.com/github/gh-aw/issues/23944
3. Authenticating as a GitHub App installation. https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation
4. Differences between GitHub Apps and OAuth apps. https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps
5. Generating a user access token for a GitHub App. https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app
6. Authorizing OAuth apps (no CORS preflight on the OAuth endpoints). https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
7. giscus: https://giscus.app/ ; https://github.com/giscus/giscus (SELF-HOSTING.md, ADVANCED-USAGE.md)
8. utterances: https://utteranc.es/ ; https://github.com/utterance/utterances-oauth
9. Hiding content with HTML comments. https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax
10. Rate limits for the REST API (secondary limits apply to GraphQL too). https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
11. Rate limits and query limits for the GraphQL API. https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
12. DiscussionComment (`userContentEdits`). https://docs.github.com/en/graphql/reference/objects#discussioncomment ; tracking changes in a comment: https://docs.github.com/en/communities/moderating-comments-and-conversations/tracking-changes-in-a-comment
