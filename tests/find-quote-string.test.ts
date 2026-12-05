import { describe, expect, it } from 'vitest';
import { candidates, findQuote, fold } from '../src/anchor';

const range = (text: string, quote: Parameters<typeof findQuote>[1], options?: Parameters<typeof findQuote>[2]) => {
  const r = findQuote(text, quote, options);
  return r.ok ? text.slice(r.match.start, r.match.end) + '@' + r.match.start : r;
};

describe('findQuote on a plain string', () => {
  it('finds nothing when the quote is absent', () => {
    expect(findQuote('The cat sat.', { exact: 'dog' })).toEqual({ ok: false, reason: 'not-found', candidates: 0 });
    expect(findQuote('The cat sat.', { exact: '' }).ok).toBe(false);
  });

  it('finds the one occurrence, as offsets into the original string', () => {
    expect(range('The cat sat.', { exact: 'cat' })).toBe('cat@4');
  });

  it('tells several occurrences apart by prefix', () => {
    const text = 'Yes, the cat sat. No, the cat ran.';
    expect(range(text, { exact: 'cat', prefix: 'Yes, the ' })).toBe('cat@9');
    expect(range(text, { exact: 'cat', prefix: 'No, the ' })).toBe('cat@26');
  });

  it('tells several occurrences apart by suffix', () => {
    const text = 'The cat sat. The cat ran.';
    expect(range(text, { exact: 'cat', suffix: ' ran.' })).toBe('cat@17');
    expect(range(text, { exact: 'cat', suffix: ' sat.' })).toBe('cat@4');
  });

  it('returns nothing, never the first, when the context cannot tell them apart', () => {
    expect(findQuote('The cat sat. The cat ran.', { exact: 'cat' })).toEqual({ ok: false, reason: 'ambiguous', candidates: 2 });
    expect(findQuote('a cat, a cat', { exact: 'cat', prefix: 'zzz' }).ok).toBe(false);
  });

  it('lets a recorded occurrence break the tie', () => {
    expect(range('a cat, a cat', { exact: 'cat', occurrence: 2 })).toBe('cat@9');
  });

  it('matches across collapsed whitespace and curly quotes, but reports original offsets', () => {
    const text = 'He said  “hello\n\nthere” loudly.';
    expect(range(text, { exact: 'said "hello there"' })).toBe('said  “hello\n\nthere”@3');
  });

  it('is exact by default and approximate only on request', () => {
    const text = 'The quick brown fox jumps over the lazy dog.';
    const quote = { exact: 'The quick brown fox leaps over the lazy dog.' };
    expect(findQuote(text, quote).ok).toBe(false);
    const r = findQuote(text, quote, { fuzzy: true });
    expect(r.ok && r.match.how).toBe('fuzzy');
  });
});

describe('ligatures', () => {
  it('folds a ligature in the text so a quote typed as letters matches, with source offsets', () => {
    const text = 'The ﬁrst of the oﬃce staﬀ.';
    expect(range(text, { exact: 'first' })).toBe('ﬁrst@4');
    expect(range(text, { exact: 'office staff' })).toBe('oﬃce staﬀ@16');
  });

  it('folds a ligature in the quote too', () => {
    expect(range('The first one.', { exact: 'ﬁrst' })).toBe('first@4');
  });

  it('exports fold with an origin map: each folded char points at its source char', () => {
    const f = fold('aﬃx  y');
    expect(f.text).toBe('affix y');
    expect(f.origin).toEqual([0, 1, 1, 1, 2, 3, 5]);
  });

  it('maps a match that ends inside a ligature to the whole ligature', () => {
    const text = 'the oﬃce';
    expect(range(text, { exact: 'of' })).toBe('oﬃ@4');
  });
});

describe('spaceless matching', () => {
  const heading = 'Intro. F I E L D  N O T E S and more.';
  it('is off by default', () => {
    expect(findQuote(heading, { exact: 'FIELD NOTES' }).ok).toBe(false);
  });
  it('finds a letter-spaced heading, as source offsets', () => {
    const r = findQuote(heading, { exact: 'FIELD NOTES' }, { spaceless: true });
    expect(r.ok && heading.slice(r.match.start, r.match.end)).toBe('F I E L D  N O T E S');
    expect(r.ok && r.match.how).toBe('spaceless');
  });
  it('prefers a verbatim match', () => {
    const r = findQuote('N O T E S, notes', { exact: 'notes' }, { spaceless: true });
    expect(r.ok && r.match.how).toBe('exact');
  });
});

describe('candidates (more)', () => {
  it('does not return the same source range twice for a quote inside a ligature', () => {
    expect(candidates('ﬃ', 'f').map((c) => [c.start, c.end])).toEqual([[0, 1]]);
  });
  it('works on a DOM index too', () => {
    const index = { text: 'a cat, a cat', nodes: [], nodeOf: new Int32Array(), offsetOf: new Int32Array() };
    expect(candidates(index, 'cat').map((c) => c.start)).toEqual([2, 9]);
  });
  it('ignores the recorded occurrence for spaceless hits, which it did not count', () => {
    expect(findQuote('N O T E S ... N O T E S', { exact: 'NOTES', occurrence: 2 }, { spaceless: true })).toEqual({ ok: false, reason: 'ambiguous', candidates: 2 });
  });
});

describe('candidates', () => {
  const text = 'Yes, the cat sat. No, the cat ran.';
  it('returns every occurrence with context, never choosing', () => {
    const c = candidates(text, 'cat', { context: 5 });
    expect(c.map((x) => [x.start, x.end, x.how, x.score])).toEqual([[9, 12, 'exact', 1], [26, 29, 'exact', 1]]);
    expect(c[0]!.prefix).toBe(' the ');
    expect(c[1]!.suffix).toBe(' ran.');
  });
  it('is empty when nothing matches, and for an empty quote', () => {
    expect(candidates(text, 'dog')).toEqual([]);
    expect(candidates(text, '')).toEqual([]);
  });
  it('falls back to spaceless, then (when asked) approximate, matches', () => {
    expect(candidates('x N O T E S y', 'notes'.toUpperCase(), { spaceless: true }).map((c) => c.how)).toEqual(['spaceless']);
    const fz = candidates('The quick brown fox jumps', 'quick brwn fox', { fuzzy: true });
    expect(fz[0]?.how).toBe('fuzzy');
    expect(candidates('The quick brown fox jumps', 'quick brwn fox')).toEqual([]);
  });
  it('maps ligature offsets back to the source', () => {
    const c = candidates('an oﬃce, an oﬃce', 'office');
    expect(c.map((x) => [x.start, x.end])).toEqual([[3, 7], [12, 16]]);
  });
});
