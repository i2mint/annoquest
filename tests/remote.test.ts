/**
 * The remote surface, end to end: an interactive page served sandboxed (`allow-scripts`, no
 * same-origin) from another origin, carrying the agent, framed by the viewer. Its scripts keep
 * running; its passages are highlighted; a comment made on it reaches the event log; a comment
 * whose passage the page then loses is listed as "couldn't place". Also: a page whose text is not
 * in the DOM, annotated through its hooks, and a page without an agent, shown through its fallback.
 * Runs the built viewer and agent (dist/viewer.html, dist/agent.js) in a real browser.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bakeRequest, createRequest } from '../src/index';
import type { Request } from '../src/spec';

const DIST = join(__dirname, '..', 'dist');
const haveBuild = existsSync(join(DIST, 'viewer.html')) && existsSync(join(DIST, 'agent.js'));

let viewerServer: Server;
let pageServer: Server;
let A = ''; // the viewer's origin (and the API's)
let B = ''; // the page's origin
let browser: Browser;
/** What the fake annoquest API was sent: event batches, per request. */
const logs = new Map<string, Array<{ device: string; events: Array<{ type: string; extra?: { comment: string; target: unknown } }> }>>();
const requests = new Map<string, Request>();

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const a = s.address();
  return `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
};
const body = (req: IncomingMessage) => new Promise<string>((r) => {
  let b = '';
  req.on('data', (c) => (b += c));
  req.on('end', () => r(b));
});

// An interactive page: its content is drawn by its script, a counter keeps ticking, and
// window.rerender(text) redraws it as a single-page app does.
const APP = (agent: boolean, viewer = A) => `<!doctype html><html lang="en"><head><title>Pilot plan</title></head><body>
<main id="app"></main><p>Ticks: <span id="tick">0</span></p>
<script>
window.rerender = (text) => {
  document.getElementById('app').innerHTML = '<section id="goals"><h2>Goals</h2><p>' + (text || 'We will ship the pilot to three sites in two weeks.') + '</p></section>';
};
window.rerender();
let n = 0; setInterval(() => (document.getElementById('tick').textContent = String(++n)), 50);
</script>
${agent ? `<script src="${A}/agent.js" data-viewer="${viewer}"></script>` : ''}
</body></html>`;

// A page whose content is drawn on a canvas: no text in the DOM; it anchors through its hooks.
const CANVAS = () => `<!doctype html><html><body><canvas id="c" width="300" height="100"></canvas>
<script>
window.__painted = [];
window.annotationHooks = {
  describe: () => ({ target: { selector: { type: 'FragmentSelector', value: 'xywh=10,10,80,30' } }, text: 'Box A' }),
  paint: (state) => { window.__painted.push(state); return { placed: state.extras.map((x) => x.id) }; },
  reveal: () => true,
};
</script>
<script src="${A}/agent.js"></script></body></html>`;

const SANDBOXED = 'sandbox allow-scripts';

// A busy page on the viewer's own origin (driven directly): a tall page, a ticker that never stops,
// and a link to a page on another site.
const SAME = () => `<!doctype html><html><head><title>Same</title></head><body>
<section id="goals"><h2>Goals</h2><p>We will ship the pilot to three sites in two weeks.</p></section>
<p>Ticks: <span id="tick">0</span></p><div style="height:4000px"></div>
<a id="away" href="${B}/plain.html">away</a>
<script>let n = 0; setInterval(() => (document.getElementById('tick').textContent = String(++n)), 50);</script>
</body></html>`;

// Another frame on the viewer's page, posting what an agent would: it is not the document's frame.
const FORGE = `<!doctype html><script>
setInterval(() => {
  parent.postMessage({ annoquest: 1, type: 'ready', page: { url: 'https://example.org/' }, capabilities: [] }, '*');
  parent.postMessage({ annoquest: 1, type: 'selection', selection: { target: { quote: { exact: 'forged' } }, text: 'forged' } }, '*');
}, 50);
</script>`;

const req = (id: string, url: string, agent: { fallback?: string }, items = true): Request =>
  createRequest({
    id,
    title: 'Remote surface test',
    documents: [{ id: 'app', source: { kind: 'url', url, agent } }],
    items: items ? [{ id: 'ship', prompt: 'Realistic?', priority: 'must', target: { section: 'goals', quote: { exact: 'ship the pilot to three sites' } } }] : [],
    allowExtra: true,
    sink: { kind: 'http', url: `${A}/api` },
  });

beforeAll(async () => {
  if (!haveBuild) return;
  viewerServer = createServer(async (rq, res) => {
    const url = new URL(rq.url ?? '/', A);
    const json = (v: unknown, status = 200) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(v));
    };
    if (url.pathname === '/agent.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(readFileSync(join(DIST, 'agent.js')));
    }
    const m = url.pathname.match(/^\/v\/([\w-]+)\.html$/);
    if (m) {
      res.setHeader('content-type', 'text/html');
      return res.end(bakeRequest(requests.get(m[1]!)!, readFileSync(join(DIST, 'viewer.html'), 'utf8')));
    }
    if (url.pathname === '/same.html') {
      res.setHeader('content-type', 'text/html');
      return res.end(SAME());
    }
    if (url.pathname === '/same-canvas.html') {
      res.setHeader('content-type', 'text/html');
      return res.end(CANVAS().replace(/<script src="[^"]*agent\.js"><\/script>/, ''));
    }
    if (url.pathname === '/fallback.html') {
      res.setHeader('content-type', 'text/html');
      return res.end('<!doctype html><body><section id="goals"><p>We will ship the pilot to three sites in two weeks.</p></section></body>');
    }
    if (url.pathname === '/api/whoami') return json({ user: null });
    const r = url.pathname.match(/^\/api\/requests\/([\w-]+)(\/events(\/mine)?)?$/);
    if (r) {
      const id = r[1]!;
      if (!r[2]) return rq.method === 'PUT' ? (await body(rq), json({ id }, 201)) : json(requests.get(id));
      if (r[3]) return json({ batches: (logs.get(id) ?? []).filter((b) => b.device === url.searchParams.get('device')) });
      const batch = JSON.parse(await body(rq));
      logs.set(id, [...(logs.get(id) ?? []), batch]);
      return json({ saved: true });
    }
    res.statusCode = 404;
    res.end();
  });
  A = await listen(viewerServer);
  pageServer = createServer((rq, res) => {
    const path = (rq.url ?? '').split('?')[0];
    const page =
      path === '/app.html'
        ? APP(true)
        : path === '/plain.html'
          ? APP(false)
          : path === '/wrong.html'
            ? APP(true, 'https://example.org')
            : path === '/canvas.html'
              ? CANVAS()
              : path === '/forge.html'
                ? FORGE
                : null;
    res.statusCode = page ? 200 : 404;
    res.setHeader('content-type', 'text/html');
    // Served sandboxed, as a share page is: scripts run, in an opaque origin.
    res.setHeader('content-security-policy', SANDBOXED);
    res.end(page ?? '');
  });
  B = await listen(pageServer);
  requests.set('remote-app', req('remote-app', `${B}/app.html`, {}));
  requests.set('remote-canvas', req('remote-canvas', `${B}/canvas.html`, {}, false));
  requests.set('remote-none', req('remote-none', `${B}/plain.html`, { fallback: `${A}/fallback.html` }));
  requests.set('remote-wrong', req('remote-wrong', `${B}/wrong.html`, { fallback: `${A}/fallback.html` }));
  const same = (id: string, path: string, items = true) =>
    requests.set(id, { ...req(id, `${A}${path}`, {}, items), documents: [{ id: 'app', source: { kind: 'url', url: `${A}${path}`, scripts: true } }] } as Request);
  same('same-busy', '/same.html');
  same('own-canvas', '/same-canvas.html', false);
  browser = await chromium.launch({ args: ['--mute-audio'] });
}, 60000);

afterAll(async () => {
  await browser?.close();
  for (const s of [viewerServer, pageServer]) await new Promise((r) => (s ? s.close(r) : r(undefined)));
});

const pageFrame = (page: Page, path: string) => page.frames().find((f) => f.url().includes(path));
async function frameOf(page: Page, path: string): Promise<Frame> {
  for (let i = 0; i < 100 && !pageFrame(page, path); i++) await page.waitForTimeout(100);
  return pageFrame(page, path)!;
}
const highlight = (f: Frame, name: string) =>
  f.evaluate((n) => {
    const reg = (window as unknown as { CSS: { highlights: Map<string, Set<Range>> } }).CSS.highlights;
    return [...(reg.get(n) ?? [])].map((r) => r.toString());
  }, name);
const extrasLogged = (id: string) => (logs.get(id) ?? []).flatMap((b) => b.events).filter((e) => e.type === 'extra');

describe.skipIf(!haveBuild)('a sandboxed page on another origin, through its agent', () => {
  it('keeps its scripts running, is highlighted and commented, and the comment reaches the event log', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${A}/v/remote-app.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    const f = await frameOf(page, '/app.html');
    expect(await f.evaluate(() => self.origin)).toBe('null');
    // The guide finds the passage through the agent: the current highlight is painted in the page.
    await expect.poll(() => highlight(f, 'aq-current'), { timeout: 10000 }).toEqual(['ship the pilot to three sites']);
    await expect.poll(() => page.locator('.card blockquote').textContent()).toContain('ship the pilot to three sites');
    expect(await page.locator('.doc-detached').count()).toBe(0);
    // Its own scripts are still running.
    const t1 = Number(await f.locator('#tick').textContent());
    await page.waitForTimeout(300);
    expect(Number(await f.locator('#tick').textContent())).toBeGreaterThan(t1);

    // The reader selects a passage in the page and comments on it.
    await f.evaluate(() => {
      const text = document.querySelector('#goals p')!.firstChild!;
      const r = document.createRange();
      r.setStart(text, text.textContent!.indexOf('two weeks'));
      r.setEnd(text, text.textContent!.indexOf('two weeks') + 'two weeks'.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
    });
    await page.getByRole('button', { name: 'Comment on this' }).click();
    await page.locator('.selection textarea').fill('Too tight.');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => extrasLogged('remote-app').map((e) => e.extra?.comment), { timeout: 15000 }).toContain('Too tight.');
    const logged = extrasLogged('remote-app').find((e) => e.extra?.comment === 'Too tight.')!;
    expect(logged.extra!.target).toMatchObject({ quote: { exact: 'two weeks' }, section: 'goals' });
    // The comment is painted in the page.
    await expect.poll(() => highlight(f, 'aq-extra')).toEqual(['two weeks']);

    // The page re-renders without that passage: the comment is not dropped, it is listed as unplaced.
    await f.evaluate(() => (window as unknown as { rerender: (t: string) => void }).rerender('We will ship the pilot to three sites soon.'));
    await expect.poll(() => page.locator('.unplaced').textContent(), { timeout: 10000 }).toContain('Too tight.');
    // Listed once, and still editable there.
    expect(await page.locator('section.comments:not(.unplaced)').count()).toBe(0);
    expect(await page.locator('.unplaced').getByRole('button', { name: 'edit' }).count()).toBe(1);
    expect(await page.locator('.keep').textContent()).toContain('Download my comments');
    expect(errors).toEqual([]);
    await page.close();
  }, 60000);

  it('annotates a page whose text is not in the DOM through its hooks', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/remote-canvas.html`);
    const f = await frameOf(page, '/canvas.html');
    await page.waitForTimeout(500);
    await f.evaluate(() => dispatchEvent(new Event('annoquest:selectionchange')));
    await page.getByRole('button', { name: 'Comment on this' }).click({ timeout: 10000 });
    await page.locator('.selection textarea').fill('Box A is mislabelled.');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => extrasLogged('remote-canvas').map((e) => e.extra?.target), { timeout: 15000 }).toContainEqual({ selector: { type: 'FragmentSelector', value: 'xywh=10,10,80,30' } });
    // The page's hooks were asked to paint it, and placed it: nothing is listed as unplaced.
    await expect.poll(() => f.evaluate(() => (window as unknown as { __painted: Array<{ extras: unknown[] }> }).__painted.some((s) => s.extras.length === 1))).toBe(true);
    expect(await page.locator('.unplaced').count()).toBe(0);
    await page.close();
  }, 60000);

  it('takes messages only from the document frame', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/remote-app.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    await frameOf(page, '/app.html');
    await page.evaluate((src) => {
      const f = document.createElement('iframe');
      f.src = src;
      document.body.append(f);
    }, `${B}/forge.html`);
    await page.waitForTimeout(1500);
    expect(await page.locator('.selection').count()).toBe(0);
    await page.close();
  }, 60000);

  it('falls back when the agent refuses this viewer (data-viewer names another)', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/remote-wrong.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await expect.poll(() => page.evaluate(() => document.querySelector('iframe')!.getAttribute('src')), { timeout: 10000 }).toBe(`${A}/fallback.html`);
    await page.close();
  }, 60000);

  it('shows the fallback when the page has no agent', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/remote-none.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    // No hello within the wait: the frame shows the fallback (same origin here), driven directly.
    await expect.poll(() => page.evaluate(() => document.querySelector('iframe')!.getAttribute('src')), { timeout: 10000 }).toBe(`${A}/fallback.html`);
    await expect
      .poll(() => page.evaluate(() => [...((document.querySelector('iframe')!.contentWindow as unknown as { CSS: { highlights: Map<string, Set<Range>> } }).CSS.highlights.get('aq-current') ?? [])].map((r) => r.toString())), { timeout: 10000 })
      .toEqual(['ship the pilot to three sites']);
    await page.close();
  }, 60000);
});

describe.skipIf(!haveBuild)('leaving the document, busy pages, hooks on the viewer\'s origin', () => {
  it('keeps working when a page on its own origin follows a link to another site', async () => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${A}/v/same-busy.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    const f = await frameOf(page, '/same.html');
    await f.click('#away');
    // Repaint while the viewer waits for an agent there (it has none): nothing may paint into the old page.
    await page.locator('.card textarea').first().fill('A note while it loads.');
    await page.waitForTimeout(3500);
    expect(await page.evaluate(() => document.getElementById('root')?.childElementCount ?? 0)).toBeGreaterThan(0);
    await expect.poll(() => page.locator('.doc-detached').count(), { timeout: 5000 }).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 60000);

  it('does not scroll the reader back on a page that keeps changing', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/same-busy.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    const f = await frameOf(page, '/same.html');
    await expect.poll(() => highlight(f, 'aq-current'), { timeout: 10000 }).toEqual(['ship the pilot to three sites']);
    await page.waitForTimeout(2500); // the first reveal has settled
    await f.evaluate(() => scrollTo(0, 2500));
    await page.waitForTimeout(2500); // the ticker forces a re-read every second
    expect(await f.evaluate(() => scrollY)).toBeGreaterThan(2000);
    await page.close();
  }, 60000);

  it('uses the hooks of a page on its own origin', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/own-canvas.html`);
    const f = await frameOf(page, '/same-canvas.html');
    await page.waitForTimeout(500);
    await f.evaluate(() => dispatchEvent(new Event('annoquest:selectionchange')));
    await page.getByRole('button', { name: 'Comment on this' }).click({ timeout: 10000 });
    await page.locator('.selection textarea').fill('Box A again.');
    await page.getByRole('button', { name: 'Save comment' }).click();
    await expect.poll(() => f.evaluate(() => (window as unknown as { __painted: Array<{ extras: unknown[] }> }).__painted.some((s) => s.extras.length === 1)), { timeout: 10000 }).toBe(true);
    expect(await page.locator('.unplaced').count()).toBe(0);
    await page.close();
  }, 60000);

  it('detaches when a page with an agent goes to a page without one', async () => {
    const page = await browser.newPage();
    await page.goto(`${A}/v/remote-app.html`);
    await page.waitForSelector('button.primary', { timeout: 15000 });
    await page.click('button.primary');
    const f = await frameOf(page, '/app.html');
    await expect.poll(() => highlight(f, 'aq-current'), { timeout: 10000 }).toEqual(['ship the pilot to three sites']);
    await f.evaluate((u) => (location.href = u), `${B}/plain.html`);
    await expect.poll(() => page.locator('.doc-detached').count(), { timeout: 10000 }).toBeGreaterThan(0);
    await page.close();
  }, 60000);

  it('asks before continuing another device\'s comments from a resume link, and can go back', async () => {
    const page = await browser.newPage();
    const key = 'resumeKey0123456789';
    await page.goto(`${A}/v/remote-app.html#aqk=${key}`);
    await page.waitForSelector('.resume-offer', { timeout: 15000 });
    expect(page.url()).not.toContain('aqk=');
    const adopted = () => page.evaluate(() => localStorage.getItem('annoquest:device:remote-app'));
    // No: nothing changes.
    await page.getByRole('button', { name: /No, keep/ }).click();
    expect(await page.locator('.resume-offer').count()).toBe(0);
    expect(await adopted()).toBeNull();
    // Yes: this request continues as that device, and the panel says so, with a way back.
    await page.goto('about:blank');
    await page.goto(`${A}/v/remote-app.html#aqk=${key}`);
    await page.getByRole('button', { name: 'Continue them here' }).click();
    await expect.poll(adopted, { timeout: 10000 }).toBe(key);
    await page.getByRole('button', { name: /Go back/ }).click({ timeout: 10000 });
    await expect.poll(adopted, { timeout: 10000 }).toBeNull();
    await page.close();
  }, 60000);
});
