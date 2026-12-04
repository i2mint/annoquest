/** Classic-script entry: include `highlight-on-hash.js` in a page and it opens on the passage the URL hash names. */
import { installHighlightOnHash } from './highlight';

if (typeof window !== 'undefined') installHighlightOnHash(window);
