/**
 * Anchoring: find an item's passage in a document, robustly.
 *
 * The document's text is indexed once (text nodes under a root, with
 * whitespace collapsed and typographic characters folded, so a quote copied
 * from a Markdown rendering still matches the HTML). A quote is found by exact
 * match first, disambiguated by its prefix and suffix; failing that, by an
 * approximate match scored on quote, context and position, the way the
 * Hypothesis client re-anchors (docs/research/browser-techniques.md §1).
 *
 * Works on any DOM: the browser's, or linkedom's in Node (the CLI's `check`).
 */
import search from 'approx-string-match';
import type { Quote } from './spec';

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'NAV', 'SVG']);
// Block boundaries read as a space, so "end.</p><p>Next" is two words, as on screen.
const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'TABLE', 'TR', 'TD', 'TH', 'CAPTION', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY', 'BR', 'HR']);
const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

// One char in, one or more out (a ligature expands). Offsets survive folding because
// every folded char remembers its source char: see `fold`, and `indexText`'s node maps.
const FOLD: Record<string, string> = {
  '‘': "'", '’': "'", '‚': "'", 'ʼ': "'", '′': "'",
  '“': '"', '”': '"', '„': '"', '″': '"',
  '‐': '-', '‑': '-', '‒': '-', '–': '-', '—': '-', '−': '-',
  // Ligatures kept by PDF text layers, where a reader types two or three letters.
  'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st',
};
const isSpace = (c: string) => /\s| | | | /.test(c);

/** Fold a string the way the index folds document text. */
export function normalizeText(s: string): string {
  return fold(s).text.trimEnd();
}

export interface TextIndex {
  /** The folded text. */
  text: string;
  nodes: Text[];
  /** For each char of `text`: index into `nodes`, and offset inside that node. */
  nodeOf: Int32Array;
  offsetOf: Int32Array;
}

export interface IndexOptions {
  /** Elements to leave out, with everything under them (a widget's own overlay inside the root, say). */
  skip?: (el: Element) => boolean;
}

/** Index the text under `root`, skipping scripts, styles and navigation, and whatever `skip` names. */
export function indexText(root: Node, { skip }: IndexOptions = {}): TextIndex {
  const nodes: Text[] = [];
  const nodeOf: number[] = [];
  const offsetOf: number[] = [];
  let text = '';
  let prevSpace = true;
  const boundary = () => {
    if (prevSpace || !text.length) return;
    text += ' ';
    prevSpace = true;
    nodeOf.push(nodeOf[nodeOf.length - 1]!);
    offsetOf.push(offsetOf[offsetOf.length - 1]!);
  };
  const walk = (n: Node) => {
    if (n.nodeType === ELEMENT_NODE) {
      const tag = (n as Element).tagName.toUpperCase();
      if (SKIP.has(tag) || skip?.(n as Element)) return;
      const block = BLOCK.has(tag);
      if (block) boundary();
      for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
      if (block) boundary();
    } else if (n.nodeType === TEXT_NODE) {
      const data = (n as Text).data;
      const ni = nodes.push(n as Text) - 1;
      for (let i = 0; i < data.length; i++) {
        const ch = data[i]!;
        if (isSpace(ch)) {
          if (prevSpace) continue;
          text += ' ';
          prevSpace = true;
        } else {
          text += FOLD[ch] ?? ch;
          prevSpace = false;
        }
        for (let k = nodeOf.length; k < text.length; k++) {
          nodeOf.push(ni);
          offsetOf.push(i);
        }
      }
    }
  };
  walk(root);
  return { text, nodes, nodeOf: Int32Array.from(nodeOf), offsetOf: Int32Array.from(offsetOf) };
}

export interface Match {
  start: number;
  end: number;
  /** `exact`: the quote occurs verbatim (after folding); `spaceless`: only when spaces are ignored; `fuzzy`: approximately. */
  how: 'exact' | 'spaceless' | 'fuzzy';
  score: number;
}

export type FindResult =
  | { ok: true; match: Match }
  | { ok: false; reason: 'not-found' | 'ambiguous'; candidates: number };

const similarity = (a: string, b: string): number => {
  if (!a.length || !b.length) return a.length === b.length ? 1 : 0;
  const m = search(a, b, b.length);
  if (!m.length) return 0;
  return 1 - Math.min(...m.map((x) => x.errors)) / b.length;
};

function contextScore(text: string, start: number, end: number, q: Quote): number {
  let s = 0;
  if (q.prefix) {
    const p = normalizeText(q.prefix);
    s += similarity(text.slice(Math.max(0, start - p.length - 4), start), p);
  }
  if (q.suffix) {
    const x = normalizeText(q.suffix);
    s += similarity(text.slice(end, end + x.length + 4), x);
  }
  return s;
}

export interface FindOptions {
  /** Fall back to approximate matching when the quote does not occur verbatim. Default: true for an index (the DOM anchorer), false for a plain string. */
  fuzzy?: boolean;
  /** The lowest similarity (0 to 1) an approximate match may have. Default 0.75. */
  minQuality?: number;
  /**
   * When the quote does not occur verbatim, also try it with spaces ignored on both sides,
   * so `FIELD NOTES` finds a letter-spaced `F I E L D  N O T E S`. Tried before approximate
   * matching. Word boundaries are ignored too (`therapist` matches `the rapist`), so use it
   * for text known to be letter-spaced. Default false.
   */
  spaceless?: boolean;
}

/** The literal occurrences of a folded quote: verbatim, else (if asked) with spaces ignored. Ranges into `text`. */
function literalHits(text: string, exact: string, spaceless: boolean): { start: number; end: number; how: 'exact' | 'spaceless' }[] {
  const hits: { start: number; end: number; how: 'exact' | 'spaceless' }[] = [];
  for (let i = text.indexOf(exact); i !== -1; i = text.indexOf(exact, i + 1)) hits.push({ start: i, end: i + exact.length, how: 'exact' });
  if (hits.length || !spaceless) return hits;
  const q = exact.replace(/ /g, '');
  if (!q) return hits;
  let stripped = '';
  const origin: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ' ') continue;
    stripped += text[i];
    origin.push(i);
  }
  for (let i = stripped.indexOf(q); i !== -1; i = stripped.indexOf(q, i + 1)) {
    hits.push({ start: origin[i]!, end: origin[i + q.length - 1]! + 1, how: 'spaceless' });
  }
  return hits;
}

/** The core: find a quote in already-folded text. Offsets are into `text`. */
function findInFolded(text: string, quote: Quote, { fuzzy = true, minQuality = 0.75, spaceless = false }: FindOptions = {}): FindResult {
  const exact = normalizeText(quote.exact);
  if (!exact) return { ok: false, reason: 'not-found', candidates: 0 };
  const hits = literalHits(text, exact, spaceless);
  const found1 = (h: { start: number; end: number; how: 'exact' | 'spaceless' }): FindResult => ({
    ok: true,
    match: { start: h.start, end: h.end, how: h.how, score: 1 },
  });
  if (hits.length === 1) return found1(hits[0]!);
  if (hits.length > 1) {
    const scored = hits.map((h) => ({ h, s: contextScore(text, h.start, h.end, quote) })).sort((a, b) => b.s - a.s);
    if (scored[0]!.s - scored[1]!.s > 0.05) return found1(scored[0]!.h);
    // The context cannot choose: the recorded occurrence can, if it still exists.
    // (Occurrences are counted over verbatim matches, so they mean nothing for spaceless ones.)
    const h = quote.occurrence && hits[0]!.how === 'exact' ? hits[quote.occurrence - 1] : undefined;
    if (h !== undefined) return found1(h);
    return { ok: false, reason: 'ambiguous', candidates: hits.length };
  }
  if (!fuzzy) return { ok: false, reason: 'not-found', candidates: 0 };
  // Approximate: the document changed since the quote was taken.
  const maxErrors = Math.min(256, Math.floor(exact.length * (1 - minQuality)));
  const found = search(text, exact, maxErrors);
  if (!found.length) return { ok: false, reason: 'not-found', candidates: 0 };
  const best = found
    .map((m) => {
      const q = 1 - m.errors / exact.length;
      return { m, q, s: 50 * q + 20 * contextScore(text, m.start, m.end, quote) };
    })
    .sort((a, b) => b.s - a.s);
  const top = best[0]!;
  if (top.q < minQuality) return { ok: false, reason: 'not-found', candidates: 0 };
  if (best.length > 1 && best[1]!.s === top.s && best[1]!.m.start !== top.m.start) {
    return { ok: false, reason: 'ambiguous', candidates: best.length };
  }
  return { ok: true, match: { start: top.m.start, end: top.m.end, how: 'fuzzy', score: top.q } };
}

/** Folded text and, for each folded char, the index in the source it came from. */
export interface Folded {
  text: string;
  /** `origin[i]` is the source offset of `text[i]`: a ligature's letters all point at the ligature. */
  origin: number[];
}

/**
 * Fold a string like `normalizeText`, remembering for each folded char where it came from.
 * Folding changes lengths (a ligature `ﬁ` becomes `fi`, runs of whitespace become one space),
 * so `origin` is how a folded offset goes back to the source.
 */
export function fold(s: string): Folded {
  let text = '';
  const origin: number[] = [];
  let prevSpace = true;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (isSpace(ch)) {
      if (prevSpace) continue;
      text += ' ';
      origin.push(i);
      prevSpace = true;
    } else {
      for (const c of FOLD[ch] ?? ch) {
        text += c;
        origin.push(i);
      }
      prevSpace = false;
    }
  }
  return { text, origin };
}

/**
 * Find a quote in a plain string, no DOM: the range of the occurrence the selector means.
 * The text is folded for matching (whitespace collapsed, typographic quotes and dashes
 * flattened, ligatures expanded) but the returned `start`/`end` are offsets into the string you passed.
 * Several occurrences are told apart by `prefix` and `suffix`; when they cannot be, the
 * answer is `ambiguous`, never the first one. Exact matching only, unless `fuzzy: true`.
 */
export function findQuote(text: string, quote: Quote, options?: FindOptions): FindResult;
/** Find a quote in a DOM text index: exact first, then approximate (set `fuzzy: false` to stop at exact). */
export function findQuote(index: TextIndex, quote: Quote, options?: FindOptions): FindResult;
export function findQuote(source: string | TextIndex, quote: Quote, options: FindOptions = {}): FindResult {
  if (typeof source !== 'string') return findInFolded(source.text, quote, options);
  const { text: folded, origin } = fold(source);
  const r = findInFolded(folded, quote, { fuzzy: false, ...options });
  if (!r.ok) return r;
  const { start, end } = r.match;
  // `end` is exclusive: map the last char, then step past it in the original.
  return { ok: true, match: { ...r.match, start: origin[start]!, end: end > start ? origin[end - 1]! + 1 : origin[start] ?? source.length } };
}

export interface Candidate {
  /** Offsets into the string you passed (or into the index's text). */
  start: number;
  end: number;
  how: Match['how'];
  /** 1 for a literal match, else the similarity (0 to 1). */
  score: number;
  /** The text just before and after, `context` chars each (from the string you passed, or the index's folded text): evidence for choosing between repeats. */
  prefix: string;
  suffix: string;
}

export interface CandidateOptions extends FindOptions {
  /** How much text to return on each side of a candidate. Default 32. */
  context?: number;
}

/**
 * Every place a quote could be, best kind of match first: verbatim (after folding) matches;
 * if there are none and `spaceless` is set, matches with spaces ignored; if there are
 * none and `fuzzy` is set, the approximate ones, best first. Unlike `findQuote` it never
 * chooses: a caller with its own evidence (a position on the page, a hint) decides between
 * them, or reports them as ambiguous. Defaults follow `findQuote`: fuzzy for an index,
 * exact only for a plain string.
 */
export function candidates(text: string, quote: Pick<Quote, 'exact'> | string, options?: CandidateOptions): Candidate[];
export function candidates(index: TextIndex, quote: Pick<Quote, 'exact'> | string, options?: CandidateOptions): Candidate[];
export function candidates(source: string | TextIndex, quote: Pick<Quote, 'exact'> | string, options: CandidateOptions = {}): Candidate[] {
  const { context = 32, minQuality = 0.75, spaceless = false } = options;
  const fuzzy = options.fuzzy ?? typeof source !== 'string';
  const raw = typeof source === 'string' ? source : source.text;
  const f = typeof source === 'string' ? fold(source) : undefined;
  const text = f ? f.text : raw;
  const exact = normalizeText(typeof quote === 'string' ? quote : quote.exact);
  if (!exact) return [];
  const toSource = (start: number, end: number) => (f ? { start: f.origin[start]!, end: f.origin[end - 1]! + 1 } : { start, end });
  const make = (start: number, end: number, how: Match['how'], score: number): Candidate => {
    const r = toSource(start, end);
    return { ...r, how, score, prefix: raw.slice(Math.max(0, r.start - context), r.start), suffix: raw.slice(r.end, r.end + context) };
  };
  const literal = literalHits(text, exact, spaceless);
  if (literal.length) {
    // A quote shorter than a ligature's expansion hits the same source range twice.
    const seen = new Set<string>();
    return literal.map((h) => make(h.start, h.end, h.how, 1)).filter((c) => !seen.has(`${c.start}:${c.end}`) && !!seen.add(`${c.start}:${c.end}`));
  }
  if (!fuzzy) return [];
  const found = search(text, exact, Math.min(256, Math.floor(exact.length * (1 - minQuality))));
  // The matcher reports overlapping matches: keep the best of each region.
  const best = new Map<number, { start: number; end: number; score: number }>();
  for (const m of found) {
    const score = 1 - m.errors / exact.length;
    if (score < minQuality || m.end <= m.start) continue;
    const key = Math.round(m.end / Math.max(4, exact.length / 2));
    const prev = best.get(key);
    if (!prev || prev.score < score) best.set(key, { start: m.start, end: m.end, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.start - b.start).map((c) => make(c.start, c.end, 'fuzzy', c.score));
}

/** A DOM range over a match. */
export function matchToRange(index: TextIndex, match: Pick<Match, 'start' | 'end'>, doc: Document): Range {
  const range = doc.createRange();
  const a = match.start;
  const b = Math.max(a, match.end - 1);
  range.setStart(index.nodes[index.nodeOf[a]!]!, index.offsetOf[a]!);
  range.setEnd(index.nodes[index.nodeOf[b]!]!, index.offsetOf[b]! + 1);
  return range;
}

/** The index position of a DOM point (for turning a reader's selection into a quote). */
export function positionOf(index: TextIndex, node: Node, offset: number): number {
  let ni = index.nodes.indexOf(node as Text);
  if (ni === -1) {
    // An element boundary: the first indexed text node at or after that point.
    const child = node.childNodes[offset] ?? null;
    const after = (t: Node) => (child ? child === t || child.contains(t) || !!(child.compareDocumentPosition(t) & 4) : !node.contains(t) && !!(node.compareDocumentPosition(t) & 4));
    ni = index.nodes.findIndex(after);
    if (ni === -1) return index.text.length;
    offset = 0;
  }
  let lo = 0;
  let hi = index.text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const n = index.nodeOf[mid]!;
    if (n < ni || (n === ni && index.offsetOf[mid]! < offset)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A view of `[start, end)` of an index; matches in it are offset by `start`. */
export const sliceIndex = (idx: TextIndex, start: number, end: number): TextIndex => ({
  text: idx.text.slice(start, end),
  nodes: idx.nodes,
  nodeOf: idx.nodeOf.subarray(start, end),
  offsetOf: idx.offsetOf.subarray(start, end),
});

const HEADING = /^H([1-6])$/;

/**
 * The text span of a section element: the element itself, or, for a heading, everything
 * up to the next heading of the same or a higher level (how Markdown renders sections).
 */
export function sectionSpan(index: TextIndex, el: Element): { start: number; end: number } {
  const start = positionOf(index, el, 0);
  const level = HEADING.exec(el.tagName.toUpperCase())?.[1];
  let stop: Node | null = null;
  if (level) {
    // The element's own tree: a document, or a shadow root when the document is rendered into one.
    const root = el.getRootNode() as Document | ShadowRoot;
    const hs = Array.from(root.querySelectorAll('h1,h2,h3,h4,h5,h6'));
    stop = hs.slice(hs.indexOf(el) + 1).find((h) => Number(h.tagName[1]) <= Number(level)) ?? null;
  } else {
    for (let p: Node | null = el; p && !stop; p = p.parentNode) stop = p.nextSibling;
  }
  const end = stop ? positionOf(index, stop, 0) : index.text.length;
  return { start, end: Math.max(start, end) };
}

/** Which match of `exact` (folded) in the text starts at `start`, from 1; 1 for a unique quote. */
export function occurrenceOf(text: string, exact: string, start: number): number {
  let n = 0;
  for (let i = text.indexOf(exact); i !== -1 && i <= start; i = text.indexOf(exact, i + 1)) n++;
  return Math.max(1, n);
}

/** A quote for `[start, end)`, with enough context to be unique (at least `context` chars), and its occurrence. */
export function describeQuote(index: TextIndex, start: number, end: number, { context = 32 } = {}): Quote {
  const { text } = index;
  const exact = text.slice(start, end);
  const occurrence = occurrenceOf(text, exact, start);
  let n = context;
  for (;;) {
    const quote = { exact, prefix: text.slice(Math.max(0, start - n), start), suffix: text.slice(end, end + n), occurrence };
    const r = findQuote(index, quote);
    if ((r.ok && r.match.start === start) || n > 400) return quote;
    n *= 2;
  }
}

/** FNV-1a over the folded passage: a cheap, synchronous fingerprint for staleness checks. */
export function passageHash(passage: string): string {
  let h = 0x811c9dc5;
  const s = normalizeText(passage);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
