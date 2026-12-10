/**
 * Viewer state (zustand + immer): the request, who is reading, their answers,
 * where they are in the queue, and how saving is going.
 */
import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import type { ReaderLog } from '../src/events';
import { PRIORITIES, type Answer, type Extra, type Item, type Mode, type Priority, type Reader, type Request, type Responses } from '../src/spec';
import { resolveResponseType } from '../src/presets';
import { itemHash } from '../src/request';
import type { PublishState, SinkState } from './persist';
import { catalogues, DEFAULT_LANG, pickLang, type Lang, type Messages } from './i18n';

export type View = 'intro' | 'item' | 'pause' | 'done';

export interface ViewerState {
  request: Request | null;
  error: string | null;
  reader: Partial<Reader> & { key: string };
  /** The identity the server asserted (http sink). */
  serverUser: string | null;
  responses: Responses | null;
  view: View;
  current: string | null;
  sink: SinkState;
  localSaved: boolean;
  /** The requester is looking at their own request: nothing is sent. */
  preview: boolean;
  /** The requester opened a version the server does not hold yet: it can be published as a revision. */
  publishable: boolean;
  /** Fresh passage hashes from the live document, per item. */
  seen: Record<string, string | undefined>;
  /** The page each document's frame shows now (the reader may have followed links): original address and title. */
  pages: Record<string, { url: string; title?: string } | undefined>;
  /** This browser's device id, when the server reads the reader's comments back by it: what a resume link carries. */
  device: string | null;
  setDevice(device: string | null): void;
  /** A resume link's device key, waiting for the reader's yes; and whether this browser already continues another device here. */
  resume: { offer?: string; adopted?: boolean };
  setResume(r: { offer?: string; adopted?: boolean }): void;
  /** In a review group (`?g=`): the group's name, and every member's comments as last read from the server. */
  group: { name: string; logs: ReaderLog[] } | null;
  setGroup(group: { name: string; logs: ReaderLog[] } | null): void;
  /** Mark a comment (own, or in a review group another reader's) resolved or open again. */
  resolve(extraId: string, resolved: boolean): void;
  /** Submitting, when the sender bound the request to a publish target: where it copies to and this reader's state; null otherwise. */
  publish: PublishState | null;
  setPublish(p: PublishState | null): void;
  /** The language the viewer speaks (see `i18n.ts` for how it is picked). */
  lang: Lang;
  /** What it was picked from: the link's `lang=` and the browser's languages; the page's comes later, when it loads. */
  langFrom: { param?: string | null; browser: string[]; page?: string | null; pageSeen?: boolean };
  /** Pick the language from the link and the browser (at start). */
  initLang(from: { param?: string | null; browser: readonly string[] }): void;
  /** The first annotated page loaded: its `<html lang>` now counts (below the link's, above the
   *  browser's). Only the first call counts: following a link to another page keeps the language. */
  setPageLang(page: string | null | undefined): void;
  init(p: { request: Request; reader: Partial<Reader> & { key: string }; responses: Responses }): void;
  fail(message: string): void;
  setServerUser(user: string | null): void;
  setView(v: View): void;
  go(id: string | null): void;
  answer(itemId: string, patch: Partial<Pick<Answer, 'value' | 'comment'>>): void;
  addExtra(x: Omit<Extra, 'id' | 'at' | 'rev'>): void;
  editExtra(id: string, comment: string): void;
  removeExtra(id: string): void;
  setPage(doc: string, page: { url: string; title?: string }): void;
  finish(): void;
  setSink(s: SinkState): void;
  setLocalSaved(ok: boolean): void;
  setSeen(id: string, hash: string | undefined): void;
  setName(name: string): void;
  setPreview(on: boolean): void;
  setPublishable(on: boolean): void;
}

const now = () => new Date().toISOString();

export const useViewer = create<ViewerState>()(
  immer((set) => ({
    request: null,
    error: null,
    reader: { key: 'me' },
    serverUser: null,
    responses: null,
    view: 'intro',
    current: null,
    sink: { kind: 'local' },
    localSaved: true,
    preview: false,
    publishable: false,
    seen: {},
    pages: {},
    group: null,
    device: null,
    setDevice: (device) => set((s) => void (s.device = device)),
    resume: {},
    setResume: (r) => set((s) => void (s.resume = { ...s.resume, ...r })),
    setGroup: (group) => set((s) => void (s.group = group as typeof s.group)),
    resolve: (extraId, resolved) =>
      set((s) => {
        if (!s.responses) return;
        const at = now();
        s.responses.resolutions = { ...(s.responses.resolutions ?? {}), [extraId]: { resolved, at } };
        s.responses.updatedAt = at;
      }),
    publish: null,
    setPublish: (p) => set((s) => void (s.publish = p as typeof s.publish)),
    lang: DEFAULT_LANG,
    langFrom: { browser: [] },
    initLang: (from) =>
      set((s) => {
        s.langFrom = { param: from.param, browser: [...from.browser] };
        s.lang = pickLang(from);
      }),
    setPageLang: (page) =>
      set((s) => {
        if (s.langFrom.pageSeen) return;
        s.langFrom.page = page ?? null;
        s.langFrom.pageSeen = true;
        s.lang = pickLang(s.langFrom);
      }),
    init: ({ request, reader, responses }) =>
      set((s) => {
        s.request = request;
        s.reader = reader;
        s.responses = responses;
        s.view = Object.keys(responses.answers).length ? 'item' : 'intro';
        s.current = null;
      }),
    fail: (message) => set((s) => void (s.error = message)),
    setServerUser: (user) => set((s) => void (s.serverUser = user)),
    setView: (v) => set((s) => void (s.view = v)),
    go: (id) =>
      set((s) => {
        s.current = id;
        s.view = id ? 'item' : s.view;
      }),
    answer: (itemId, patch) =>
      set((s) => {
        if (!s.responses) return;
        const prev = s.responses.answers[itemId];
        const item = s.request?.items.find((i) => i.id === itemId);
        const next: Answer = {
          ...(prev ?? { rev: 0 }),
          ...patch,
          at: now(),
          rev: (prev?.rev ?? 0) + 1,
          passageHash: s.seen[itemId] ?? prev?.passageHash,
          // What the item asked when this answer was given, so a later revision shows as "updated".
          itemHash: item ? itemHash(item) : prev?.itemHash,
        };
        if (next.value === undefined) delete next.value;
        if (!next.comment) delete next.comment;
        s.responses.answers[itemId] = next;
        s.responses.updatedAt = next.at;
      }),
    addExtra: (x) =>
      set((s) => {
        if (!s.responses) return;
        const at = now();
        s.responses.extras.push({ ...x, id: `x-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, at, rev: 0 });
        s.responses.updatedAt = at;
      }),
    editExtra: (id, comment) =>
      set((s) => {
        const x = s.responses?.extras.find((e) => e.id === id);
        if (!x || x.comment === comment) return;
        x.comment = comment;
        x.at = now();
        x.rev = (x.rev ?? 0) + 1;
        s.responses!.updatedAt = x.at;
      }),
    setPage: (doc, page) =>
      set((s) => {
        // Unchanged: no new state (a busy page reports itself again every second).
        const was = s.pages[doc];
        if (was && was.url === page.url && was.title === page.title) return;
        s.pages[doc] = page;
      }),
    removeExtra: (id) =>
      set((s) => {
        if (!s.responses) return;
        s.responses.extras = s.responses.extras.filter((x) => x.id !== id);
        s.responses.removed = [...(s.responses.removed ?? []), id];
        s.responses.updatedAt = now();
      }),
    finish: () =>
      set((s) => {
        if (!s.responses) return;
        s.responses.finishedAt = now();
        s.responses.updatedAt = s.responses.finishedAt;
        s.view = 'done';
      }),
    setSink: (sink) => set((s) => void (s.sink = sink)),
    setLocalSaved: (ok) => set((s) => void (s.localSaved = ok)),
    setPreview: (on) => set((s) => void (s.preview = on)),
    setPublishable: (on) => set((s) => void (s.publishable = on)),
    setSeen: (id, hash) => set((s) => void (s.seen[id] = hash)),
    setName: (name) =>
      set((s) => {
        s.reader.name = name || undefined;
        if (s.responses) s.responses.reader = { ...s.responses.reader, name: name || undefined };
      }),
  })),
);

// ---- derived (pure, so they are cheap to test) -----------------------------

export const isQuick = (item: Item, request: Request) => {
  const rt = resolveResponseType(item, request);
  return rt.kind === 'ack' || (typeof item.response === 'string' && item.response === 'noted');
};

/** The reader's items, in guide order: priority tier, quick ones first, then document order. */
export function queue(request: Request, readerId?: string): Item[] {
  const mine = request.items.filter((i) => !i.readers || (readerId !== undefined && i.readers.includes(readerId)));
  const pos = new Map(request.items.map((i, n) => [i.id, n]));
  return [...mine].sort(
    (a, b) =>
      PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) ||
      Number(!isQuick(a, request)) - Number(!isQuick(b, request)) ||
      pos.get(a.id)! - pos.get(b.id)!,
  );
}

export const answered = (r: Responses | null, id: string) => {
  const a = r?.answers[id];
  return !!a && (a.value !== undefined || !!a.comment);
};

export function tiers(items: Item[], r: Responses | null) {
  return PRIORITIES.map((p) => {
    const its = items.filter((i) => i.priority === p);
    return { priority: p as Priority, items: its, done: its.filter((i) => answered(r, i.id)).length, minutes: its.reduce((m, i) => m + (i.minutes ?? 0), 0) };
  }).filter((t) => t.items.length);
}

export const modeOf = (request: Request, reader: Partial<Reader>): Mode => reader.mode ?? request.mode;

/** The current language's messages, outside React (errors thrown while loading, for instance). */
export const messages = (): Messages => catalogues[useViewer.getState().lang];

/** The current language's messages, in a component (re-renders when the language changes). */
export const useT = (): Messages => catalogues[useViewer((s) => s.lang)];
