/**
 * This browser's reader id when the link names none: a random id kept in this
 * origin's storage (no fingerprinting; see docs/design.md, "Identity"). Where
 * storage is refused (a private window, a sandbox), it lasts for this page load.
 *
 * The device id is also what the server reads a reader's own events back by, so it is a
 * bearer secret: whoever holds it can read and add to that reader's comments. The **resume
 * link** (`resumeLink`) carries it in the URL fragment (`#aqk=`, never sent to a server) so a
 * reader can continue on another device; opening it adopts the id for that one request on the
 * new browser (`takeResumeKey`, `adoptDevice`) and takes it out of the address bar.
 */
import { newId } from '../src/request';

const KEY = 'annoquest:device';
/** The fragment parameter a resume link carries the device id in. */
export const RESUME_PARAM = 'aqk';
const valid = (id: string | null | undefined): id is string => !!id && /^[A-Za-z0-9_-]{8,64}$/.test(id);

/** This browser's device id; with `scope` (a request id), the one adopted for that request from a resume link, if any. */
export function deviceId(storage: () => Storage = () => localStorage, { scope }: { scope?: string } = {}): string {
  try {
    const s = storage();
    const adopted = scope ? s.getItem(`${KEY}:${scope}`) : null;
    if (valid(adopted)) return adopted;
    const have = s.getItem(KEY);
    if (valid(have)) return have;
    const id = newId();
    s.setItem(KEY, id);
    return id;
  } catch {
    return (memo ??= newId());
  }
}
let memo: string | undefined;

/** Use `id` as this browser's device id for one request (`scope`), from now on. */
export function adoptDevice(id: string, scope: string, storage: () => Storage = () => localStorage): void {
  if (!valid(id)) return;
  try {
    storage().setItem(`${KEY}:${scope}`, id);
  } catch {
    memo = id; // storage refused: this page load only
  }
}

/** The reader key a device id stands for, when nothing else names the reader. */
export const deviceReader = (device: string) => `d-${device.slice(0, 12)}`;

/** The device id a resume link carries, taken out of the address bar (so it is not shared by accident). */
export function takeResumeKey(loc: Pick<Location, 'hash' | 'href'> = location, hist: Pick<History, 'replaceState'> | null = typeof history === 'undefined' ? null : history): string | null {
  const params = new URLSearchParams(loc.hash.slice(1));
  const key = params.get(RESUME_PARAM);
  if (key === null) return null;
  params.delete(RESUME_PARAM);
  const rest = params.toString();
  try {
    hist?.replaceState(null, '', `${loc.href.split('#')[0]}${rest ? `#${rest}` : ''}`);
  } catch {
    /* a sandboxed page may refuse: the key stays visible, nothing else changes */
  }
  return valid(key) ? key : null;
}

/** A link to this page that continues as this device on another one (keep it private: it is a key). */
export function resumeLink(href: string, device: string): string {
  const [base, hash = ''] = href.split('#') as [string, string?];
  const params = new URLSearchParams(hash);
  params.set(RESUME_PARAM, device);
  return `${base}#${params}`;
}
