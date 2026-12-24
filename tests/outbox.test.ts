// @vitest-environment jsdom
/** What waits to be sent stays small enough to be accepted, however much is typed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpSink } from '../viewer/persist';

/** What the server takes in one post (`MAX_EVENTS_BYTES` in annoquest_server/web.py). */
const SERVER_LIMIT = 256 * 1024;

const answer = (item: string, comment: string, rev: number) => ({ type: 'answer', item, answer: { comment, rev, at: `2026-01-01T00:00:${String(rev % 60).padStart(2, '0')}Z` } }) as never;

describe('the outbox', () => {
  let posts: { bytes: number; events: any[]; reader: string }[];
  let kept: Map<string, string>;
  const storage = () => ({ getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) }) as unknown as Storage;
  const sinkOf = () => createHttpSink('/api', 'rq-1', () => undefined, { device: 'dev-1', outboxStorage: storage, delay: 10_000 });

  beforeEach(() => {
    posts = [];
    kept = new Map();
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const bytes = new TextEncoder().encode(String(init.body)).length;
      if (bytes > SERVER_LIMIT) return new Response('{"detail":"Too large."}', { status: 413, headers: { 'content-type': 'application/json' } });
      const { events, reader } = JSON.parse(String(init.body));
      posts.push({ bytes, events, reader });
      return new Response('{"saved":"x"}', { status: 201, headers: { 'content-type': 'application/json' } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('sends the last state of an answer, not one per key, in its place after what came before', async () => {
    const sink = sinkOf();
    const long = 'x'.repeat(3000);
    for (let i = 0; i < 150; i++) sink.push([answer('A1', long + 'y'.repeat(i), i)]);
    sink.push([answer('A2', 'other', 1), { type: 'finish' } as never]);
    await sink.flush();
    expect(posts.flatMap((p) => p.events.map((e) => [e.type, e.item, e.answer?.rev]))).toEqual([['answer', 'A1', 149], ['answer', 'A2', 1], ['finish', undefined, undefined]]);
    sink.dispose();
  });

  it('keeps the same item apart for two readers of one device', async () => {
    const sink = sinkOf();
    sink.identify({ reader: 'ana' });
    sink.push([answer('A1', 'hers', 1)]);
    sink.identify({ reader: 'bob' });
    sink.push([answer('A1', 'his', 1)]);
    await sink.flush();
    expect(posts.map((p) => [p.reader, p.events[0].answer.comment])).toEqual([['ana', 'hers'], ['bob', 'his']]);
    sink.dispose();
  });

  it('splits what is waiting by its size in bytes, and sends all of it in order', async () => {
    const sink = sinkOf();
    // Three bytes a character: 90 answers of 9 KB.
    for (let i = 0; i < 90; i++) sink.push([answer(`A${i}`, '\u20ac'.repeat(3000), i)]);
    await sink.flush();
    expect(posts.length).toBeGreaterThan(1);
    expect(posts.flatMap((p) => p.events.map((e) => e.item))).toEqual(Array.from({ length: 90 }, (_, i) => `A${i}`));
    sink.dispose();
  });

  it('gets a queue that an earlier version left too big moving again', async () => {
    const event = (i: number) => ({ reader: 'dev-1', event: { ...(answer('A1', 'x'.repeat(4000), i) as object), id: `e${i}`, session: 's', seq: i } });
    kept.set('annoquest:outbox:rq-1:dev-1', JSON.stringify(Array.from({ length: 100 }, (_, i) => event(i))));
    const sink = sinkOf();
    await sink.flush();
    expect(posts.flatMap((p) => p.events)).toHaveLength(100);
    expect(kept.size).toBe(0);
    sink.dispose();
  });
});
