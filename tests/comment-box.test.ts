/**
 * Writing a comment on a passage: the box keeps its passage and its text whatever is clicked or
 * selected in the page meanwhile. Runs the built viewer (dist/viewer.html).
 */
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bakeRequest, createRequest } from '../src/index';

const VIEWER = join(__dirname, '..', 'dist', 'viewer.html');
const haveViewer = existsSync(VIEWER);
const DOC = '<!doctype html><html><body><p id="a">The first passage of the page.</p><p id="b">Another passage, further down.</p></body></html>';

let server: Server;
let base = '';
let browser: Browser;

beforeAll(async () => {
  if (!haveViewer) return;
  const request = createRequest({ id: 'comment-box', title: 'Comment box', readers: [{ id: 'sam' }], documents: [{ id: 'doc', source: { kind: 'url', url: 'doc.html' } }], items: [], allowExtra: true });
  const pages: Record<string, string> = { '/r.html': bakeRequest(request, readFileSync(VIEWER, 'utf8')), '/doc.html': DOC };
  server = createServer((req, res) => {
    const body = pages[(req.url ?? '').split('?')[0]!];
    res.statusCode = body ? 200 : 404;
    res.setHeader('content-type', 'text/html');
    res.end(body ?? '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  browser = await chromium.launch();
}, 60000);

afterAll(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
});

/** Select the paragraph `id` in the document (none: empty the selection, as a click in the page does). */
const selectIn = (page: Page, id?: string) =>
  page.evaluate((id) => {
    const win = document.querySelector('iframe')!.contentWindow!;
    const s = win.getSelection()!;
    s.removeAllRanges();
    if (id) s.selectAllChildren(win.document.getElementById(id)!);
  }, id);

const box = (page: Page) => page.locator('.selection');

describe.skipIf(!haveViewer)('the box of a new comment', () => {
  it('follows the selection until it is opened, then keeps its passage and text until it is saved', async () => {
    const page = await browser.newPage();
    await page.goto(`${base}/r.html`);
    await page.frameLocator('iframe').locator('#a').waitFor();
    await selectIn(page, 'a');
    await expect.poll(() => box(page).textContent()).toContain('The first passage');
    await selectIn(page);
    await expect.poll(() => box(page).count()).toBe(0);

    await selectIn(page, 'a');
    await box(page).getByRole('button').click();
    await selectIn(page); // before a word is typed
    await box(page).locator('textarea').fill('half a thought');
    await selectIn(page);
    await selectIn(page, 'b');
    await page.waitForTimeout(100); // selectionchange is delivered later: give a wrong answer time to show
    expect(await box(page).textContent()).toContain('The first passage');
    expect(await box(page).locator('textarea').inputValue()).toBe('half a thought');

    // Saved: what was selected meanwhile is still selected in the page, and is offered, with an empty box.
    await box(page).locator('button.primary').click();
    await expect.poll(() => box(page).textContent()).toContain('Another passage');
    expect(await box(page).locator('textarea').count()).toBe(0);
    await box(page).getByRole('button').click();
    expect(await box(page).locator('textarea').inputValue()).toBe('');
    // The same when it is cancelled, and nothing is offered when nothing is selected any more.
    await selectIn(page, 'a');
    await page.waitForTimeout(100);
    await box(page).locator('button:not(.primary)').click();
    await expect.poll(() => box(page).textContent()).toContain('The first passage');
    await box(page).getByRole('button').click();
    await selectIn(page);
    await page.waitForTimeout(100);
    await box(page).locator('button:not(.primary)').click();
    await expect.poll(() => box(page).count()).toBe(0);
    await page.close();
  }, 60000);

  it('opens empty again after a comment kept from before a reload was saved', async () => {
    const page = await browser.newPage();
    page.on('dialog', (d) => void d.accept());
    await page.goto(`${base}/r.html`);
    await page.frameLocator('iframe').locator('#a').waitFor();
    await selectIn(page, 'a');
    await box(page).getByRole('button').click();
    await box(page).locator('textarea').fill('kept over a reload');
    await page.waitForTimeout(600); // a draft is written after a pause
    await page.reload();
    await expect.poll(() => box(page).locator('textarea').inputValue()).toBe('kept over a reload');
    await box(page).locator('button.primary').click();
    await expect.poll(() => box(page).count()).toBe(0);

    await page.frameLocator('iframe').locator('#b').waitFor();
    await selectIn(page, 'b');
    await expect.poll(() => box(page).locator('textarea').count()).toBe(0);
    await box(page).getByRole('button').click();
    expect(await box(page).locator('textarea').inputValue()).toBe('');
    await page.close();
  }, 60000);
});
