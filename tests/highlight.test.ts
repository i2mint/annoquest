// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { buildHash, clearHighlight, highlightTarget, parseHash } from '../src/highlight';

const PAGE = `<main><h1 id="top">Title</h1>
<section id="s1"><p>The quick brown fox jumps over the <em>lazy dog</em> near the river.</p></section>
<section id="s2"><p>The quick brown fox sleeps.</p></section></main>`;

const page = () => {
  document.body.innerHTML = PAGE;
  return document;
};
const marked = (doc: Document) => Array.from(doc.querySelectorAll('mark')).map((m) => m.textContent).join('');

describe('hash format', () => {
  it('round-trips a target, with awkward characters', () => {
    const target = { id: 's1', quote: { exact: 'a & b = c', prefix: 'x#', suffix: '+y', occurrence: 2 }, from: 'Résumé §1' };
    expect(parseHash(buildHash(target))).toEqual(target);
  });

  it('reads a bare id, and nothing from an empty or meaningless hash', () => {
    expect(parseHash('#my%20id')).toEqual({ id: 'my id' });
    expect(buildHash({ id: 'top' })).toBe('#top');
    expect(parseHash('')).toBeNull();
    expect(parseHash('#from=x')).toBeNull();
  });
});

describe('highlightTarget', () => {
  it('marks a quote across an element boundary, one mark per text node, and shows the banner', () => {
    const doc = page();
    const r = highlightTarget(doc, { id: 's1', quote: { exact: 'over the lazy dog' }, from: 'the digest' }, { scroll: false });
    expect(r).toEqual({ status: 'passage', marks: 2 });
    expect(marked(doc)).toBe('over the lazy dog');
    expect(doc.querySelector('[data-aq-hl=banner]')!.textContent).toContain('Linked from the digest');
  });

  it('scopes the search to the element: the same words in another section are left alone', () => {
    const doc = page();
    highlightTarget(doc, { id: 's2', quote: { exact: 'quick brown fox' } }, { scroll: false });
    expect(doc.querySelector('#s2 mark')).not.toBeNull();
    expect(doc.querySelector('#s1 mark')).toBeNull();
  });

  it('breaks an ambiguous quote with its context', () => {
    const doc = page();
    const r = highlightTarget(doc, { quote: { exact: 'quick brown fox', suffix: ' sleeps' } }, { scroll: false });
    expect(r.status).toBe('passage');
    expect(doc.querySelector('#s2 mark')).not.toBeNull();
  });

  it('reports a passage that is not there, in the banner, as text', () => {
    const doc = page();
    const r = highlightTarget(doc, { quote: { exact: '<img src=x onerror=alert(1)>' } }, { scroll: false });
    expect(r.status).toBe('not-found');
    expect(doc.querySelector('img')).toBeNull();
    expect(doc.querySelector('[data-aq-hl=banner]')!.textContent).toContain('not found');
  });

  it('tints a bare element and restores its own style on clear', () => {
    const doc = page();
    doc.getElementById('top')!.setAttribute('style', 'color:red');
    highlightTarget(doc, { id: 'top' }, { scroll: false });
    expect(doc.getElementById('top')!.getAttribute('style')).toContain('background');
    clearHighlight(doc);
    expect(doc.getElementById('top')!.getAttribute('style')).toBe('color:red');
    expect(doc.getElementById('top')!.hasAttribute('data-aq-hl')).toBe(false);
  });

  it('re-applying replaces the earlier highlight, and clearing restores the text', () => {
    const doc = page();
    const before = doc.body.innerHTML;
    highlightTarget(doc, { quote: { exact: 'lazy dog' } }, { scroll: false });
    highlightTarget(doc, { quote: { exact: 'river' } }, { scroll: false });
    expect(marked(doc)).toBe('river');
    clearHighlight(doc);
    expect(doc.body.textContent).toBe(new DOMParser().parseFromString(before, 'text/html').body.textContent);
    expect(doc.querySelector('mark')).toBeNull();
  });

  it('dismissing the banner clears the highlight', () => {
    const doc = page();
    highlightTarget(doc, { quote: { exact: 'river' } }, { scroll: false });
    (doc.querySelector('[data-aq-hl=banner] button') as HTMLButtonElement).click();
    expect(doc.querySelector('[data-aq-hl]')).toBeNull();
  });
});

/** Run a built file as a classic `<script>` in a page, as a sandboxed frame would. */
function runScript(dom: JSDOM, file: string) {
  const el = dom.window.document.createElement('script');
  el.textContent = readFileSync(file, 'utf8');
  dom.window.document.body.appendChild(el);
}

describe('hardening', () => {
  it('caps what a link can make the page search for, and the banner label', () => {
    const t = parseHash(`#q=${'a'.repeat(5000)}&pre=${'b'.repeat(5000)}&from=${'c'.repeat(500)}`)!;
    expect(t.quote!.exact).toHaveLength(500);
    expect(t.quote!.prefix).toHaveLength(500);
    expect(t.from).toHaveLength(60);
  });

  it('never wraps text inside form controls', () => {
    document.body.innerHTML = '<p>needle here</p><textarea>needle in a box</textarea>';
    highlightTarget(document, { quote: { exact: 'needle in a box' } }, { scroll: false });
    expect(document.querySelector('textarea')!.value).toBe('needle in a box');
    expect(document.querySelector('textarea mark')).toBeNull();
  });

  it('clearing re-joins only its own split text and leaves foreign data-aq-hl alone', () => {
    document.body.innerHTML = '<p id="a" data-aq-hl="x" style="color:red">one</p><p id="b">alpha beta gamma</p>';
    const held = document.getElementById('a')!.firstChild!;
    highlightTarget(document, { quote: { exact: 'beta' } }, { scroll: false });
    clearHighlight(document);
    expect(document.getElementById('b')!.childNodes).toHaveLength(1);
    expect(document.getElementById('b')!.textContent).toBe('alpha beta gamma');
    expect(document.getElementById('a')!.getAttribute('style')).toBe('color:red');
    expect(held.isConnected).toBe(true);
  });

  it('an unknown section is reported, not searched page-wide', () => {
    page();
    expect(highlightTarget(document, { id: 'nope', quote: { exact: 'river' } }, { scroll: false })).toEqual({ status: 'not-found', reason: 'no-element' });
  });

  it('reads a bare id with a plus sign as written', () => {
    expect(parseHash('#c++')).toEqual({ id: 'c++' });
  });
});

describe('the classic script', () => {
  it.skipIf(!existsSync('dist/highlight-on-hash.js'))('opens a static page on the passage its hash names, with no module system', async () => {
    const dom = new JSDOM(PAGE, { url: 'https://example.test/page.html#p=s1&q=lazy%20dog&from=a%20friend', runScripts: 'dangerously' });
    runScript(dom, 'dist/highlight-on-hash.js');
    if (dom.window.document.readyState === 'loading') await new Promise((r) => dom.window.addEventListener('DOMContentLoaded', () => setTimeout(r, 0)));
    expect(dom.window.document.querySelector('mark')!.textContent).toBe('lazy dog');
    dom.window.location.hash = '#p=s2&q=sleeps';
    await new Promise((r) => dom.window.addEventListener('hashchange', () => setTimeout(r, 0), { once: true }));
    expect(Array.from(dom.window.document.querySelectorAll('mark')).map((m) => m.textContent)).toEqual(['sleeps']);
  });

  it.skipIf(!existsSync('dist/anchor.iife.js'))('the anchor build exposes AQ', () => {
    const dom = new JSDOM('<p>x</p>', { runScripts: 'dangerously' });
    runScript(dom, 'dist/anchor.iife.js');
    const AQ = (dom.window as unknown as { AQ: { indexText: (r: Node) => unknown; findQuote: (i: unknown, q: { exact: string }) => { ok: boolean } } }).AQ;
    expect(AQ.findQuote(AQ.indexText(dom.window.document.body), { exact: 'x' }).ok).toBe(true);
  });
});

describe('bareId: false', () => {
  it('leaves a bare #id to the browser, but still highlights a quote or a labelled link', () => {
    const doc = page();
    expect(highlightTarget(doc, parseHash('#s1'), { bareId: false })).toEqual({ status: 'none' });
    expect(doc.getElementById('s1')!.hasAttribute('data-aq-hl')).toBe(false);
    expect(highlightTarget(doc, parseHash('#p=s1&q=lazy%20dog'), { bareId: false }).status).toBe('passage');
    expect(highlightTarget(doc, parseHash('#s1'), {}).status).toBe('element');
  });
});

describe('the classic script options', () => {
  it.skipIf(!existsSync('dist/highlight-on-hash.js'))('data-bare-id="false" on the script tag stops a bare #id being tinted', async () => {
    const dom = new JSDOM(`<p id="a">x</p><script data-bare-id="false">${readFileSync('dist/highlight-on-hash.js', 'utf8')}</script>`, { url: 'https://example.test/#a', runScripts: 'dangerously' });
    await new Promise((r) => setTimeout(r, 20));
    expect(dom.window.document.getElementById('a')!.hasAttribute('data-aq-hl')).toBe(false);
    const on = new JSDOM(`<p id="a">x</p><script>${readFileSync('dist/highlight-on-hash.js', 'utf8')}</script>`, { url: 'https://example.test/#a', runScripts: 'dangerously' });
    await new Promise((r) => setTimeout(r, 20));
    expect(on.window.document.getElementById('a')!.hasAttribute('data-aq-hl')).toBe(true);
  });
});
