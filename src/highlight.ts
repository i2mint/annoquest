/**
 * Highlight a passage named by the URL hash, in any static page.
 *
 * A page in a sandboxed frame (no storage, no fetch, no modules) cannot lean on browser text
 * fragments, which do not activate inside iframes, so it opens on the passage itself. Hash format
 * (all values URI-encoded; neutral, nothing here knows who links):
 *
 *     #p=<element id>&q=<exact>&pre=<prefix>&suf=<suffix>&n=<occurrence>&from=<label>
 *     #<element id>                 (a bare id: the element is tinted and scrolled to)
 *
 * `p` scopes the search to that element; `q` is the quote; `from` labels the dismissible banner.
 * Built on `annoquest/anchor`; ships as a classic script too (`dist/highlight-on-hash.js`).
 */
import { findQuote, indexText, matchToRange, type TextIndex } from './anchor';
import type { Quote } from './spec';

export interface HashTarget {
  /** Element id: scopes the quote search, or is the whole target when there is no quote. */
  id?: string;
  quote?: Quote;
  /** Where the link came from, shown in the banner. */
  from?: string;
}

export interface HighlightOptions {
  /** Marker attribute put on everything this module adds (so it can be found and removed). Default `data-aq-hl`. */
  attr?: string;
  /** Inline style of a highlighted passage; inline so a page with no stylesheet still shows it. */
  markStyle?: string;
  /** Inline style of the banner. */
  bannerStyle?: string;
  /** Show the banner (default true). */
  banner?: boolean;
  /** Scroll the passage into view (default true). */
  scroll?: boolean;
  /**
   * Tint the element a bare `#<id>` names (default true). Set false so in-page anchors (a table
   * of contents, a footnote) only scroll, as the browser does, and only a `#p=...&q=...` link highlights.
   */
  bareId?: boolean;
}

export type HighlightResult =
  | { status: 'none' }
  | { status: 'passage' | 'element'; marks: number }
  | { status: 'not-found'; reason: string };

/** Longest `q`, `pre`, `suf` read from a hash: a link is untrusted and approximate matching is slow on long input. */
const MAX_QUOTE_CHARS = 500;
/** Longest `from` label shown in the banner. */
const MAX_FROM_CHARS = 60;
/** Elements whose text is form state or page metadata: never wrapped. */
const FORM_TAGS = new Set(['TEXTAREA', 'OPTION', 'SELECT', 'TITLE', 'INPUT']);

const DEFAULTS = {
  attr: 'data-aq-hl',
  markStyle: 'background:#ffe58a;color:inherit;border-radius:2px;box-shadow:0 0 0 2px #ffe58a',
  bannerStyle:
    'position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:2147483647;max-width:90vw;padding:6px 10px;' +
    'font:13px/1.3 system-ui,sans-serif;background:#222;color:#fff;border-radius:6px;display:flex;gap:10px;align-items:center',
};

/** Parse a location hash (with or without the `#`); null when it names nothing. */
export function parseHash(hash: string): HashTarget | null {
  const raw = hash.replace(/^#/, '');
  const cap = (v: string | null, n: number) => (v ? v.slice(0, n) : undefined);
  if (!raw) return null;
  if (!raw.includes('=')) {
    try {
      return { id: decodeURIComponent(raw) };
    } catch {
      return { id: raw };
    }
  }
  const params = new URLSearchParams(raw);
  const id = params.get('p') || undefined;
  const exact = cap(params.get('q'), MAX_QUOTE_CHARS);
  const from = cap(params.get('from'), MAX_FROM_CHARS);
  if (!id && !exact) return null;
  const n = Number(params.get('n'));
  const quote: Quote | undefined = exact
    ? {
        exact,
        ...(params.get('pre') ? { prefix: cap(params.get('pre'), MAX_QUOTE_CHARS)! } : {}),
        ...(params.get('suf') ? { suffix: cap(params.get('suf'), MAX_QUOTE_CHARS)! } : {}),
        ...(Number.isInteger(n) && n > 0 ? { occurrence: n } : {}),
      }
    : undefined;
  return { ...(id ? { id } : {}), ...(quote ? { quote } : {}), ...(from ? { from } : {}) };
}

/** The hash for a target: the inverse of `parseHash`. */
export function buildHash({ id, quote, from }: HashTarget): string {
  if (id && !quote && !from) return `#${encodeURIComponent(id)}`;
  const params = new URLSearchParams();
  if (id) params.set('p', id);
  if (quote) {
    params.set('q', quote.exact);
    if (quote.prefix) params.set('pre', quote.prefix);
    if (quote.suffix) params.set('suf', quote.suffix);
    if (quote.occurrence) params.set('n', String(quote.occurrence));
  }
  if (from) params.set('from', from);
  return `#${params.toString()}`;
}

/** Remove what a previous highlight added: unwrap the marks, drop the banner, un-tint the element. */
export function clearHighlight(doc: Document, { attr = DEFAULTS.attr }: Pick<HighlightOptions, 'attr'> = {}): void {
  for (const el of Array.from(doc.querySelectorAll(`[${attr}]`))) {
    if (el.getAttribute(attr) === 'mark') {
      const parent = el.parentNode;
      if (!parent) continue;
      const inner = el.firstChild as Text | null;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
      // Re-join only the pieces this module split off (the unwrapped text and its two neighbours).
      if (inner?.nodeType === 3) {
        const prev = inner.previousSibling;
        if (prev?.nodeType === 3) {
          (prev as Text).data += inner.data;
          inner.remove();
          const next = prev.nextSibling;
          if (next?.nodeType === 3) {
            (prev as Text).data += (next as Text).data;
            next.remove();
          }
        } else if (inner.nextSibling?.nodeType === 3) {
          inner.data += (inner.nextSibling as Text).data;
          inner.nextSibling.remove();
        }
      }
    } else if (el.getAttribute(attr) === 'banner') {
      el.remove();
    } else if (el.getAttribute(attr) === 'element') {
      const prev = el.getAttribute(`${attr}-style`);
      if (prev === null) el.removeAttribute('style');
      else el.setAttribute('style', prev);
      el.removeAttribute(`${attr}-style`);
      el.removeAttribute(attr);
    }
  }
}

/** Wrap each text-node slice of `[start, end)` in a `<mark>`; returns the marks (first to last). */
function wrapMatch(doc: Document, index: TextIndex, start: number, end: number, attr: string, style: string): HTMLElement[] {
  const r = matchToRange(index, { start, end }, doc);
  // Plain values: a live Range moves as the text nodes are split.
  const range = { startContainer: r.startContainer, startOffset: r.startOffset, endContainer: r.endContainer, endOffset: r.endOffset };
  const first = index.nodeOf[start]!;
  const last = index.nodeOf[Math.max(start, end - 1)]!;
  const marks: HTMLElement[] = [];
  // Last node first, so earlier offsets stay valid as nodes are split.
  for (let i = last; i >= first; i--) {
    const node = index.nodes[i]!;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    if (to <= from || !node.data.slice(from, to).trim()) continue;
    const slice = node.splitText(from);
    slice.splitText(to - from);
    const mark = doc.createElement('mark');
    mark.setAttribute(attr, 'mark');
    mark.setAttribute('style', style);
    slice.parentNode!.insertBefore(mark, slice);
    mark.appendChild(slice);
    marks.unshift(mark);
  }
  return marks;
}

function showBanner(doc: Document, text: string, attr: string, style: string): void {
  const bar = doc.createElement('div');
  bar.setAttribute(attr, 'banner');
  bar.setAttribute('style', style);
  bar.setAttribute('role', 'status');
  const label = doc.createElement('span');
  label.textContent = text; // text, never markup: the hash is untrusted
  const close = doc.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');
  close.setAttribute('style', 'all:unset;cursor:pointer;padding:0 4px;font-size:16px');
  close.addEventListener('click', () => clearHighlight(doc, { attr }));
  bar.append(label, close);
  (doc.body ?? doc.documentElement).appendChild(bar);
}

/** Apply a target to the page: clears any earlier highlight first. Pure DOM; no globals. */
export function highlightTarget(doc: Document, target: HashTarget | null, options: HighlightOptions = {}): HighlightResult {
  const { attr, markStyle, bannerStyle } = { ...DEFAULTS, ...options };
  clearHighlight(doc, { attr });
  if (!target) return { status: 'none' };
  const scroll = (el: Element) => options.scroll !== false && el.scrollIntoView?.({ block: 'center' });
  const banner = (text: string) => options.banner !== false && showBanner(doc, text, attr, bannerStyle);
  const via = target.from ? ` ${target.from}` : '';
  const scope = target.id ? doc.getElementById(target.id) : doc.body;

  if (!target.quote) {
    if (!scope || (options.bareId === false && !target.from)) return { status: 'none' };
    const prev = scope.getAttribute('style');
    if (prev !== null) scope.setAttribute(`${attr}-style`, prev);
    scope.setAttribute(attr, 'element');
    scope.setAttribute('style', `${prev ?? ''};${markStyle}`);
    scroll(scope);
    if (target.from) banner(`Linked from${via}`);
    return { status: 'element', marks: 1 };
  }

  if (target.id && !scope) {
    banner('The linked passage was not found (no such section).');
    return { status: 'not-found', reason: 'no-element' };
  }
  const root = scope ?? doc.body;
  const index = indexText(root, { skip: (el) => el.hasAttribute(attr) || FORM_TAGS.has(el.tagName.toUpperCase()) });
  const found = findQuote(index, target.quote);
  if (!found.ok) {
    const reason = found.reason;
    banner(`The linked passage was not found (${reason}).`);
    if (scope) scroll(scope);
    return { status: 'not-found', reason };
  }
  const marks = wrapMatch(doc, index, found.match.start, found.match.end, attr, markStyle);
  if (marks[0]) scroll(marks[0]);
  banner(target.from ? `Linked from${via}` : 'Linked passage');
  return { status: 'passage', marks: marks.length };
}

/** Highlight what the current hash names. */
export function highlightFromHash(win: Window, options?: HighlightOptions): HighlightResult {
  return highlightTarget(win.document, parseHash(win.location.hash), options);
}

/** Apply now (once the document is parsed) and on every `hashchange`; returns the stopper. */
export function installHighlightOnHash(win: Window, options?: HighlightOptions): () => void {
  const run = () => void highlightFromHash(win, options);
  win.addEventListener('hashchange', run);
  const doc = win.document;
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', run, { once: true });
  else run();
  return () => {
    win.removeEventListener('hashchange', run);
    doc.removeEventListener('DOMContentLoaded', run);
  };
}
