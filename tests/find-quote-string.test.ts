import { describe, expect, it } from 'vitest';
import { findQuote } from '../src/anchor';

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
