/**
 * The remote surface's wire protocol: how the viewer and the in-page agent (`agent.ts`)
 * talk over `postMessage` when the viewer cannot reach into the page's DOM (a page on
 * another origin, or served in a sandbox without `allow-same-origin`).
 *
 * The handshake (protocol version 1):
 *
 *   agent  → parent  `hello {protocol, capabilities}`     on start, and in answer to `probe`
 *                                                          (sent to any origin: it carries nothing)
 *   viewer → frame   `connect {protocol}`                 the viewer's origin is then the only one
 *                                                          the agent listens to and posts to
 *   agent  → viewer  `ready {page}`                       connected; then events as they happen
 *
 * Then the viewer drives (`paint`, `reveal`) and the agent reports (`placement`, `selection`,
 * `pick`, `page`, `activity`). Every message is a plain object `{annoquest: PROTOCOL, type, ...}`.
 *
 * Trust: each side accepts messages only from the one window it expects (`event.source`), and
 * treats every field as untrusted input (`readMessage` checks shapes and sizes). The viewer
 * sends the page only what it shows (passage targets and ids): never a comment's text, a name,
 * the device key or a token. Everything durable stays in the viewer: the page holds nothing a
 * reader could lose. See docs/design.md, "v0.5: the remote surface".
 */
import type { Target } from '../src/spec';

/** The protocol version. A peer speaking another one is ignored (the viewer falls back). */
export const PROTOCOL = 1;
/** How long the viewer waits for a page's agent to say hello before falling back. */
export const AGENT_WAIT_MS = 2500;

/** Where a passage was found, as the guide needs it (no live Range crosses the wire). */
export interface Placement {
  how: 'exact' | 'fuzzy' | 'spaceless' | 'section' | 'missing' | 'none';
  passage?: string;
  passageHash?: string;
  sectionLabel?: string;
}

/** What to paint: the items of this document, which is current and which are done, and the comments shown on it. */
export interface PaintState {
  items: Array<{ id: string; target?: Target }>;
  current?: string;
  done: string[];
  extras: Array<{ id: string; target: Target }>;
}

export interface PageInfo {
  url: string;
  title?: string;
  lang?: string;
}

export type ToAgent =
  | { type: 'probe' }
  | { type: 'connect'; protocol: number }
  | { type: 'paint'; state: PaintState }
  | { type: 'reveal'; item: string };

export type FromAgent =
  | { type: 'hello'; protocol: number; capabilities: string[] }
  | { type: 'ready'; page: PageInfo; capabilities: string[] }
  | { type: 'placement'; anchors: Record<string, Placement>; unplaced: string[] }
  | { type: 'selection'; selection: { target: Target; text: string } | null }
  | { type: 'pick'; item?: string; extra?: string }
  | { type: 'page'; page: PageInfo }
  | { type: 'activity'; depth?: number };

export type Message<T> = T & { annoquest: typeof PROTOCOL };

export const wrap = <T extends { type: string }>(m: T): Message<T> => ({ annoquest: PROTOCOL, ...m });

// ---- validation: both sides read the other's messages as untrusted input ----

const MAX_TEXT = 20_000;
const MAX_ID = 200;
const MAX_LIST = 2_000;
/** A passage as shown in the panel (the agent cuts longer ones). */
const MAX_PASSAGE = 4_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = MAX_TEXT): v is string => typeof v === 'string' && v.length <= max;
const optStr = (v: unknown, max = MAX_TEXT) => v === undefined || str(v, max);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_LIST && v.every((x) => str(x, MAX_ID));
const HOWS = new Set(['exact', 'fuzzy', 'spaceless', 'section', 'missing', 'none']);

/** A target's shape (quote, section, selector), with sizes capped; unknown fields are dropped. */
export function readTarget(v: unknown): Target | null {
  if (!isObj(v)) return null;
  const t: Target = {};
  if (v.section !== undefined) {
    if (!str(v.section, MAX_ID)) return null;
    t.section = v.section;
  }
  if (v.quote !== undefined) {
    const q = v.quote;
    if (!isObj(q) || !str(q.exact) || !q.exact || !optStr(q.prefix, 1000) || !optStr(q.suffix, 1000)) return null;
    if (q.occurrence !== undefined && !(Number.isInteger(q.occurrence) && (q.occurrence as number) >= 1)) return null;
    t.quote = { exact: q.exact, ...(q.prefix !== undefined ? { prefix: q.prefix as string } : {}), ...(q.suffix !== undefined ? { suffix: q.suffix as string } : {}), ...(q.occurrence !== undefined ? { occurrence: q.occurrence as number } : {}) } as Target['quote'];
  }
  if (v.selector !== undefined) {
    const s = v.selector;
    if (!isObj(s) || (s.type !== 'FragmentSelector' && s.type !== 'SvgSelector') || !str(s.value, 4000) || !s.value || !optStr(s.conformsTo, 200)) return null;
    t.selector = { type: s.type, value: s.value, ...(s.conformsTo !== undefined ? { conformsTo: s.conformsTo as string } : {}) };
  }
  return t.quote || t.section || t.selector ? t : null;
}

function readPage(v: unknown): PageInfo | null {
  if (!isObj(v) || !str(v.url, 4000) || !optStr(v.title, 500) || !optStr(v.lang, 40)) return null;
  return { url: v.url, ...(v.title ? { title: v.title } : {}), ...(v.lang ? { lang: v.lang } : {}) };
}

function readPlacement(v: unknown): Placement | null {
  if (!isObj(v) || typeof v.how !== 'string' || !HOWS.has(v.how) || !optStr(v.passage, MAX_PASSAGE) || !optStr(v.passageHash, 200) || !optStr(v.sectionLabel, 500)) return null;
  return { how: v.how as Placement['how'], ...(v.passage !== undefined ? { passage: v.passage } : {}), ...(v.passageHash !== undefined ? { passageHash: v.passageHash } : {}), ...(v.sectionLabel !== undefined ? { sectionLabel: v.sectionLabel } : {}) };
}

/** A message from the agent, checked; null for anything else (another script's message, a wrong shape). */
export function readFromAgent(data: unknown): FromAgent | null {
  if (!isObj(data) || data.annoquest !== PROTOCOL || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'hello':
      return typeof data.protocol === 'number' && ids(data.capabilities) ? { type: 'hello', protocol: data.protocol, capabilities: data.capabilities } : null;
    case 'ready': {
      const page = readPage(data.page);
      return page && ids(data.capabilities) ? { type: 'ready', page, capabilities: data.capabilities } : null;
    }
    case 'page': {
      const page = readPage(data.page);
      return page ? { type: 'page', page } : null;
    }
    case 'placement': {
      // A bad entry is dropped, not the whole report; at most MAX_LIST entries are read.
      if (!isObj(data.anchors) || !Array.isArray(data.unplaced)) return null;
      const anchors: Record<string, Placement> = {};
      for (const [id, p] of Object.entries(data.anchors).slice(0, MAX_LIST)) {
        const got = id.length <= MAX_ID ? readPlacement(p) : null;
        if (got) anchors[id] = got;
      }
      return { type: 'placement', anchors, unplaced: data.unplaced.slice(0, MAX_LIST).filter((x): x is string => str(x, MAX_ID)) };
    }
    case 'selection': {
      if (data.selection === null) return { type: 'selection', selection: null };
      const s = data.selection;
      if (!isObj(s) || !str(s.text)) return null;
      const target = readTarget(s.target);
      return target ? { type: 'selection', selection: { target, text: s.text } } : null;
    }
    case 'pick':
      return optStr(data.item, MAX_ID) && optStr(data.extra, MAX_ID) ? { type: 'pick', ...(data.item ? { item: data.item as string } : {}), ...(data.extra ? { extra: data.extra as string } : {}) } : null;
    case 'activity':
      return data.depth === undefined || (typeof data.depth === 'number' && data.depth >= 0 && data.depth <= 1) ? { type: 'activity', ...(data.depth !== undefined ? { depth: data.depth as number } : {}) } : null;
    default:
      return null;
  }
}

/** A message from the viewer, checked; null for anything else. */
export function readToAgent(data: unknown): ToAgent | null {
  if (!isObj(data) || data.annoquest !== PROTOCOL || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'probe':
      return { type: 'probe' };
    case 'connect':
      return typeof data.protocol === 'number' ? { type: 'connect', protocol: data.protocol } : null;
    case 'reveal':
      return str(data.item, MAX_ID) ? { type: 'reveal', item: data.item } : null;
    case 'paint': {
      const s = data.state;
      if (!isObj(s) || !Array.isArray(s.items) || !Array.isArray(s.extras) || !ids(s.done) || !optStr(s.current, MAX_ID)) return null;
      if (s.items.length > MAX_LIST || s.extras.length > MAX_LIST) return null;
      const items: PaintState['items'] = [];
      for (const i of s.items) {
        if (!isObj(i) || !str(i.id, MAX_ID)) return null;
        const target = i.target === undefined ? undefined : readTarget(i.target);
        if (target === null) return null;
        items.push({ id: i.id, ...(target ? { target } : {}) });
      }
      const extras: PaintState['extras'] = [];
      for (const x of s.extras) {
        const target = isObj(x) && str(x.id, MAX_ID) ? readTarget(x.target) : null;
        if (!target) return null;
        extras.push({ id: (x as { id: string }).id, target });
      }
      return { type: 'paint', state: { items, extras, done: s.done, ...(s.current ? { current: s.current as string } : {}) } };
    }
    default:
      return null;
  }
}
