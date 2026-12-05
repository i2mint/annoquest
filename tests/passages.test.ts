import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { inlineScript } from '../src/bake';
import { slugOf, stampPassageIds } from '../src/passages';

const doc = (html: string) => parseHTML(html).document;
const idsOf = (d: Document) => Array.from(d.querySelectorAll('[id]')).map((e) => e.id);

describe('slugOf', () => {
  it('lower-cases, drops accents and punctuation, keeps the first words', () => {
    expect(slugOf('Hello, Wörld! This is a long sentence indeed.', 3)).toBe('hello-world-this');
    expect(slugOf('  ')).toBe('');
    expect(slugOf('日本語')).toBe('');
  });
  it('caps the length without a trailing hyphen', () => {
    expect(slugOf('alpha beta gamma delta', 9, 11)).toBe('alpha-beta');
  });
});

describe('stampPassageIds', () => {
  it('stamps the innermost blocks only, with prefix and slug', () => {
    const d = doc('<body><ul><li>First point here<ul><li>Nested point</li></ul></li></ul><p>A paragraph of text</p></body>');
    const stamped = stampPassageIds(d, { prefix: 'doc' });
    expect(stamped.map((s) => s.id)).toEqual(['doc-nested-point', 'doc-a-paragraph-of-text']);
    expect(d.querySelector('li')!.id).toBe(''); // the outer li holds a block
  });
  it('deduplicates in document order and never reuses an existing id', () => {
    const d = doc('<body><p id="p-same">kept</p><p>same</p><p>same</p></body>');
    expect(stampPassageIds(d).map((s) => s.id)).toEqual(['p-same-2', 'p-same-3']);
    expect(d.querySelector('p')!.id).toBe('p-same');
  });
  it('skips empty blocks and falls back to a hash for text with no Latin letters', () => {
    const d = doc('<body><p>  </p><p>日本語</p></body>');
    const [one, ...rest] = stampPassageIds(d);
    expect(rest).toEqual([]);
    expect(one!.id).toMatch(/^p-[0-9a-z]+$/);
  });
  it('is stable: an edit elsewhere on the page does not change the other ids', () => {
    const a = stampPassageIds(doc('<body><p>Alpha text</p><p>Beta text</p></body>')).map((s) => s.id);
    const b = stampPassageIds(doc('<body><p>Alpha text</p><p>New paragraph</p><p>Beta text</p></body>')).map((s) => s.id);
    expect(b).toEqual([a[0], 'p-new-paragraph', a[1]]);
  });
  it('stamps nothing twice', () => {
    const d = doc('<body><p>One</p></body>');
    stampPassageIds(d);
    expect(stampPassageIds(d)).toEqual([]);
    expect(idsOf(d)).toEqual(['p-one']);
  });
});

describe('inlineScript', () => {
  it('puts the script before the last </body>, escaping </script in the source', () => {
    const out = inlineScript('<html><body><p>x</p></body></html>', 'var a="</script>";', { 'data-bare-id': 'false' });
    expect(out).toBe('<html><body><p>x</p><script data-bare-id="false">var a="<\\/script>";</script></body></html>');
  });
  it('appends when there is no body', () => {
    expect(inlineScript('<p>x</p>', 'a()')).toBe('<p>x</p><script>a()</script>');
  });
});
