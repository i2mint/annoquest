import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MoreInfo, aboutFacts, aboutLines } from '../viewer/about';
import { catalogues, en, fr } from '../viewer/i18n';

const http = { sink: { kind: 'http' as const, url: '/api' }, track: true };
const local = { sink: { kind: 'local' as const }, track: true };
const render = (facts: ReturnType<typeof aboutFacts>, t = en) => renderToStaticMarkup(createElement(MoreInfo, { facts, t }));

describe('More information', () => {
  const device = aboutFacts({ request: http, reader: {}, serverUser: null, preview: false, group: false });
  const named = aboutFacts({ request: http, reader: { id: 'ana' }, serverUser: null, preview: false, group: false });

  it('says a device-identified reader is per device, and a reader= link is not', () => {
    expect(device.recognised).toBe('device');
    expect(named.recognised).toBe('link');
    for (const t of Object.values(catalogues)) {
      const a = render(device, t);
      const b = render(named, t);
      const esc = (s: string) => renderToStaticMarkup(createElement('p', null, s)).slice(3, -4);
      expect(a).toContain(esc(t.aboutDevice));
      expect(b).not.toContain(esc(t.aboutDevice));
      expect(b).toContain(esc(t.aboutLink));
      expect(a).not.toContain(esc(t.aboutLink));
    }
  });

  it('opens on tap or click: a details element, closed, with its summary', () => {
    const html = render(device);
    expect(html).toMatch(/^<details class="more-info"><summary>More information<\/summary>/);
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  it('claims only what the request does', () => {
    const untracked = aboutFacts({ request: { ...http, track: false }, reader: {}, serverUser: null, preview: false, group: false });
    expect(aboutLines(device, en)).toContain(en.aboutTracked);
    expect(aboutLines(untracked, en)).not.toContain(en.aboutTracked);
    // In a review group the group sees it; otherwise only the sender.
    const grouped = aboutFacts({ request: http, reader: {}, serverUser: null, preview: false, group: true });
    expect(aboutLines(grouped, en)).toContain(en.groupHint);
    expect(aboutLines(grouped, en)).not.toContain(en.aboutOwnerOnly);
    expect(aboutLines(device, en)).toContain(en.aboutOwnerOnly);
    // Signed in: recognised by the account, on any device.
    const account = aboutFacts({ request: http, reader: {}, serverUser: 'a@b.test', preview: false, group: false });
    expect(aboutLines(account, fr)).toEqual(expect.arrayContaining([fr.aboutAccount]));
    expect(aboutLines(account, en)).not.toContain(en.aboutResume);
    // Nothing sent (a local sink, or the sender previewing): no claim of sending, recording or identity.
    for (const f of [
      aboutFacts({ request: local, reader: {}, serverUser: null, preview: false, group: false }),
      aboutFacts({ request: http, reader: {}, serverUser: 'me@x.test', preview: true, group: true }),
    ]) {
      expect(f.recognised).toBe('browser');
      expect(aboutLines(f, en)).toEqual([en.aboutLocal, en.aboutEdit]);
    }
  });
});
