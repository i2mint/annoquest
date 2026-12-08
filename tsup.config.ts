import { defineConfig } from 'tsup';

// approx-string-match is ESM-only; bundling it (1 KB) keeps the CJS build working.
export default defineConfig([
  {
    // `anchor` is its own entry so a page can take the anchoring core alone (no zod, no linkedom).
    entry: { index: 'src/index.ts', anchor: 'src/anchor.ts', highlight: 'src/highlight.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: false,
    noExternal: ['approx-string-match'],
  },
  {
    // Classic scripts for pages with no bundler (a sandboxed frame): `AQ` is the anchoring core, and
    // highlight-on-hash.js applies the URL hash on load. Self-contained, minified.
    entry: { 'anchor.iife': 'src/anchor.ts' },
    format: ['iife'],
    globalName: 'AQ',
    minify: true,
    clean: false,
    outExtension: () => ({ js: '.js' }),
  },
  {
    entry: { 'highlight-on-hash': 'src/highlight-on-hash.ts' },
    format: ['iife'],
    minify: true,
    clean: false,
    outExtension: () => ({ js: '.js' }),
  },
  {
    // The in-page agent: a page includes it so a viewer on another origin can annotate it over
    // postMessage, its scripts still running (viewer/agent.ts). Served by the viewer's host at a stable URL.
    entry: { agent: 'viewer/agent.ts' },
    format: ['iife'],
    minify: true,
    clean: false,
    outExtension: () => ({ js: '.js' }),
  },
  {
    entry: { cli: 'src/cli.ts' },
    format: ['esm'],
    platform: 'node',
    clean: false,
    noExternal: ['approx-string-match'],
  },
]);
