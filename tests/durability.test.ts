/**
 * The remote surface's protocol and the reader's protections against losing comments:
 * message checking (both directions), the remote surface on a fake peer, the resume link's
 * device key, "download my comments" as Markdown, and content links for pages with an agent.
 */
import { describe, expect, it } from 'vitest';
import { contentLink, contentRequest, createRequest, readerMarkdown } from '../src/index';
import { Responses } from '../src/spec';
import { adoptDevice, deviceId, resumeLink, takeResumeKey } from '../viewer/device';
import { PROTOCOL, readFromAgent, readTarget, readToAgent, wrap } from '../viewer/protocol';
import { remoteSurface, type SurfaceEvents } from '../viewer/surface';

/** A Storage on a Map. */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

describe('protocol: messages are checked, both ways', () => {
  it('accepts well-formed messages and drops unknown fields', () => {
    expect(readFromAgent(wrap({ type: 'hello', protocol: PROTOCOL, capabilities: ['dom'] }))).toEqual({ type: 'hello', protocol: PROTOCOL, capabilities: ['dom'] });
    const sel = readFromAgent({ annoquest: PROTOCOL, type: 'selection', selection: { target: { quote: { exact: 'two weeks', evil: 1 }, x: 2 }, text: 'two weeks' } });
    expect(sel).toEqual({ type: 'selection', selection: { target: { quote: { exact: 'two weeks' } }, text: 'two weeks' } });
    expect(readToAgent(wrap({ type: 'paint', state: { items: [{ id: 'a', target: { section: 's' } }], done: [], extras: [] } }))).toMatchObject({ type: 'paint' });
  });

  it('rejects other scripts\' messages, other versions, wrong shapes and oversized fields', () => {
    expect(readFromAgent({ type: 'hello', protocol: 1, capabilities: [] })).toBeNull(); // not ours
    expect(readFromAgent({ annoquest: 2, type: 'hello', protocol: 2, capabilities: [] })).toBeNull();
    expect(readFromAgent({ annoquest: PROTOCOL, type: 'eval', code: '1' })).toBeNull();
    expect(readFromAgent({ annoquest: PROTOCOL, type: 'page', page: { url: 'x'.repeat(5000) } })).toBeNull();
    // A bad placement entry is dropped, the rest kept.
    expect(readFromAgent({ annoquest: PROTOCOL, type: 'placement', anchors: { a: { how: 'everywhere' }, b: { how: 'exact' } }, unplaced: ['x', 7] })).toEqual({ type: 'placement', anchors: { b: { how: 'exact' } }, unplaced: ['x'] });
    expect(readFromAgent({ annoquest: PROTOCOL, type: 'activity', depth: 7 })).toBeNull();
    expect(readToAgent({ annoquest: PROTOCOL, type: 'paint', state: { items: 'all', done: [], extras: [] } })).toBeNull();
    expect(readTarget({ quote: { exact: '' } })).toBeNull();
    expect(readTarget({ selector: { type: 'XPathSelector', value: '/x' } })).toBeNull();
    expect(readTarget({ selector: { type: 'FragmentSelector', value: 'page=3' } })).toEqual({ selector: { type: 'FragmentSelector', value: 'page=3' } });
    expect(readTarget({})).toBeNull();
  });
});

describe('remote surface', () => {
  const setup = () => {
    const sent: unknown[] = [];
    const seen: Record<string, unknown[]> = { selection: [], pick: [], page: [], change: [] };
    const events: SurfaceEvents = {
      onSelection: (s) => seen.selection!.push(s),
      onPick: (h) => seen.pick!.push(h),
      onPage: (p) => seen.page!.push(p),
      onChange: () => seen.change!.push(1),
    };
    const s = remoteSurface({ post: (m) => sent.push(m) }, events);
    return { s, sent, seen };
  };

  it('sends nothing until the agent is ready, then paints and keeps its placements', () => {
    const { s, sent, seen } = setup();
    const state = { items: [{ id: 'ship', target: { quote: { exact: 'ship' } } }], done: [], extras: [] };
    s.paint(state);
    s.receive(wrap({ type: 'hello', protocol: PROTOCOL, capabilities: [] }));
    expect(sent).toEqual([wrap({ type: 'connect', protocol: PROTOCOL })]);
    s.receive(wrap({ type: 'ready', page: { url: 'https://example.org/a', title: 'A' }, capabilities: [] }));
    expect(seen.page).toEqual([{ url: 'https://example.org/a', title: 'A' }]);
    s.paint(state); // the guide paints for the page it was told of
    expect(sent.at(-1)).toEqual(wrap({ type: 'paint', state }));
    expect(s.anchor({ id: 'ship' })).toBeNull();
    s.receive(wrap({ type: 'placement', anchors: { ship: { how: 'exact', passage: 'ship' } }, unplaced: ['x1'] }));
    expect(s.anchor({ id: 'ship' })).toEqual({ how: 'exact', passage: 'ship' });
    expect(s.unplaced()).toEqual(['x1']);
  });

  it('paints a reloaded page again, but sends another page nothing until the guide paints it', () => {
    const { s, sent } = setup();
    const state = { items: [{ id: 'ship' }], done: [], extras: [{ id: 'x1', target: { quote: { exact: 'two weeks' } } }] };
    s.receive(wrap({ type: 'ready', page: { url: 'https://example.org/a' }, capabilities: [] }));
    s.paint(state);
    s.receive(wrap({ type: 'placement', anchors: { ship: { how: 'exact' } }, unplaced: [] }));
    // Reloaded: same page, painted again.
    s.receive(wrap({ type: 'hello', protocol: PROTOCOL, capabilities: [] }));
    s.receive(wrap({ type: 'ready', page: { url: 'https://example.org/a#top' }, capabilities: [] }));
    expect(sent.at(-1)).toEqual(wrap({ type: 'paint', state }));
    // Another page: the old state and placements are dropped, nothing is sent to it.
    const before = sent.length;
    s.receive(wrap({ type: 'hello', protocol: PROTOCOL, capabilities: [] }));
    s.receive(wrap({ type: 'ready', page: { url: 'https://example.org/b' }, capabilities: [] }));
    expect(sent.slice(before)).toEqual([wrap({ type: 'connect', protocol: PROTOCOL })]);
    expect(s.anchor({ id: 'ship' })).toBeNull();
    // Messages from an agent that is not ready are ignored.
    s.receive(wrap({ type: 'hello', protocol: PROTOCOL, capabilities: [] }));
    s.receive(wrap({ type: 'selection', selection: { target: { quote: { exact: 'x' } }, text: 'x' } }));
  });

  it('holds a reveal until connected and painted, and ignores junk', () => {
    const { s, sent, seen } = setup();
    s.reveal({ id: 'ship' });
    expect(sent).toEqual([]);
    s.receive(wrap({ type: 'ready', page: { url: 'https://example.org/a' }, capabilities: [] }));
    s.paint({ items: [{ id: 'ship' }], done: [], extras: [] });
    expect(sent.at(-1)).toEqual(wrap({ type: 'reveal', item: 'ship' }));
    s.receive({ annoquest: PROTOCOL, type: 'selection', selection: { target: 'nope', text: 'x' } });
    s.receive('hello');
    expect(seen.selection).toEqual([]);
  });
});

describe('resume link: continue on another device', () => {
  it('carries the device key in the fragment, keeps other fragment params, and is taken out of the address bar', () => {
    const link = resumeLink('https://example.org/annoquest/?content=x#r=abc', 'dev_1234567890');
    expect(link).toBe('https://example.org/annoquest/?content=x#r=abc&aqk=dev_1234567890');
    const replaced: string[] = [];
    const key = takeResumeKey({ hash: '#r=abc&aqk=dev_1234567890', href: link }, { replaceState: (_d: unknown, _t: string, url?: string | URL | null) => void replaced.push(String(url)) });
    expect(key).toBe('dev_1234567890');
    expect(replaced).toEqual(['https://example.org/annoquest/?content=x#r=abc']);
    expect(takeResumeKey({ hash: '#aqk=bad key!', href: 'https://e/#aqk=bad key!' }, null)).toBeNull();
    expect(takeResumeKey({ hash: '', href: 'https://e/' }, null)).toBeNull();
  });

  it('adopts the key for that one request only', () => {
    const storage = memoryStorage();
    const own = deviceId(() => storage);
    adoptDevice('resumed_device_1', 'req-1', () => storage);
    expect(deviceId(() => storage, { scope: 'req-1' })).toBe('resumed_device_1');
    expect(deviceId(() => storage, { scope: 'req-2' })).toBe(own);
    expect(deviceId(() => storage)).toBe(own);
  });
});

describe('download my comments', () => {
  const request = createRequest({
    id: 'keep-0001',
    title: 'Pilot plan',
    documents: [{ id: 'd', title: 'Plan', source: { kind: 'url', url: 'https://example.org/plan' } }],
    items: [{ id: 'ship', title: 'Ship date', prompt: 'Realistic?', priority: 'must', target: { quote: { exact: 'ship' } } }],
    allowExtra: true,
  });
  const r = Responses.parse({
    request: request.id,
    reader: { name: 'Sam' },
    updatedAt: '2026-12-08T10:00:00Z',
    answers: { ship: { value: 'discuss', comment: 'Tight', at: '2026-12-08T09:00:00Z', rev: 1 } },
    extras: [
      { id: 'x1', doc: 'd', target: { quote: { exact: 'two weeks' } }, comment: 'Too tight.', at: '2026-12-08T09:01:00Z' },
      { id: 'x2', doc: 'd', target: { selector: { type: 'FragmentSelector', value: 'page=3' } }, comment: 'Figure 2 is wrong.', at: '2026-12-08T09:02:00Z' },
      { id: 'x3', doc: 'd', target: { quote: { exact: 'two weeks' } }, comment: 'Agreed.', parent: 'x1', at: '2026-12-08T09:03:00Z' },
    ],
  });

  it('keeps every comment with its passage, marks the unplaced, and lists the answers', () => {
    const md = readerMarkdown(request, r, { unplaced: ['x1'] });
    expect(md).toContain('# Pilot plan: my comments');
    expect(md).toContain('Sam · saved 2026-12-08T10:00:00Z');
    expect(md).toContain('## Plan');
    expect(md).toContain('> two weeks\n\nToo tight.\n\n*(could not be placed on the current version of the page)*');
    expect(md).toContain('> (FragmentSelector: page=3)\n\nFigure 2 is wrong.');
    expect(md).toContain('**Reply:** Agreed.');
    expect(md).toMatch(/- \*\*Ship date\*\*: .+ — Tight/);
  });
});

describe('content links for pages that carry the agent', () => {
  it('asks for the agent in the link, and frames the page itself with the proxy as fallback', async () => {
    expect(contentLink('https://v.example/annoquest/', 'https://share.example/d/1', 'tok', { agent: true })).toBe(
      'https://v.example/annoquest/?content=https%3A%2F%2Fshare.example%2Fd%2F1&t=tok&agent=1',
    );
    const withAgent = await contentRequest({ url: 'https://share.example/d/1', token: 'tok', api: '/api/annoquest', viewer: 'https://v.example/annoquest/', agent: true });
    expect(withAgent.documents[0]!.source).toEqual({ kind: 'url', url: 'https://share.example/d/1', agent: { fallback: '/api/annoquest/proxy?u=https%3A%2F%2Fshare.example%2Fd%2F1&t=tok' } });
    const without = await contentRequest({ url: 'https://share.example/d/1', token: 'tok', api: '/api/annoquest', viewer: 'https://v.example/annoquest/' });
    expect(without.documents[0]!.source).toEqual({ kind: 'url', url: '/api/annoquest/proxy?u=https%3A%2F%2Fshare.example%2Fd%2F1&t=tok' });
    // Same request either way: every reader of the page lands in one request.
    expect(withAgent.id).toBe(without.id);
    // A page on the viewer's own origin is reached directly, agent or not.
    const own = await contentRequest({ url: 'https://v.example/doc', token: 'tok', api: '/api', viewer: 'https://v.example/annoquest/', agent: true });
    expect(own.documents[0]!.source).toEqual({ kind: 'url', url: 'https://v.example/doc', scripts: true });
  });
});
