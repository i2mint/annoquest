/**
 * The annoquest agent: one classic script a page carries so an annoquest viewer that frames it can
 * annotate it without reaching into its DOM, and without stopping its scripts.
 *
 *     <script src="https://<viewer host>/annoquest/agent.js" data-viewer="https://<viewer origin>"></script>
 *
 * Framed by the viewer, it says hello to its parent; once the viewer connects, it finds and
 * paints passages, scrolls to them, and reports the reader's selections, clicks on highlights,
 * the page (address, title, language) and activity. It is the viewer's own document code
 * (`DocFrame`, `localSurface`) running in the page, behind the protocol in `protocol.ts`.
 * It keeps nothing: drafts, comments, the outbox and identity stay in the viewer.
 *
 * Only a viewer on an allowed origin may connect: those named in `data-viewer` (space- or
 * comma-separated; `*` for any), else the origin this script was served from (the viewer's host).
 * The first viewer to connect is then the only one it talks to. Opened on its own (not in a frame),
 * it does nothing.
 *
 * **Hooks, for pages whose text is not in the DOM** (a canvas, a PDF viewer, a media player):
 * the page sets `window.annotationHooks`, before or after this script loads, with any of
 *
 *     describe(): { target, text } | null   the reader's selection, in the page's own terms
 *                                           (a W3C FragmentSelector or SvgSelector in target.selector)
 *     paint(state): { placed?: string[] }   draw highlights for state.items / state.extras; say which
 *                                           comments it placed (the others are "couldn't place")
 *     reveal(target, id): boolean           bring a passage into view; true when it did
 *
 * and tells the agent when the selection changes, or a highlight is clicked, with DOM events:
 * `dispatchEvent(new Event('annoquest:selectionchange'))`,
 * `dispatchEvent(new CustomEvent('annoquest:pick', { detail: { extra: id } }))` (or `{ item: id }`).
 * DOM text keeps working beside the hooks: both paint, and either may place a comment.
 */
import { DocFrame, windowSurface } from './docframe';
import { PROTOCOL, readToAgent, wrap, type FromAgent, type PageInfo, type PaintState, type Placement } from './protocol';
import { localSurface, type AnnotationHooks, type DocSurface } from './surface';

export type { AnnotationHooks };

type AgentWindow = Window & typeof globalThis & { annotationHooks?: AnnotationHooks; annoquestAgent?: { protocol: number } };

/** How often, at most, the reader's activity (scroll depth) is reported. */
const ACTIVITY_MS = 1000;
/** What the agent sends is cut to what the viewer accepts (see `protocol.ts`), never refused whole. */
const cut = (s: string | undefined, n: number) => (s && s.length > n ? s.slice(0, n) : s);
const MAX_PASSAGE = 4000;

/** A placement cut to size. */
const fit = (a: Placement): Placement => ({
  how: a.how,
  ...(a.passage !== undefined ? { passage: cut(a.passage, MAX_PASSAGE) } : {}),
  ...(a.passageHash !== undefined ? { passageHash: cut(a.passageHash, 200) } : {}),
  ...(a.sectionLabel !== undefined ? { sectionLabel: cut(a.sectionLabel, 500) } : {}),
});

export function startAgent(win: AgentWindow = window as AgentWindow, { allowed }: { allowed?: string[] } = {}) {
  if (win.annoquestAgent || win.parent === win) return; // loaded twice, or not framed
  win.annoquestAgent = { protocol: PROTOCOL };
  const doc = win.document;
  const capabilities = ['dom', 'hooks'];
  /** The viewer's origin, fixed by the first accepted `connect`. */
  let viewer: string | null = null;
  let surface: DocSurface | null = null;
  let state: PaintState | null = null;
  /** Whether the last paint already reported (the surface's onChange ran). */
  let changed = false;
  // A viewer in an opaque origin (a baked page in a sandbox) can only be reached with '*'.
  const post = (m: FromAgent) => {
    if (viewer) win.parent.postMessage(wrap(m), viewer === 'null' ? '*' : viewer);
  };
  const hello = () => win.parent.postMessage(wrap({ type: 'hello', protocol: PROTOCOL, capabilities }), '*');
  const page = (): PageInfo => ({
    url: cut(win.location.href, 4000)!,
    ...(doc.title.trim() ? { title: cut(doc.title.trim(), 500) } : {}),
    ...(doc.documentElement.lang ? { lang: cut(doc.documentElement.lang, 40) } : {}),
  });

  const placement = () => {
    if (!surface || !state) return;
    const anchors: Record<string, Placement> = {};
    for (const i of state.items) {
      const a = surface.anchor(i);
      if (a) anchors[i.id] = fit(a);
    }
    post({ type: 'placement', anchors, unplaced: surface.unplaced() });
  };

  const attach = () => {
    if (surface) return;
    surface = localSurface(
      new DocFrame(windowSurface(win)),
      {
        onSelection: (selection) => post({ type: 'selection', selection: selection && selection.text.length <= 20_000 ? selection : null }),
        onPick: (hit) => post({ type: 'pick', ...hit }),
        onPage: () => post({ type: 'page', page: page() }),
        onChange: () => {
          changed = true;
          placement();
        },
      },
      { live: true, page, hooks: () => win.annotationHooks },
    );
  };
  if (doc.body) attach();
  else doc.addEventListener('DOMContentLoaded', attach, { once: true });

  // Activity: the reader scrolled or did something here (the viewer cannot see into the page).
  let last = 0;
  let depth = 0;
  const active = () => {
    const now = Date.now();
    const el = doc.scrollingElement ?? doc.documentElement;
    depth = Math.max(depth, Math.min(1, Math.round(((win.scrollY + win.innerHeight) / Math.max(1, el.scrollHeight)) * 100) / 100));
    if (now - last < ACTIVITY_MS) return;
    last = now;
    post({ type: 'activity', depth });
  };
  for (const t of ['scroll', 'pointerdown', 'keydown', 'touchstart']) win.addEventListener(t, active, { passive: true, capture: true });

  win.addEventListener('message', (e) => {
    if (e.source !== win.parent) return;
    const m = readToAgent(e.data);
    if (!m) return;
    if (m.type === 'probe') return hello();
    if (m.type === 'connect') {
      if (m.protocol !== PROTOCOL || (viewer && viewer !== e.origin) || (allowed && !allowed.includes('*') && !allowed.includes(e.origin))) return;
      viewer = e.origin;
      attach();
      return post({ type: 'ready', page: page(), capabilities });
    }
    if (!viewer || e.origin !== viewer || !surface) return;
    if (m.type === 'paint') {
      state = m.state;
      changed = false;
      surface.paint(m.state);
      if (!changed) placement(); // the viewer asked: it hears back even when nothing changed
      return;
    }
    if (m.type === 'reveal') {
      const item = state?.items.find((i) => i.id === m.item);
      if (item) surface.reveal(item);
    }
  });
  hello();
}

/**
 * Who may connect: the origins named on the script tag (`data-viewer`, `*` for any), else the
 * origin the script was served from (the viewer's host serves it), else any (an inlined copy).
 */
function scriptOrigins(): string[] | undefined {
  const s = document.currentScript as HTMLScriptElement | null;
  const origin = (u: string) => {
    if (u === '*') return u;
    try {
      return new URL(u).origin;
    } catch {
      return null;
    }
  };
  const named = s?.dataset.viewer?.split(/[\s,]+/).filter(Boolean).map(origin).filter((o): o is string => !!o);
  if (named?.length) return named;
  return s?.src ? [new URL(s.src, location.href).origin] : undefined;
}

// Loaded as a classic script: start now (document.currentScript is only set during this first run).
if (typeof window !== 'undefined' && typeof document !== 'undefined') startAgent(window as AgentWindow, { allowed: scriptOrigins() });
