/**
 * Classic-script entry: include `highlight-on-hash.js` in a page and it opens on the passage the URL hash names.
 * Options come from data attributes on the script tag: `data-bare-id="false"` stops a bare `#id` being tinted.
 */
import { installHighlightOnHash } from './highlight';

if (typeof window !== 'undefined') {
  const tag = document.currentScript as HTMLScriptElement | null;
  installHighlightOnHash(window, { bareId: tag?.dataset.bareId !== 'false' });
}
