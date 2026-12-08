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
import { AGENT_WAIT_MS, PROTOCOL, readFromAgent, wrap, type PageInfo, type PaintState, type Placement, type ToAgent } from './protocol';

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

export interface LocalOptions {
  /** A live page: its content changes after load; passages are found again once it settles. */
  live?: boolean;
  /** The page as a page (address, title, language), read again after it re-renders. */
  page?: () => PageInfo | null;
}

/** A document the code can reach, driven directly. */
export function localSurface(frame: DocFrame, events: SurfaceEvents, { live = false, page }: LocalOptions = {}): DocSurface {
  let state: PaintState | null = null;
  let unplaced: string[] = [];
  let seen = '';
  const report = () => {
    const p = page?.();
    if (p) events.onPage(p);
  };
  const changed = () => {
    // Only a real change is reported: a busy page is read again every second, mostly unchanged.
    const now = JSON.stringify([unplaced, state?.items.map((i) => {
      const a = frame.anchor(i);
      return [a.how, a.passageHash];
    })]);
    if (now !== seen) {
      seen = now;
      events.onChange();
    }
  };
  const doPaint = () => {
    if (!state) return;
    unplaced = frame.paint(state.items, { current: state.current, done: new Set(state.done), extras: state.extras }).unplaced;
    changed();
  };
  const onClick = (e: Event) => {
    const hit = hitAt(frame, state, e as MouseEvent);
    if (hit) events.onPick(hit);
  };
  const onSelect = () => events.onSelection(frame.selection());
  frame.surface.body.addEventListener('click', onClick);
  frame.doc.addEventListener('selectionchange', onSelect);
  let watcher: MutationObserver | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the page first changed since it was last read (0: it has not). */
  let since = 0;
  const reread = () => {
    since = 0;
    frame.refresh();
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
    anchor: (item) => placementOf(frame.anchor(item)),
    paint(next) {
      state = next;
      doPaint();
    },
    reveal: (item) => frame.reveal(item),
    unplaced: () => unplaced,
    dispose() {
      clearTimeout(timer);
      watcher?.disconnect();
      frame.surface.body.removeEventListener('click', onClick);
      frame.doc.removeEventListener('selectionchange', onSelect);
    },
  };
}

// ---------------------------------------------------------------------------
// remote: a page that carries the agent

/** The window of a frame, as the remote surface talks to it (a seam for tests). */
export interface Peer {
  post(message: unknown): void;
}

/**
 * A page reached through its agent. `listen` delivers the agent's messages (already checked to
 * come from the frame's window); the caller owns that listener and hands each message to
 * `receive`. Placements are kept from the agent's last report.
 */
export function remoteSurface(peer: Peer, events: SurfaceEvents): DocSurface & { receive(data: unknown): void } {
  let anchors: Record<string, Placement> = {};
  let unplaced: string[] = [];
  let state: PaintState | null = null;
  let pendingReveal: string | null = null;
  const send = (m: ToAgent) => peer.post(wrap(m));
  return {
    kind: 'remote',
    anchor: (item) => anchors[item.id] ?? null,
    paint(next) {
      state = next;
      send({ type: 'paint', state: next });
      if (pendingReveal) send({ type: 'reveal', item: pendingReveal });
      pendingReveal = null;
    },
    reveal(item) {
      if (state) send({ type: 'reveal', item: item.id });
      else pendingReveal = item.id;
    },
    unplaced: () => unplaced,
    dispose() {
      state = null;
    },
    receive(data) {
      const m = readFromAgent(data);
      if (!m) return;
      switch (m.type) {
        case 'hello':
          // The page was reloaded or followed a link: a fresh agent. Connect it and paint again.
          if (m.protocol === PROTOCOL) send({ type: 'connect', protocol: PROTOCOL });
          return;
        case 'ready':
          events.onPage(m.page);
          if (state) send({ type: 'paint', state });
          return;
        case 'page':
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
