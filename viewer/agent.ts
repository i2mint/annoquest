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
 * `data-viewer` (optional, space- or comma-separated origins) restricts which viewer may connect;
 * without it, the first parent to connect is the only one it talks to from then on. Opened on its
 * own (not in a frame), it does nothing.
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
import type { Target } from '../src/spec';
import { DocFrame, windowSurface, type Placeable } from './docframe';
import { PROTOCOL, readTarget, readToAgent, wrap, type FromAgent, type PageInfo, type PaintState, type Placement } from './protocol';
import { localSurface, type DocSurface } from './surface';

export interface AnnotationHooks {
  describe?(): { target: Target; text: string } | null;
  paint?(state: PaintState): { placed?: string[]; anchors?: Record<string, Placement> } | void;
  reveal?(target: Target, id: string): boolean | void;
}

type AgentWindow = Window & typeof globalThis & { annotationHooks?: AnnotationHooks; annoquestAgent?: { protocol: number } };

/** How often, at most, the reader's activity (scroll depth) is reported. */
const ACTIVITY_MS = 1000;

export function startAgent(win: AgentWindow = window as AgentWindow, { allowed }: { allowed?: string[] } = {}) {
  if (win.annoquestAgent || win.parent === win) return; // loaded twice, or not framed
  win.annoquestAgent = { protocol: PROTOCOL };
  const doc = win.document;
  const capabilities = ['dom', 'hooks'];
  /** The viewer's origin, fixed by the first accepted `connect`. */
  let viewer: string | null = null;
  let surface: DocSurface | null = null;
  /** Whether the last paint already reported (the surface's onChange ran). */
  let changed = false;
  let state: PaintState | null = null;
  let hooked: { placed: Set<string>; anchors: Record<string, Placement> } = { placed: new Set(), anchors: {} };
  const hooks = (): AnnotationHooks | undefined => win.annotationHooks;
  // A viewer in an opaque origin (a baked page in a sandbox) can only be reached with '*'.
  const post = (m: FromAgent) => {
    if (viewer) win.parent.postMessage(wrap(m), viewer === 'null' ? '*' : viewer);
  };
  const hello = () => win.parent.postMessage(wrap({ type: 'hello', protocol: PROTOCOL, capabilities }), '*');
  const page = (): PageInfo => ({ url: win.location.href, ...(doc.title.trim() ? { title: doc.title.trim() } : {}), ...(doc.documentElement.lang ? { lang: doc.documentElement.lang } : {}) });

  const placement = () => {
    if (!surface || !state) return;
    const anchors: Record<string, Placement> = {};
    for (const i of state.items) {
      const a = hooked.anchors[i.id] ?? surface.anchor(i);
      if (a) anchors[i.id] = a;
    }
    post({ type: 'placement', anchors, unplaced: surface.unplaced().filter((id) => !hooked.placed.has(id)) });
  };
  const paintHooks = () => {
    const h = hooks();
    hooked = { placed: new Set(), anchors: {} };
    if (!h?.paint || !state) return;
    try {
      const got = h.paint(state);
      hooked = { placed: new Set(Array.isArray(got?.placed) ? got.placed.filter((x) => typeof x === 'string') : []), anchors: (got && typeof got.anchors === 'object' && got.anchors) || {} };
    } catch (e) {
      console.warn('[annoquest agent] annotationHooks.paint failed:', e);
    }
  };

  const attach = () => {
    if (surface) return;
    const frame = new DocFrame(windowSurface(win));
    surface = localSurface(
      frame,
      {
        onSelection: (selection) => post({ type: 'selection', selection }),
        onPick: (hit) => post({ type: 'pick', ...hit }),
        onPage: (p) => post({ type: 'page', page: p }),
        onChange: () => {
          changed = true;
          paintHooks(); // a page that re-rendered: its hooks paint again too
          placement();
        },
      },
      { live: true, page },
    );
  };
  if (doc.body) attach();
  else doc.addEventListener('DOMContentLoaded', attach, { once: true });

  // The page's own anchoring: its selection, and clicks on its own highlights.
  win.addEventListener('annoquest:selectionchange', () => {
    let s: { target: Target; text: string } | null = null;
    try {
      s = hooks()?.describe?.() ?? null;
    } catch (e) {
      console.warn('[annoquest agent] annotationHooks.describe failed:', e);
    }
    const target = s ? readTarget(s.target) : null;
    post({ type: 'selection', selection: target && s && typeof s.text === 'string' ? { target, text: s.text } : null });
  });
  win.addEventListener('annoquest:pick', (e) => {
    const d = (e as CustomEvent<{ item?: unknown; extra?: unknown }>).detail;
    if (d && (typeof d.item === 'string' || typeof d.extra === 'string')) post({ type: 'pick', ...(typeof d.item === 'string' ? { item: d.item } : {}), ...(typeof d.extra === 'string' ? { extra: d.extra } : {}) });
  });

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
      if (m.protocol !== PROTOCOL || (viewer && viewer !== e.origin) || (allowed?.length && !allowed.includes(e.origin))) return;
      viewer = e.origin;
      attach();
      return post({ type: 'ready', page: page(), capabilities });
    }
    if (!viewer || e.origin !== viewer || !surface) return;
    if (m.type === 'paint') {
      state = m.state;
      changed = false;
      surface.paint(m.state);
      // Placements are reported after every paint, even when they did not change (the viewer asked).
      if (!changed) {
        paintHooks();
        placement();
      }
      return;
    }
    if (m.type === 'reveal') {
      const item: Placeable | undefined = state?.items.find((i) => i.id === m.item);
      if (!item) return;
      const h = hooks();
      const where = surface.anchor(item);
      const domless = !!item.target?.selector || !where || where.how === 'missing' || where.how === 'none';
      if (domless && h?.reveal && item.target) {
        try {
          if (h.reveal(item.target, item.id) !== false) return;
        } catch (err) {
          console.warn('[annoquest agent] annotationHooks.reveal failed:', err);
        }
      }
      surface.reveal(item);
    }
  });
  hello();
}

/** The origins named on the script tag (`data-viewer`), if any. */
function scriptOrigins(): string[] | undefined {
  const s = document.currentScript as HTMLScriptElement | null;
  const list = s?.dataset.viewer?.split(/[\s,]+/).filter(Boolean);
  return list?.length ? list : undefined;
}

// Loaded as a classic script: start now (document.currentScript is only set during this first run).
if (typeof window !== 'undefined' && typeof document !== 'undefined') startAgent(window as AgentWindow, { allowed: scriptOrigins() });
