/**
 * The document side's operations, wherever the document is (the surface seam):
 *
 * - **local**: a document the viewer can reach (a same-origin frame, a shadow root). A `DocFrame`
 *   does the work; `localSurface` wires it to the reader's clicks and selections, and re-finds
 *   passages when a live page re-renders.
 * - **remote**: a page the viewer cannot reach (another origin, a sandbox without
 *   `allow-same-origin`) that carries the agent (`agent.ts`). Each operation is a message; the
 *   agent runs `localSurface` inside the page and reports back (see `protocol.ts`).
 *
 * The guide (App.tsx) sees only `DocSurface`: it paints, reveals, reads placements, and is told
 * of selections, picks, page changes and activity through `SurfaceEvents`.
 */
import type { Target } from '../src/spec';
import { placementOf, type DocFrame, type Placeable } from './docframe';
import { AGENT_WAIT_MS, PROTOCOL, readFromAgent, readTarget, wrap, type PageInfo, type PaintState, type Placement, type ToAgent } from './protocol';

export interface DocSurface {
  readonly kind: 'local' | 'remote';
  /** Where an item's passage is; null while unknown (a remote page answers after a paint). */
  anchor(item: Placeable): Placement | null;
  /** Paint this document's items and comments; placements follow (`onChange`). */
  paint(state: PaintState): void;
  /** Bring an item's passage into view. */
  reveal(item: Placeable): void;
  /** The comments of the last paint whose passage could not be found on the page as it is now. */
  unplaced(): string[];
  dispose(): void;
}

export interface SurfaceEvents {
  /** The reader selected a passage (or cleared the selection). */
  onSelection(s: { target: Target; text: string } | null): void;
  /** The reader clicked an item's passage or a comment's highlight. */
  onPick(hit: { item?: string; extra?: string }): void;
  /** The page shown changed (first load, a followed link, an in-app route, a new title). */
  onPage(page: PageInfo): void;
  /** Placements changed (known at last, or the page re-rendered): read `anchor` and `unplaced` again. */
  onChange(): void;
  /** The reader did something in the page (scroll depth so far, when known). */
  onActivity?(depth?: number): void;
}

/** How long a live page must be quiet after a change before its passages are found again. */
const SETTLE_MS = 250;
/** A page that never goes quiet (a clock, an animation) is read again at least this often while it changes. */
const SETTLE_MAX_MS = 1000;

/** The hit-test of a click: an item's passage first, else a comment's highlight. */
function hitAt(frame: DocFrame, state: PaintState | null, ev: MouseEvent): { item?: string; extra?: string } | null {
  if (!state) return null;
  const node = (ev.composedPath()[0] as Node) ?? null;
  const item = frame.itemAt(state.items, ev.clientX, ev.clientY, node);
  if (item) return { item };
  const extra = frame.targetAt(state.extras, ev.clientX, ev.clientY, node);
  return extra ? { extra } : null;
}

/**
 * A page's own anchoring, for content whose text is not in the DOM (a canvas, a PDF viewer, a
 * media player): the page sets `window.annotationHooks` and signals with DOM events
 * (`annoquest:selectionchange`, `annoquest:pick`). Used wherever the page runs: driven directly
 * (a same-origin live frame) or through its agent.
 */
export interface AnnotationHooks {
  /** The reader's selection, in the page's own terms (a W3C selector in `target.selector`). */
  describe?(): { target: Target; text: string } | null;
  /** Draw highlights for the state; say which comments it placed (the others are "couldn't place"). */
  paint?(state: PaintState): { placed?: string[]; anchors?: Record<string, Placement> } | void;
  /** Bring a passage into view; true (or nothing) when it did. */
  reveal?(target: Target, id: string): boolean | void;
}

export interface LocalOptions {
  /** A live page: its content changes after load; passages are found again once it settles. */
  live?: boolean;
  /** The page as a page (address, title, language), read again after it re-renders. */
  page?: () => PageInfo | null;
  /** The page's own hooks, read at each use (a page may register them after load). */
  hooks?: () => AnnotationHooks | undefined;
}

/** Whether a target is in the page's own terms only (no quote or section for the DOM to find). */
const domless = (t: Target | undefined) => !!t?.selector && !t.quote && !t.section;

/** A document the code can reach, driven directly. */
export function localSurface(frame: DocFrame, events: SurfaceEvents, { live = false, page, hooks }: LocalOptions = {}): DocSurface {
  let state: PaintState | null = null;
  let unplaced: string[] = [];
  let hooked: { placed: Set<string>; anchors: Record<string, Placement> } = { placed: new Set(), anchors: {} };
  let seen = '';
  let lastPage = '';
  const report = () => {
    const p = page?.();
    if (!p) return;
    // Only a change is reported: a busy page is read again every second.
    const key = JSON.stringify(p);
    if (key === lastPage) return;
    lastPage = key;
    events.onPage(p);
  };
  const anchorOf = (item: Placeable): Placement => {
    const h = hooked.anchors[item.id];
    if (h) return h;
    try {
      return placementOf(frame.anchor(item));
    } catch {
      return { how: 'missing' }; // the document went away (the frame navigated)
    }
  };
  const changed = () => {
    const now = JSON.stringify([unplaced, state?.items.map((i) => {
      const a = anchorOf(i);
      return [a.how, a.passageHash];
    })]);
    if (now !== seen) {
      seen = now;
      events.onChange();
    }
  };
  const paintHooks = () => {
    hooked = { placed: new Set(), anchors: {} };
    const h = hooks?.();
    if (!h?.paint || !state) return;
    try {
      const got = h.paint(state);
      const placed = Array.isArray(got?.placed) ? got.placed.filter((x): x is string => typeof x === 'string') : [];
      const anchors: Record<string, Placement> = {};
      for (const [id, a] of Object.entries((got && typeof got.anchors === 'object' && got.anchors) || {})) if (a && typeof a.how === 'string') anchors[id] = a;
      hooked = { placed: new Set(placed), anchors };
    } catch (e) {
      console.warn('[annoquest] annotationHooks.paint failed:', e);
    }
  };
  const doPaint = () => {
    if (!state) return;
    let dom: string[] = [];
    try {
      dom = frame.paint(state.items, { current: state.current, done: new Set(state.done), extras: state.extras }).unplaced;
    } catch {
      return; // the document went away (the frame navigated): its new surface paints
    }
    paintHooks();
    // A comment is unplaced when nothing placed it: not the DOM, not the page's hooks.
    const selectorOnly = state.extras.filter((x) => domless(x.target)).map((x) => x.id);
    unplaced = [...dom, ...selectorOnly].filter((id) => !hooked.placed.has(id));
    changed();
  };
  const onClick = (e: Event) => {
    const hit = hitAt(frame, state, e as MouseEvent);
    if (hit) events.onPick(hit);
  };
  const onSelect = () => events.onSelection(frame.selection());
  // The page's own selection and clicks, when it anchors through hooks.
  const onHookSelect = () => {
    let s: { target: Target; text: string } | null = null;
    try {
      s = hooks?.()?.describe?.() ?? null;
    } catch (e) {
      console.warn('[annoquest] annotationHooks.describe failed:', e);
    }
    const target = s ? readTarget(s.target) : null;
    events.onSelection(target && s && typeof s.text === 'string' ? { target, text: s.text.slice(0, 20_000) } : null);
  };
  const onHookPick = (e: Event) => {
    const d = (e as CustomEvent<{ item?: unknown; extra?: unknown }>).detail;
    if (d && typeof d.item === 'string') events.onPick({ item: d.item });
    else if (d && typeof d.extra === 'string') events.onPick({ extra: d.extra });
  };
  frame.surface.body.addEventListener('click', onClick);
  frame.doc.addEventListener('selectionchange', onSelect);
  if (hooks) {
    frame.win.addEventListener('annoquest:selectionchange', onHookSelect);
    frame.win.addEventListener('annoquest:pick', onHookPick);
  }
  let watcher: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the page first changed since it was last read (0: it has not). */
  let since = 0;
  const reread = () => {
    since = 0;
    try {
      frame.refresh();
    } catch {
      return;
    }
    report(); // an app's title follows its route
    doPaint(); // re-painted, not scrolled: the reader may be exploring it
  };
  if (live) {
    watcher = new MutationObserver(() => {
      const now = Date.now();
      since ||= now;
      clearTimeout(timer);
      timer = setTimeout(reread, Math.max(0, Math.min(SETTLE_MS, since + SETTLE_MAX_MS - now)));
    });
    watcher.observe(frame.surface.body, { childList: true, subtree: true, characterData: true });
  }
  report();
  return {
    kind: 'local',
    anchor: anchorOf,
    paint(next) {
      state = next;
      doPaint();
    },
    reveal(item) {
      const h = hooks?.();
      const where = anchorOf(item);
      if (h?.reveal && item.target && (domless(item.target) || where.how === 'missing' || where.how === 'none')) {
        try {
          if (h.reveal(item.target, item.id) !== false) return;
        } catch (e) {
          console.warn('[annoquest] annotationHooks.reveal failed:', e);
        }
      }
      try {
        frame.reveal(item);
      } catch {
        /* the document went away */
      }
    },
    unplaced: () => unplaced,
    dispose() {
      clearTimeout(timer);
      watcher?.disconnect();
      try {
        frame.surface.body.removeEventListener('click', onClick);
        frame.doc.removeEventListener('selectionchange', onSelect);
        frame.win.removeEventListener('annoquest:selectionchange', onHookSelect);
        frame.win.removeEventListener('annoquest:pick', onHookPick);
      } catch {
        /* the document went away with its listeners */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// remote: a page that carries the agent

/** The window of a frame, as the remote surface talks to it (a seam for tests). */
export interface Peer {
  post(message: unknown): void;
}

/** A page address without its fragment (unless it is an in-app route, `#/…`), to tell pages apart. */
function pageOfUrl(u: string): string {
  const i = u.indexOf('#');
  return i === -1 || /^#[/!]/.test(u.slice(i)) ? u : u.slice(0, i);
}

/**
 * A page reached through its agent. The caller listens to the frame (only its window) and hands
 * each message to `receive`. Placements are kept from the agent's last report. A fresh agent (the
 * page reloaded, or the frame went to another page) is connected, but is sent nothing until it is
 * ready and says which page it is: the last state is painted again only on the same page; another
 * page waits for the guide to paint it for that page (`onPage`).
 */
export function remoteSurface(peer: Peer, events: SurfaceEvents): DocSurface & { receive(data: unknown): void; left(): void } {
  let anchors: Record<string, Placement> = {};
  let unplaced: string[] = [];
  let state: PaintState | null = null;
  let pendingReveal: string | null = null;
  /** The page the agent last said it is, and whether it is connected now. */
  let pageUrl: string | null = null;
  let connected = false;
  const send = (m: ToAgent) => peer.post(wrap(m));
  const clear = () => {
    anchors = {};
    unplaced = [];
    state = null;
    events.onChange();
  };
  return {
    kind: 'remote',
    anchor: (item) => anchors[item.id] ?? null,
    paint(next) {
      state = next;
      if (!connected) return;
      send({ type: 'paint', state: next });
      if (pendingReveal) send({ type: 'reveal', item: pendingReveal });
      pendingReveal = null;
    },
    reveal(item) {
      if (state && connected) send({ type: 'reveal', item: item.id });
      else pendingReveal = item.id;
    },
    unplaced: () => unplaced,
    dispose() {
      state = null;
      connected = false;
    },
    /** The frame no longer shows a page with an agent. */
    left() {
      connected = false;
      pageUrl = null;
      clear();
    },
    receive(data) {
      const m = readFromAgent(data);
      if (!m) return;
      if (m.type === 'hello') {
        // A fresh agent: connect it, and send it nothing more until it is ready.
        connected = false;
        if (m.protocol === PROTOCOL) send({ type: 'connect', protocol: PROTOCOL });
        return;
      }
      if (m.type === 'ready') {
        connected = true;
        const same = pageUrl !== null && pageOfUrl(m.page.url) === pageUrl;
        pageUrl = pageOfUrl(m.page.url);
        if (same && state) send({ type: 'paint', state });
        else if (!same) clear();
        events.onPage(m.page);
        return;
      }
      if (!connected) return;
      switch (m.type) {
        case 'page':
          pageUrl = pageOfUrl(m.page.url);
          return events.onPage(m.page);
        case 'placement':
          anchors = m.anchors;
          unplaced = m.unplaced;
          return events.onChange();
        case 'selection':
          return events.onSelection(m.selection);
        case 'pick':
          return events.onPick({ ...(m.item ? { item: m.item } : {}), ...(m.extra ? { extra: m.extra } : {}) });
        case 'activity':
          return events.onActivity?.(m.depth);
      }
    },
  };
}

/**
 * Listen to the page in `frame`: messages are taken only from the frame's own window
 * (`event.source`), with the origin they came from (`"null"` for a sandboxed page). Returns the remover.
 */
export function listenToFrame(frame: HTMLIFrameElement, onMessage: (data: unknown, origin: string) => void, win: Window = window): () => void {
  const handler = (e: MessageEvent) => {
    if (!frame.contentWindow || e.source !== frame.contentWindow) return;
    onMessage(e.data, e.origin);
  };
  win.addEventListener('message', handler);
  return () => win.removeEventListener('message', handler);
}

/**
 * Ask the page in a frame whether an agent is there; resolves true when one is connected (`ready`)
 * within `timeout`. Connecting is the caller's: it answers the agent's hello with `connect`.
 */
export function probeAgent(frame: HTMLIFrameElement, { timeout = AGENT_WAIT_MS, win = window }: { timeout?: number; win?: Window } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      stop();
      clearTimeout(timer);
      clearInterval(again);
      resolve(ok);
    };
    const stop = listenToFrame(
      frame,
      (data) => {
        const m = readFromAgent(data);
        if (m?.type === 'ready') finish(true);
      },
      win,
    );
    // The page's opaque origin cannot be named as a target: '*' is the only one that reaches it.
    // A probe carries nothing; what follows goes only to the window that answered.
    const ask = () => frame.contentWindow?.postMessage(wrap({ type: 'probe' }), '*');
    ask();
    const again = setInterval(ask, 300); // the agent may still be loading
    const timer = setTimeout(() => finish(false), timeout);
  });
}
