/**
 * Passage ids: stable, content-derived ids on the innermost blocks of a static page, so a link
 * `#p=<id>&q=...` keeps pointing at the same block when something else on the page is edited
 * (a counter-based id would shift). Works on any DOM: the browser's, or linkedom's in Node.
 */
import { normalizeText, passageHash } from './anchor';

export interface PassageIdOptions {
  /** Prefix of every stamped id: `<prefix>-<slug>`. Default `p`. */
  prefix?: string;
  /** How many words of the block's text make the slug. Default 6. */
  words?: number;
  /** Longest slug, in characters. Default 48. */
  maxLength?: number;
  /** Selector of the blocks that may be stamped (the innermost matches are used). */
  blocks?: string;
}

const DEFAULT_BLOCKS = 'p,li,h1,h2,h3,h4,h5,h6,dt,dd,td,th,blockquote,pre,figcaption,caption,summary';

/** `Hello, Wörld!` becomes `hello-world`: lower case, accents dropped, anything else a hyphen. */
export function slugOf(text: string, words = 6, maxLength = 48): string {
  const slug = normalizeText(text)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(' ')
    .map((w) => w.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .slice(0, words)
    .join('-');
  return slug.slice(0, maxLength).replace(/-+$/, '');
}

/**
 * Give every innermost block under `root` that has text and no id one, `<prefix>-<slug of its first
 * words>`, made unique by `-2`, `-3`... in document order. Existing ids are kept and never reused.
 * A block with no Latin letters or digits gets the hash of its text. Returns what it stamped.
 */
export function stampPassageIds(root: Document | Element, { prefix = 'p', words = 6, maxLength = 48, blocks = DEFAULT_BLOCKS }: PassageIdOptions = {}): { id: string; element: Element }[] {
  const all = Array.from(root.querySelectorAll(blocks));
  const taken = new Set<string>();
  for (const el of Array.from(root.querySelectorAll('[id]'))) taken.add(el.getAttribute('id')!);
  const stamped: { id: string; element: Element }[] = [];
  for (const el of all) {
    if (el.hasAttribute('id') || el.querySelector(blocks)) continue;
    const text = el.textContent ?? '';
    if (!normalizeText(text)) continue;
    const base = `${prefix}-${slugOf(text, words, maxLength) || passageHash(text)}`;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    taken.add(id);
    el.setAttribute('id', id);
    stamped.push({ id, element: el });
  }
  return stamped;
}
