/**
 * "More information": what the viewer does with what the reader writes, said from the
 * request's settings and how this reader is recognised, never from a fixed text. So the
 * panel cannot claim a behaviour the request does not have (pages recorded only when the
 * request tracks them; "a new reader on another device" only when the reader is this
 * browser's device id; "the group sees it" only in a review group).
 *
 * `aboutFacts` reads the facts off the viewer's state, `aboutLines` turns them into the
 * reader's language, and `MoreInfo` shows them behind a disclosure that opens on tap or
 * click (a native `<details>`, so it needs no hover and works with a keyboard).
 */
import type { Reader, Request } from '../src/spec';
import type { Messages } from './i18n';

/** How the reader is recognised: by their sign-in, by a link naming them (`reader=`), by this browser's device id, or not at all (nothing is sent). */
export type Recognised = 'account' | 'link' | 'device' | 'browser';

export interface AboutFacts {
  /** What the reader writes is sent to a server as they write it. */
  sends: boolean;
  /** Which pages the reader opens, and for how long, is recorded (and sent). */
  tracks: boolean;
  recognised: Recognised;
  /** In a review group: every member sees every comment. */
  group: boolean;
  /** Where Submit copies the reader's replies (a publish target the sender bound), when it does. */
  publishTo?: string;
}

/**
 * The facts for this reader, from the same values `main.tsx` decides identity with:
 * a server-asserted user is an account; else a reader the link names (or a listed one it
 * matched) is that name; else, with a server, this browser's device id.
 */
export function aboutFacts({
  request,
  reader,
  serverUser,
  preview,
  group,
  publishTo,
}: {
  request: Pick<Request, 'sink' | 'track'>;
  reader: Partial<Pick<Reader, 'id'>>;
  serverUser: string | null;
  preview: boolean;
  group: boolean;
  publishTo?: string | null;
}): AboutFacts {
  const sends = request.sink.kind === 'http' && !preview;
  const recognised: Recognised = !sends ? 'browser' : serverUser ? 'account' : reader.id ? 'link' : 'device';
  return { sends, tracks: sends && !!request.track, recognised, group: sends && group, ...(sends && publishTo ? { publishTo } : {}) };
}

/** The panel's sentences, in order: what is sent (and, with Submit, where it is copied), what is recorded, coming back, who you are here, who sees it. */
export function aboutLines(f: AboutFacts, t: Messages): string[] {
  if (!f.sends) return [t.aboutLocal, t.aboutEdit];
  const lines = f.publishTo ? [t.aboutSaved, t.aboutPublish(f.publishTo)] : [t.aboutSent];
  if (f.tracks) lines.push(t.aboutTracked);
  lines.push(t.aboutEdit);
  if (f.recognised === 'account') lines.push(t.aboutAccount);
  if (f.recognised === 'link') lines.push(t.aboutLink, t.aboutResume);
  if (f.recognised === 'device') lines.push(t.aboutDevice, t.aboutResume);
  lines.push(f.group ? t.groupHint : t.aboutOwnerOnly);
  return lines;
}

/** "More information", closed until the reader opens it. */
export function MoreInfo({ facts, t }: { facts: AboutFacts; t: Messages }) {
  return (
    <details className="more-info">
      <summary>{t.moreInfo}</summary>
      {aboutLines(facts, t).map((line, i) => (
        <p key={i}>{line}</p>
      ))}
    </details>
  );
}
