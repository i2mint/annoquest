// @vitest-environment jsdom
/**
 * Submit (#48): what the reader is told, how changes since a submit are counted, the "More
 * information" sentence when replies are copied to GitHub, and the sink's submit (the outbox
 * is flushed first, and the submission names the last event so the server can wait for it).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aboutFacts, aboutLines } from '../viewer/about';
import { catalogues, en } from '../viewer/i18n';
import { createHttpSink, type PublishState } from '../viewer/persist';
import { changesSince, nameChanged, stateLine, unfinished } from '../viewer/submit';

const a = (comment?: string, value?: string) => ({ at: '2026-12-10T00:00:00Z', rev: 1, ...(comment !== undefined ? { comment } : {}), ...(value !== undefined ? { value } : {}) });

describe('changes not submitted', () => {
  it('counts answers given, changed or withdrawn since the last submit, and nothing else', () => {
    const sent = { A1: { comment: 'one' }, A2: { value: 'noted' } };
    expect(changesSince({ A1: a('one'), A2: a(undefined, 'noted') }, sent)).toBe(0);
    expect(changesSince({ A1: a('one '), A2: a(undefined, 'noted') }, sent)).toBe(0); // whitespace is not a change
    expect(changesSince({ A1: a('two'), A2: a(undefined, 'noted') }, sent)).toBe(1);
    expect(changesSince({ A1: a('one') }, sent)).toBe(1); // A2 withdrawn
    expect(changesSince({ A1: a('one'), A2: a(undefined, 'noted'), A3: a('new') }, sent)).toBe(1);
    expect(changesSince({ A1: a('one'), A2: a(undefined, 'noted'), A3: a('') }, sent)).toBe(0); // an empty answer is no answer
    expect(changesSince(undefined, undefined)).toBe(0);
  });

  it('counts only items still in the request (the server drops the others), and a new name', () => {
    expect(changesSince({ A1: a('one'), OLD: a('gone') }, { A1: { comment: 'one' } }, ['A1', 'A2'])).toBe(0);
    expect(nameChanged('Ana  B', 'Ana B')).toBe(false);
    expect(nameChanged('Ana', 'Ana B')).toBe(true);
    expect(nameChanged('ana@example.org', 'A reader')).toBe(false); // an email is never kept, so never a change
    expect(nameChanged('Ana\u200b', 'Ana')).toBe(false); // invisible characters are not kept
    expect(nameChanged('x'.repeat(80), 'x'.repeat(60))).toBe(false); // nor past 60 characters
    expect(nameChanged('', 'Ana')).toBe(false);
  });

  it('lets a failed or partial copy be asked for again with nothing changed', () => {
    expect(unfinished({ state: 'failed', why: 'setup' })).toBe(true);
    expect(unfinished({ state: 'done', problems: { A1: 'refused' } })).toBe(true);
    expect(unfinished({ state: 'done' })).toBe(false);
    expect(unfinished({ state: 'done', problems: { A1: 'moderated' } })).toBe(false); // only the owner can clear that
  });
});

describe('the state line', () => {
  const states: PublishState['state'][] = ['none', 'waiting-approval', 'paused', 'queued', 'publishing', 'retrying', 'done', 'failed'];

  it('has a sentence for every state, in every language', () => {
    for (const t of Object.values(catalogues)) {
      for (const state of states) expect(stateLine({ state, why: 'x' }, t).text.length).toBeGreaterThan(5);
    }
  });

  it('lists what was not copied, with why, from reason codes (never the server text)', () => {
    const line = stateLine({ state: 'done', problems: { A2: 'refused' } }, en);
    expect(line.tone).toBe('warn');
    expect(line.details).toEqual([`A2: ${en.pubWhy('refused')}`]);
    expect(stateLine({ state: 'failed', why: 'setup' }, en).text).toContain(en.pubWhy('setup'));
    expect(stateLine({ state: 'failed', why: '/srv/data: permission denied' }, en).text).not.toContain('/srv');
    for (const t of Object.values(catalogues)) for (const code of ['setup', 'refused', 'unavailable', 'server', 'moderated']) expect(t.pubWhy(code).length).toBeGreaterThan(10);
  });
});

describe('More information, when the request is bound', () => {
  const http = { sink: { kind: 'http' as const, url: '/api' }, track: false };

  it('says where replies are copied and that GitHub keeps history; never "nothing to submit"', () => {
    const facts = aboutFacts({ request: http, reader: {}, serverUser: null, preview: false, group: false, publishTo: 'o/r' });
    for (const t of Object.values(catalogues)) {
      const lines = aboutLines(facts, t);
      expect(lines).toContain(t.aboutPublish('o/r'));
      expect(lines).not.toContain(t.aboutSent);
    }
    expect(en.aboutPublish('o/r')).toMatch(/o\/r.*history/s);
  });

  it('says nothing about GitHub when the request is not bound, or in preview', () => {
    expect(aboutLines(aboutFacts({ request: http, reader: {}, serverUser: null, preview: false, group: false }), en)).toContain(en.aboutSent);
    expect(aboutFacts({ request: http, reader: {}, serverUser: null, preview: true, group: false, publishTo: 'o/r' }).publishTo).toBeUndefined();
  });
});

describe('the sink submits after flushing, naming its last event', () => {
  afterEach(() => vi.unstubAllGlobals());

  const storage = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage;
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('flushes the outbox, then posts the answers with the id of the last event', async () => {
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.endsWith('/events')) return json(201, { saved: 'x' });
      return json(202, { state: 'queued', where: 'o/r' });
    });
    const sink = createHttpSink('/api', 'rq-1', () => undefined, { device: 'dev-1', outboxStorage: storage, delay: 10_000 });
    sink.push([{ type: 'answer', item: 'A1', answer: a('hi') } as any]);
    const got = await sink.submit({ A1: a('hi') }, 'Ana');
    expect(got).toEqual({ ok: true, state: { state: 'queued', where: 'o/r' } });
    expect(calls.map((c) => c.url)).toEqual(['/api/requests/rq-1/events', '/api/requests/rq-1/publish']);
    const sentEvent = calls[0]!.body.events[0].id;
    expect(calls[1]!.body).toMatchObject({ device: 'dev-1', name: 'Ana', lastEvent: sentEvent, answers: { A1: { comment: 'hi' } } });
    sink.dispose();
  });

  it('does not submit while events are still waiting (offline), and says why', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      throw new TypeError('offline');
    });
    const sink = createHttpSink('/api', 'rq-1', () => undefined, { device: 'dev-1', outboxStorage: storage, delay: 10_000 });
    sink.push([{ type: 'answer', item: 'A1', answer: a('hi') } as any]);
    const got = await sink.submit({ A1: a('hi') }, undefined);
    expect(got.ok).toBe(false);
    expect(got.ok === false && got.message).toBe(en.submitStillSending);
    expect(calls.every((u) => u.endsWith('/events'))).toBe(true);
    sink.dispose();
  });

  it('shows the server refusal as a sentence', async () => {
    vi.stubGlobal('fetch', async () => json(429, { detail: 'At most 12 submissions an hour' }));
    const sink = createHttpSink('/api', 'rq-1', () => undefined, { device: 'dev-1', outboxStorage: storage });
    const got = await sink.submit({}, undefined);
    expect(got).toEqual({ ok: false, status: 429, message: en.submitRefused('At most 12 submissions an hour') });
    sink.dispose();
  });
});
