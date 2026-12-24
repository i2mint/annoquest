/**
 * Keeping answers: on the device first (every change), then at the sink.
 *
 * Client storage is a zodal `DataProvider` (seam 3; localStorage by default).
 * The sink (seam 4) is `local` (nothing leaves the device until the reader
 * sends a reply link) or `http`: every change and page view is an event
 * (src/events.ts), stamped and put in an outbox kept in this browser, then
 * posted in small batches (debounced, sent with `keepalive` on `pagehide` /
 * hidden, retried with backoff, paused on 401 until the reader signs in
 * again). An event leaves the outbox only once the server has stored it, and a
 * resend is harmless (events have ids), so nothing is lost by closing the tab.
 * One the server finds too large on its own is set aside, so that those after
 * it go out; it stays in the outbox, is said, and is tried again at the next visit.
 */
import type { DataProvider } from '@zodal/store';
import { createLocalStorageProvider } from '@zodal/store-localstorage';
import { mergeResponses } from '../src/collect';
import { foldBatches, parseBatches, type ReaderLog } from '../src/events';
import { newId } from '../src/request';
import type { Answer, Event, EventBatch, EventInput, Person, Request, Responses } from '../src/spec';
import { messages } from './state';

export { mergeResponses };

export type Stored = Responses & { id: string };

export const defaultStore = (): DataProvider<Stored> => createLocalStorageProvider<Stored>({ storageKey: 'annoquest:responses' });

export async function loadLocal(store: DataProvider<Stored>, id: string): Promise<Stored | undefined> {
  try {
    return await store.getOne(id);
  } catch {
    return undefined;
  }
}

/** Write locally, merged with what is stored (another tab may have written since). */
export async function saveLocal(store: DataProvider<Stored>, value: Stored): Promise<boolean> {
  try {
    value = mergeResponses(value, await loadLocal(store, value.id));
    if (store.upsert) await store.upsert(value);
    else await store.update(value.id, value).catch(() => store.create(value));
    return true;
  } catch {
    return false;
  }
}

export type SinkState =
  | { kind: 'local' }
  | { kind: 'pending' }
  | { kind: 'waiting' }
  | { kind: 'saving' }
  | { kind: 'sent'; at: string }
  | { kind: 'offline'; retryIn: number }
  | { kind: 'auth' }
  | { kind: 'error'; message: string };

/** Where a request's submissions are copied, and how this reader's latest copy is going (the server's `submit.Publishing.status`). */
export interface PublishState {
  /** The place, as the owner configured it (for a GitHub Discussion, `owner/repo`). */
  where?: string;
  kind?: string;
  state: 'none' | 'waiting-approval' | 'paused' | 'queued' | 'publishing' | 'retrying' | 'done' | 'failed';
  /** Why it failed or is retried: a reason code (`setup`, `refused`, `server`, `unavailable`), never the server's text. */
  why?: string;
  /** Items not copied, with a reason code (the copy is otherwise done). */
  problems?: Record<string, string>;
  submitted?: { n: number; at: string; name: string; answers: Record<string, Pick<Answer, 'value' | 'comment'>> };
  /** The request names this (signed-in) reader: the name they type is not the one used. */
  nameFixed?: boolean;
}

export type SubmitResult = { ok: true; state: PublishState } | { ok: false; status: number; message: string };

export interface HttpSink {
  /** Who the server says the reader is (null when it does not say). */
  whoami(): Promise<string | null>;
  /** Register the request (PUT). 409: a version the server does not hold (a new one, if you are its sender). */
  register(request: Request): Promise<{ status: number }>;
  /** The latest revision the server holds. */
  latest(): Promise<Request | undefined>;
  /** This reader's state as the server holds it: their events (this device's, without a gateway) folded. */
  mine(): Promise<Responses | undefined>;
  /** The review group's comments, every member's (and the owner's resolves), folded per reader; undefined without a group or when unreachable. */
  group(): Promise<ReaderLog[] | undefined>;
  /** Who is sending: set once the reader is known, before the first push. */
  identify(who: { reader: string; person?: Person }): void;
  /** Queue events; they are sent shortly. `quiet` ones (page views, beats) do not change the save state. */
  push(events: EventInput[], opts?: { quiet?: boolean }): void;
  flush(opts?: { keepalive?: boolean }): Promise<void>;
  /** Submitting (a publish target the owner bound, ADR 0001): this reader's state; undefined when the request is not bound. */
  /** The reader's Submit state; `null` when the request is not bound (404), `undefined` when the server could not be asked. */
  publishState(): Promise<PublishState | null | undefined>;
  /** Send every waiting event, then submit these answers (what the reader sees) under `name`. */
  submit(answers: Record<string, Answer>, name: string | undefined): Promise<SubmitResult>;
  dispose(): void;
}

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };
/** Events per post, and their size in bytes: the server refuses a post above 256 KB (`MAX_EVENTS_BYTES`). */
const BATCH = 100;
const BATCH_BYTES = 200_000;
/** Browsers refuse a `keepalive` post above 64 KB, which is all that is sent when the page closes; the events leave room for the rest of the body. */
const KEEPALIVE_BYTES = 60_000;
const KEEPALIVE_BATCH_BYTES = 55_000;
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
/** The comment an event gives or deletes. */
const commentOf = (e: Event) => (e.type === 'extra' ? e.extra.id : e.type === 'remove' ? e.extra : undefined);
const QUIET = new Set(['open', 'view', 'visibility', 'beat']);

/** The sink a request asks for (seam 4): null for `local`. Add a sink kind here, nowhere else. */
export function makeSink(request: Request, onState: (s: SinkState) => void, opts: SinkOptions): HttpSink | null {
  switch (request.sink.kind) {
    case 'http':
      return createHttpSink(request.sink.url, request.id, onState, opts);
    default:
      return null;
  }
}

export interface SinkOptions {
  device: string;
  delay?: number;
  maxBackoff?: number;
  /** Where unsent events are kept between page loads (default: localStorage). */
  outboxStorage?: () => Storage;
  /** The review group the link belongs to (`?g=`, `?gt=`): batches carry it, and `group()` reads the group's comments. */
  group?: { name: string; token: string };
}

export function createHttpSink(
  base: string,
  requestId: string,
  onState: (s: SinkState) => void,
  { device, delay = 1500, maxBackoff = 60000, outboxStorage = () => localStorage, group }: SinkOptions,
): HttpSink {
  const api = base.replace(/\/$/, '');
  const at = (p: string) => `${api}${p}`;
  const session = newId(9);
  let seq = 0;
  let who: { reader: string; person?: Person } = { reader: device };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 0;
  let inFlight: Promise<void> | null = null;
  let authBlocked = false;
  /** The id of the last event queued in this page: a submission names it, so the server can wait until it is stored. */
  let lastId: string | null = null;

  // The outbox: every event not yet stored by the server, kept across reloads.
  const boxKey = `annoquest:outbox:${requestId}:${device}`;
  type Boxed = { reader: string; person?: Person; event: Event };
  let outbox: Boxed[] = (() => {
    try {
      return JSON.parse(outboxStorage().getItem(boxKey) ?? '[]') as Boxed[];
    } catch {
      return [];
    }
  })();
  const keep = () => {
    try {
      if (outbox.length) outboxStorage().setItem(boxKey, JSON.stringify(outbox));
      else outboxStorage().removeItem(boxKey);
    } catch {
      /* storage refused: the outbox lasts for this page load */
    }
  };
  /** Halved when a post of several events is refused as too large: a proxy may take less than the server. */
  let batchBytes = BATCH_BYTES;
  /** Ids of events the server finds too large, in this page load. */
  const tooLarge = new Set<string>();
  const waiting = () => outbox.filter((b) => !tooLarge.has(b.event.id));
  const loud = () => waiting().some((b) => b.reader === who.reader && !QUIET.has(b.event.type));
  /** The reader on screen has a comment that is too long (another reader of this device cannot shorten it). */
  const ownTooLarge = () => outbox.some((b) => b.reader === who.reader && tooLarge.has(b.event.id));
  const sayTooLarge = () => {
    if (!ownTooLarge()) return false;
    onState({ kind: 'error', message: messages().tooLong });
    return true;
  };

  /** Drop the waiting comments that this reader has since edited or deleted elsewhere (in another tab, say). */
  const dropOutdated = ({ extras, removed = [] }: Responses) => {
    const revs = new Map(extras.map((x) => [x.id, x.rev ?? 0]));
    const outdated = ({ reader, event }: Boxed) =>
      reader === who.reader && event.type === 'extra' && (removed.includes(event.extra.id) || (event.extra.rev ?? 0) < (revs.get(event.extra.id) ?? 0));
    if (!outbox.some(outdated)) return;
    outbox = outbox.filter((b) => !outdated(b));
    keep();
  };

  const retry = (state: SinkState) => {
    backoff = Math.min(maxBackoff, backoff ? backoff * 2 : 5000);
    if (loud()) onState(state.kind === 'offline' ? { kind: 'offline', retryIn: backoff } : state);
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), backoff);
  };

  /** The next post: the oldest events of one reader (a link opened under two names keeps them apart). */
  const nextBatch = (keepalive: boolean): { batch: EventBatch; ids: Set<string> } | null => {
    const most = keepalive ? Math.min(KEEPALIVE_BATCH_BYTES, batchBytes) : batchBytes;
    let boxes = waiting();
    // The only post there may be: what cannot go with it does not hold back the rest.
    if (keepalive && boxes.some((b) => byteLength(b.event) <= most)) boxes = boxes.filter((b) => byteLength(b.event) <= most);
    const [first] = boxes;
    if (!first) return null;
    const take: Boxed[] = [];
    let bytes = 0;
    for (const b of boxes) {
      if (b.reader !== first.reader) continue;
      bytes += byteLength(b.event);
      if (take.length && (take.length === BATCH || bytes > most)) break;
      take.push(b);
    }
    return {
      batch: {
        schema: 'annoquest/events',
        request: requestId,
        reader: first.reader,
        device,
        person: first.person,
        events: take.map((b) => b.event),
        ...(group ? { group: group.name, groupToken: group.token } : {}),
      },
      ids: new Set(take.map((b) => b.event.id)),
    };
  };
  const stored = (ids: Set<string>) => {
    outbox = outbox.filter((b) => !ids.has(b.event.id));
    keep();
  };
  const post = (batch: EventBatch, keepalive: boolean) => {
    const body = JSON.stringify(batch);
    return fetch(at(`/requests/${encodeURIComponent(requestId)}/events`), {
      method: 'POST',
      headers: JSON_HEADERS,
      body,
      credentials: 'same-origin',
      // Above what browsers take with keepalive, a normal request is the better bet.
      keepalive: keepalive && new TextEncoder().encode(body).length <= KEEPALIVE_BYTES,
    });
  };

  const send = async (keepalive = false) => {
    const next = nextBatch(keepalive);
    if (!next) return void sayTooLarge();
    const wasLoud = next.batch.reader === who.reader && next.batch.events.some((e) => !QUIET.has(e.type));
    if (wasLoud) onState({ kind: 'saving' });
    try {
      const res = await post(next.batch, keepalive);
      const json = res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => null) : null;
      if (res.status === 401 || (res.ok && !json?.saved)) {
        // 401, or a gateway's login page answering 200: the session is gone.
        authBlocked = true;
        onState({ kind: 'auth' });
        return;
      }
      if (res.status === 404) return retry({ kind: 'waiting' }); // not registered yet: keep trying, slowly
      if (res.status === 413) {
        if (next.ids.size === 1) tooLarge.add(next.batch.events[0]!.id);
        else batchBytes = Math.min(batchBytes, byteLength(next.batch.events)) / 2;
        return send(keepalive);
      }
      if (res.status >= 400 && res.status < 500) {
        onState({ kind: 'error', message: messages().serverRefused(String(json?.detail ?? res.status)) });
        return;
      }
      if (!res.ok) throw new Error(`The server answered ${res.status}.`);
      stored(next.ids);
      backoff = 0;
      authBlocked = false;
      if (waiting().length) {
        if (loud()) onState({ kind: 'pending' });
        return send(keepalive);
      }
      if (sayTooLarge()) return;
      if (wasLoud) onState({ kind: 'sent', at: new Date().toISOString() });
    } catch (e) {
      retry({ kind: 'offline', retryIn: 0 });
      if (!(e instanceof TypeError)) console.warn('[annoquest] submit failed:', e);
    }
  };

  const flush = ({ keepalive = false } = {}): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    const next = (inFlight ?? Promise.resolve()).then(() => send(keepalive));
    inFlight = next.finally(() => {
      if (inFlight === next) inFlight = null;
    });
    return next;
  };

  /** Last chance (page hidden or closing): post what is waiting now, with keepalive. Kept until stored. */
  const lastChance = () => {
    clearTimeout(timer);
    timer = undefined;
    const next = nextBatch(true);
    if (!next || authBlocked) return;
    void post(next.batch, true)
      .then(async (res) => {
        const json = res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => null) : null;
        if (!res.ok || !json?.saved) throw new Error(String(res.status));
        stored(next.ids);
        if (waiting().length) void flush(); // the page is still there: the rest too
        else if (!sayTooLarge() && next.batch.events.some((e) => !QUIET.has(e.type))) onState({ kind: 'sent', at: new Date().toISOString() });
      })
      .catch(() => {
        // Not stored after all: still in the outbox; the normal path retries (and sorts out why).
        clearTimeout(timer);
        timer = setTimeout(() => void flush(), 5000);
      });
  };

  const onHide = () => {
    if (document.visibilityState === 'hidden') lastChance();
  };
  const onPageHide = () => lastChance();
  const onOnline = () => void flush();
  addEventListener('pagehide', onPageHide);
  document.addEventListener('visibilitychange', onHide);
  addEventListener('online', onOnline);

  const getJson = async (path: string) => {
    try {
      const res = await fetch(at(path), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      return res.ok ? await res.json() : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    async whoami() {
      try {
        const res = await fetch(at('/whoami'), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
        if (res.status === 401) {
          onState({ kind: 'auth' });
          return null;
        }
        return res.ok ? ((await res.json()).user ?? null) : null;
      } catch {
        return null;
      }
    },
    async register(request) {
      const res = await fetch(at(`/requests/${encodeURIComponent(request.id)}`), {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify(request),
        credentials: 'same-origin',
      }).catch(() => null);
      if (res && res.status === 401) onState({ kind: 'auth' });
      return { status: res?.status ?? 0 };
    },
    async latest() {
      return (await getJson(`/requests/${encodeURIComponent(requestId)}`)) as Request | undefined;
    },
    async mine() {
      const rid = encodeURIComponent(requestId);
      // Whole-document saves (before the event log) exist only behind a sign-in: ask for them only there.
      const [logged, legacy] = await Promise.all([
        getJson(`/requests/${rid}/events/mine?device=${encodeURIComponent(device)}`),
        who.person?.email ? getJson(`/requests/${rid}/responses/mine`) : undefined,
      ]);
      const { batches } = parseBatches((logged?.batches as unknown[]) ?? []);
      // Every batch here is this reader's (this device's, or this signed-in user's): fold them as one.
      const one = batches.map((b) => ({ ...b, reader: who.reader, by: undefined }));
      const folded = one.length ? foldBatches(requestId, one)[0]?.responses : undefined;
      if (folded) dropOutdated(folded);
      // Answers saved as whole documents (before the event log) still count.
      const old = legacy && typeof legacy === 'object' && 'answers' in legacy ? (legacy as Responses) : undefined;
      if (folded && old) return mergeResponses(folded, old);
      return folded ?? old;
    },
    async group() {
      if (!group) return undefined;
      const got = await getJson(`/requests/${encodeURIComponent(requestId)}/groups/${encodeURIComponent(group.name)}?t=${encodeURIComponent(group.token)}`);
      if (!got) return undefined;
      return foldBatches(requestId, parseBatches((got.batches as unknown[]) ?? []).batches);
    },
    identify(w) {
      who = w;
    },
    push(events, { quiet } = {}) {
      if (!events.length) return;
      const now = new Date().toISOString();
      for (const e of events) {
        const event = { ...e, id: newId(9), session, seq: seq++, at: e.at ?? now } as Event;
        // An answer event holds the whole answer, and typing makes one per key: only the last one is worth sending.
        if (event.type === 'answer') outbox = outbox.filter((b) => !(b.event.type === 'answer' && b.event.item === event.item && b.reader === who.reader));
        // A comment event too: an edit holds the whole comment, and a deletion is final.
        const comment = commentOf(event);
        if (comment) outbox = outbox.filter((b) => !(commentOf(b.event) === comment && b.reader === who.reader));
        outbox.push({ reader: who.reader, person: who.person, event });
        lastId = event.id;
      }
      keep();
      if (authBlocked) return;
      const isQuiet = quiet ?? events.every((e) => QUIET.has(e.type));
      if (!isQuiet) onState({ kind: 'pending' });
      // A change goes soon; page views and beats ride along, or go within a few seconds of each other.
      const wait = isQuiet ? Math.max(delay, 5000) : delay;
      if (timer === undefined || !isQuiet) {
        clearTimeout(timer);
        timer = setTimeout(() => void flush(), wait);
      }
    },
    flush,
    async publishState() {
      try {
        const res = await fetch(at(`/requests/${encodeURIComponent(requestId)}/publish/mine?device=${encodeURIComponent(device)}`), {
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        });
        if (res.status === 404) return null;
        return res.ok ? ((await res.json()) as PublishState) : undefined;
      } catch {
        return undefined;
      }
    },
    async submit(answers, name) {
      await flush();
      if (waiting().length) return { ok: false, status: 0, message: messages().submitStillSending };
      if (ownTooLarge()) return { ok: false, status: 0, message: messages().tooLong };
      try {
        const res = await fetch(at(`/requests/${encodeURIComponent(requestId)}/publish`), {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ device, name, answers, lastEvent: lastId }),
          credentials: 'same-origin',
        });
        const json = res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => null) : null;
        if (res.ok && json?.state) return { ok: true, state: json as PublishState };
        if (res.status === 401) onState({ kind: 'auth' });
        return { ok: false, status: res.status, message: messages().submitRefused(String(json?.detail ?? res.status)) };
      } catch {
        return { ok: false, status: 0, message: messages().submitOffline };
      }
    },
    dispose() {
      clearTimeout(timer);
      removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onHide);
      removeEventListener('online', onOnline);
    },
  };
}
