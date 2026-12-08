/**
 * The event log: what the viewer sends as things happen, and the pure fold that
 * rebuilds everything from it.
 *
 * `answer` and `extra` events carry whole records, so the fold needs no history
 * beyond the events: per answer and per extra the highest `(rev, at)` wins,
 * removals are tombstones, a resent event (same id) counts once. The same fold
 * gives the reading analytics: per page, the views, the time on screen (each gap
 * capped, so a tab left open does not read as an hour of reading), the part of
 * it with interaction, and the furthest scroll.
 *
 * `diffResponses` goes the other way: the events that take one `Responses` to
 * another, which is how the viewer decides what to send without the UI code
 * knowing about events at all.
 */
import { EventBatch, Responses, type Answer, type Event, type EventInput, type Extra, type Person, type Request, type Resolution } from './spec';

/** The longest gap between two events that still counts as time on the page. */
export const DWELL_CAP_MS = 45_000;
/** How often the viewer sends a `beat` while the page is visible. */
export const BEAT_MS = 15_000;

export interface PageStats {
  url: string;
  title?: string;
  views: number;
  firstAt: string;
  lastAt: string;
  /** On screen, tab visible. */
  dwellMs: number;
  /** The part of `dwellMs` with interaction (scroll, pointer, keys). */
  activeMs: number;
  /** Furthest scroll, 0–1. */
  depth?: number;
}

export interface Analytics {
  sessions: Array<{ session: string; device: string; start: string; end: string; dwellMs: number }>;
  firstAt?: string;
  lastAt?: string;
  dwellMs: number;
  activeMs: number;
  pages: PageStats[];
  /** Every page view, in order. */
  path: Array<{ at: string; url: string; title?: string; session: string }>;
}

export interface ReaderLog {
  reader: string;
  /** `owner` for what the server's owner sent (a resolve from the owner page). */
  role?: 'owner';
  /** The review groups this reader's batches were sent through (`?g=`), if any. */
  groups?: string[];
  person?: Person;
  devices: string[];
  responses: Responses;
  analytics: Analytics;
}

const later = (a: { rev?: number; at: string }, b: { rev?: number; at: string }) => (b.rev ?? 0) > (a.rev ?? 0) || ((b.rev ?? 0) === (a.rev ?? 0) && b.at > a.at);

/** Parse event batches from anything JSON-ish (a server record `{events…, by}` keeps its `by`). */
export function parseBatches(values: unknown[], request?: Pick<Request, 'id'>) {
  const ok: EventBatch[] = [];
  const rejected: Array<{ index: number; reason: string }> = [];
  values.forEach((v, index) => {
    const p = EventBatch.safeParse(v);
    if (!p.success) return rejected.push({ index, reason: p.error.issues[0]?.message ?? 'not an event batch' });
    if (request && p.data.request !== request.id) return rejected.push({ index, reason: `belongs to request ${p.data.request}` });
    ok.push(p.data);
  });
  return { batches: ok, rejected };
}

export const isBatch = (v: unknown) => !!v && typeof v === 'object' && (v as { schema?: unknown }).schema === 'annoquest/events';

/** Who a batch is from: the server-asserted identity first, then the reader key it declares. */
export const batchReader = (b: EventBatch) => b.by?.toLowerCase() ?? b.reader;

/** One reader's state from their events alone (any number of devices and sessions). */
export function foldResponses(request: string, events: Event[], { person }: { person?: Person } = {}): Responses {
  const r = Responses.parse({ request, reader: person ?? {}, updatedAt: '' });
  const extras = new Map<string, Extra>();
  const removed = new Set<string>();
  let nameAt = '';
  for (const e of events) {
    if (e.type === 'answer') {
      const cur = r.answers[e.item];
      if (!cur || later(cur, e.answer)) r.answers[e.item] = e.answer;
    } else if (e.type === 'extra') {
      const cur = extras.get(e.extra.id);
      if (!cur || later(cur, e.extra)) extras.set(e.extra.id, e.extra);
    } else if (e.type === 'remove') removed.add(e.extra);
    else if (e.type === 'resolve') {
      const res = (r.resolutions ??= {});
      const cur = res[e.extra];
      if (!cur || e.at >= cur.at) res[e.extra] = { resolved: e.resolved, at: e.at };
    }
    else if (e.type === 'name' && e.at >= nameAt) {
      nameAt = e.at;
      r.reader = { ...r.reader, name: e.name || undefined };
    } else if (e.type === 'finish' && (!r.finishedAt || e.at < r.finishedAt)) r.finishedAt = e.at;
    else continue;
    if (e.at > r.updatedAt) r.updatedAt = e.at;
  }
  r.extras = [...extras.values()].filter((x) => !removed.has(x.id)).sort((a, b) => (a.at < b.at ? -1 : 1));
  r.removed = [...removed].sort();
  return r;
}

/** Reading analytics from one reader's events (`device` per event, for the session list). */
export function analytics(events: Array<Event & { device?: string }>, { cap = DWELL_CAP_MS } = {}): Analytics {
  const pages = new Map<string, PageStats>();
  const page = (url: string, at: string) => {
    let p = pages.get(url);
    if (!p) pages.set(url, (p = { url, views: 0, firstAt: at, lastAt: at, dwellMs: 0, activeMs: 0 }));
    return p;
  };
  const bySession = new Map<string, typeof events>();
  for (const e of events) (bySession.get(e.session) ?? bySession.set(e.session, []).get(e.session)!).push(e);
  const out: Analytics = { sessions: [], dwellMs: 0, activeMs: 0, pages: [], path: [] };
  for (const [session, es] of bySession) {
    es.sort((a, b) => a.seq - b.seq);
    let url: string | undefined;
    let visible = true;
    let last: number | undefined;
    let dwell = 0;
    for (const e of es) {
      const t = Date.parse(e.at);
      if (last !== undefined && visible && url && t > last) {
        const gap = Math.min(t - last, cap);
        const active = e.type === 'beat' ? e.active : e.type !== 'visibility' && e.type !== 'open';
        const p = page(url, e.at);
        p.dwellMs += gap;
        dwell += gap;
        if (active) {
          p.activeMs += gap;
          out.activeMs += gap;
        }
      }
      if (e.type === 'view') {
        url = e.url;
        const p = page(url, e.at);
        p.views++;
        if (e.title) p.title = e.title;
        out.path.push({ at: e.at, url, title: e.title, session });
      } else if (e.type === 'visibility') visible = e.state === 'visible';
      else if (e.type === 'beat') {
        if (e.url) url = e.url;
        if (url && e.depth !== undefined) {
          const p = page(url, e.at);
          p.depth = Math.max(p.depth ?? 0, e.depth);
        }
      }
      if (url && pages.has(url)) {
        const p = pages.get(url)!;
        if (e.at > p.lastAt) p.lastAt = e.at;
      }
      last = t;
    }
    out.dwellMs += dwell;
    out.sessions.push({ session, device: es[0]?.device ?? '', start: es[0]!.at, end: es[es.length - 1]!.at, dwellMs: dwell });
  }
  out.sessions.sort((a, b) => (a.start < b.start ? -1 : 1));
  out.path.sort((a, b) => (a.at < b.at ? -1 : 1));
  out.pages = [...pages.values()].sort((a, b) => (a.firstAt < b.firstAt ? -1 : 1));
  out.firstAt = out.sessions[0]?.start;
  out.lastAt = out.sessions.reduce<string | undefined>((m, s) => (!m || s.end > m ? s.end : m), undefined);
  return out;
}

/** Every reader's final state and analytics, from event batches (any order, resends included). */
export function foldBatches(request: string, batches: EventBatch[]): ReaderLog[] {
  const readers = new Map<string, { person?: Person; role?: 'owner'; groups: Set<string>; devices: Set<string>; events: Map<string, Event & { device: string }> }>();
  for (const b of batches) {
    if (b.request !== request) continue;
    // The owner is one reader whatever their identity says, and never merged with a reader of the same name.
    const k = b.role === 'owner' ? `role:${OWNER_KEY}` : `reader:${batchReader(b)}`;
    const r = readers.get(k) ?? readers.set(k, { groups: new Set(), devices: new Set(), events: new Map() }).get(k)!;
    if (b.role === 'owner') r.role = 'owner';
    if (b.group) r.groups.add(b.group);
    r.devices.add(b.device);
    if (b.person && (b.person.name || b.person.email || b.person.id)) r.person = { ...r.person, ...b.person };
    for (const e of b.events) if (!r.events.has(e.id)) r.events.set(e.id, { ...e, device: b.device });
  }
  return [...readers].map(([key, r]) => {
    const reader = r.role ? OWNER_KEY : key.slice('reader:'.length);
    const events = [...r.events.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq));
    const person = { ...r.person, id: r.person?.id ?? reader };
    const responses = foldResponses(request, events, { person });
    const by = r.role ? undefined : batches.find((b) => b.role !== 'owner' && batchReader(b) === reader && b.by)?.by;
    const log: ReaderLog = { reader, person: responses.reader, devices: [...r.devices], responses: by ? { ...responses, by } : responses, analytics: analytics(events) };
    return { ...log, ...(r.role ? { role: r.role } : {}), ...(r.groups.size ? { groups: [...r.groups].sort() } : {}) };
  });
}

/** The reader key under which the owner's own events (resolves from the owner page) are folded. */
export const OWNER_KEY = 'owner';

// ---- review groups: threads across readers ---------------------------------------

export interface ThreadComment {
  /** Who wrote it (the reader key), and their details. */
  reader: string;
  person?: Person;
  extra: Extra;
}

export interface Thread {
  /** The comment that starts it (a reply whose parent is gone starts its own thread). */
  root: ThreadComment;
  /** Replies to the root or to each other, oldest first. */
  replies: ThreadComment[];
  /** The latest resolve or reopen of the root by its author or the owner (the owner wins a tie); absent while never resolved.
   *  `byOwner` says it was the owner: label from it, never from `by`, which a reader can choose. */
  resolution?: Resolution & { by: string; byOwner: boolean };
}

/**
 * The group's comments as threads: every reader's comments, replies under the comment they
 * answer (nested replies flattened under their root), oldest thread first. A comment counts as
 * resolved when the latest resolve or reopen of it comes from its author or the owner; resolves
 * from anyone else are ignored. With `group`, only that group's readers (and the owner) count:
 * use it wherever logs from several groups, or from readers in none, are mixed (the owner page,
 * the export).
 */
export function groupThreads(
  logs: ReadonlyArray<Pick<ReaderLog, 'reader' | 'role' | 'person' | 'responses' | 'groups'>>,
  { group }: { group?: string } = {},
): Thread[] {
  if (group !== undefined) logs = logs.filter((l) => l.role || l.groups?.includes(group));
  const all = new Map<string, ThreadComment>();
  for (const l of logs) if (!l.role) for (const x of l.responses.extras) all.set(x.id, { reader: l.reader, person: l.person, extra: x });
  const rootOf = (c: ThreadComment): ThreadComment => {
    const seen = new Set<string>();
    let cur = c;
    while (cur.extra.parent && all.has(cur.extra.parent) && !seen.has(cur.extra.id)) {
      seen.add(cur.extra.id);
      cur = all.get(cur.extra.parent)!;
    }
    return cur;
  };
  const threads = new Map<string, Thread>();
  const byAt = (a: ThreadComment, b: ThreadComment) => (a.extra.at < b.extra.at ? -1 : 1);
  for (const c of [...all.values()].sort(byAt)) {
    const root = rootOf(c);
    const t = threads.get(root.extra.id) ?? threads.set(root.extra.id, { root, replies: [] }).get(root.extra.id)!;
    if (c !== root) t.replies.push(c);
  }
  for (const t of threads.values()) {
    for (const l of logs) {
      const owner = l.role === 'owner';
      if (!owner && l.reader !== t.root.reader) continue;
      const r = l.responses.resolutions?.[t.root.extra.id];
      if (!r) continue;
      const cur = t.resolution;
      if (!cur || r.at > cur.at || (r.at === cur.at && owner && !cur.byOwner)) t.resolution = { ...r, by: owner ? OWNER_KEY : l.reader, byOwner: owner };
    }
  }
  return [...threads.values()].sort((a, b) => byAt(a.root, b.root));
}

/** The events that take `prev` to `next` (what changed: answers, extras, removals, the name, finishing). */
export function diffResponses(prev: Responses | null | undefined, next: Responses): EventInput[] {
  const out: EventInput[] = [];
  for (const [item, a] of Object.entries(next.answers)) {
    const p = prev?.answers[item];
    if (!p || p.rev !== a.rev || p.at !== a.at) out.push({ type: 'answer', item, answer: a as Answer, at: a.at });
  }
  const before = new Map((prev?.extras ?? []).map((x) => [x.id, x]));
  for (const x of next.extras) {
    const p = before.get(x.id);
    if (!p || (p.rev ?? 0) !== (x.rev ?? 0) || p.comment !== x.comment || p.at !== x.at) out.push({ type: 'extra', extra: x, at: x.at });
  }
  const gone = new Set(prev?.removed ?? []);
  for (const id of next.removed ?? []) if (!gone.has(id)) out.push({ type: 'remove', extra: id });
  for (const [id, res] of Object.entries(next.resolutions ?? {})) {
    const p = prev?.resolutions?.[id];
    if (!p || p.at !== res.at || p.resolved !== res.resolved) out.push({ type: 'resolve', extra: id, resolved: res.resolved, at: res.at });
  }
  if ((next.reader.name ?? '') !== (prev?.reader.name ?? '') && next.reader.name !== undefined) out.push({ type: 'name', name: next.reader.name });
  if (next.finishedAt && !prev?.finishedAt) out.push({ type: 'finish', at: next.finishedAt });
  return out;
}

// ---- export -----------------------------------------------------------------

export interface Export {
  request: string;
  title?: string;
  readers: ReaderLog[];
}

/** Everything from a request's events: per reader the final state and the reading analytics. */
export function exportLog(batches: EventBatch[], { request, requestId }: { request?: Request; requestId?: string } = {}): Export {
  const id = request?.id ?? requestId ?? batches[0]?.request ?? '';
  return { request: id, title: request?.title, readers: foldBatches(id, batches) };
}

const mins = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`);
const one = (s: string) => s.replace(/\s+/g, ' ').trim();
/** One table cell: one line, its pipes escaped (page titles and addresses come from the pages themselves). */
const cell = (s: string) => one(s).replace(/\|/g, "\\|");

/** The export as Markdown: for each reader, the comments, the answers, and where they read for how long. */
export function exportMarkdown(x: Export, { request }: { request?: Request } = {}): string {
  const lines: string[] = [`# ${x.title ?? request?.title ?? x.request}`, ''];
  if (!x.readers.length) lines.push('No events yet.', '');
  for (const r of x.readers) {
    const who = r.person?.name ? `${r.person.name} (${r.reader})` : r.reader;
    const a = r.analytics;
    lines.push(`## ${who}`, '');
    lines.push(`${a.sessions.length} session${a.sessions.length === 1 ? '' : 's'}, ${mins(a.dwellMs)} on the pages (${mins(a.activeMs)} active), ${a.firstAt ?? '?'} to ${a.lastAt ?? '?'}.`, '');
    const extras = r.responses.extras;
    if (extras.length) {
      lines.push('### Comments', '', '| page | passage | # | comment | at |', '|---|---|---|---|---|');
      for (const e of extras) {
        const q = e.target.quote;
        const sel = e.target.selector;
        const passage = q ? `“${cell(q.exact).slice(0, 160)}”` : sel ? `(${sel.type}: ${cell(sel.value).slice(0, 120)})` : '';
        lines.push(`| ${cell(e.url ?? e.doc)} | ${passage} | ${q?.occurrence ?? 1} | ${cell(e.comment)} | ${e.at} |`);
      }
      lines.push('');
    }
    const answers = Object.entries(r.responses.answers);
    if (answers.length) {
      lines.push('### Answers', '');
      for (const [item, ans] of answers) {
        const it = request?.items.find((i) => i.id === item);
        const value = ans.value === undefined ? '' : ans.value === true ? '✓' : ([] as string[]).concat(ans.value).join(', ');
        lines.push(`- **${it?.title ?? item}**: ${value}${ans.comment ? ` — ${one(ans.comment)}` : ''}`);
      }
      lines.push('');
    }
    if (a.pages.length) {
      lines.push('### Pages', '', '| page | views | on screen | active | furthest scroll | first seen |', '|---|---|---|---|---|---|');
      for (const p of a.pages) lines.push(`| ${p.title ? `${cell(p.title)} — ` : ''}${cell(p.url)} | ${p.views} | ${mins(p.dwellMs)} | ${mins(p.activeMs)} | ${p.depth === undefined ? '' : `${Math.round(p.depth * 100)}%`} | ${p.firstAt} |`);
      lines.push('');
    }
  }
  // One discussion per review group (a reader outside every group has no discussion to show).
  const groups = [...new Set(x.readers.flatMap((r) => r.groups ?? []))].sort();
  const name = (c: ThreadComment) => c.person?.name ?? c.reader;
  for (const g of groups) {
    const threads = groupThreads(x.readers, { group: g });
    if (!threads.length) continue;
    lines.push(groups.length > 1 ? `## Discussion: ${g}` : '## Discussion', '');
    for (const t of threads) {
      const q = t.root.extra.target.quote;
      const status = t.resolution?.resolved ? ` (resolved by ${t.resolution.byOwner ? 'the owner' : t.resolution.by})` : '';
      lines.push(`- ${q ? `“${one(q.exact).slice(0, 120)}” — ` : ''}**${name(t.root)}**: ${one(t.root.extra.comment)}${status}`);
      for (const r of t.replies) lines.push(`  - **${name(r)}**: ${one(r.extra.comment)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
