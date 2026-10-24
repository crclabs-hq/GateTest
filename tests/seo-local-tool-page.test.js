// seo:* — a page that is a local command's own UI is not crawled. prisma
// apps/lsp-playground/index.html belongs to a package that is never published
// (`"private": true`) and whose deliverable is a command (`"bin":
// { "psl-playground": … }`, "Private dev playground: opens a PSL file in a
// browser Monaco editor"): the page is opened on localhost by that command,
// so meta description / <h1> identity checks have no search engine to serve.
// Controls: the same page in a private package WITHOUT a bin (a deployed
// app — every Next.js monorepo app is private), in a published package WITH
// a bin, and with no package.json at all keep firing. Accessibility is a
// different module and is not touched (the page's missing <main> stays).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SeoModule = require('../src/modules/seo');

async function seo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-seo-tool-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2));
    }
    const checks = [];
    await new SeoModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root, getModuleConfig() { return {}; }, get() { return null; } });
    return checks.filter((c) => !c.p && /^seo:(?:description|h1-missing):/.test(c.n) && (c.severity || 'error') === 'error').map((c) => c.n).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const PAGE = [
  '<!doctype html>',
  '<html lang="en">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
  '    <title>PSL Playground</title>',
  '  </head>',
  '  <body>',
  '    <div id="header">',
  '      <span>PSL Playground — live diagnostics from <code>prisma lsp</code></span>',
  '      <div class="actions"><button type="button" id="format-document">Format</button></div>',
  '    </div>',
  '    <div id="editor"></div>',
  '    <script type="module" src="/src/client/main.ts"></script>',
  '  </body>',
  '</html>',
].join('\n');
const FIRED = ['seo:description:apps/lsp-playground/index.html', 'seo:h1-missing:apps/lsp-playground/index.html'];

describe('seo — a local command\'s own page is not crawled', () => {
  it('NEGATIVE: a page in a private package whose deliverable is a bin (prisma apps/lsp-playground)', async () => {
    assert.deepStrictEqual(await seo({
      'apps/lsp-playground/package.json': { name: 'lsp-playground', private: true, bin: { 'psl-playground': './bin/psl-playground.mjs' } },
      'apps/lsp-playground/index.html': PAGE,
    }), []);
  });

  it('POSITIVE: the same page in a private package with NO bin (a deployed app) still fires', async () => {
    assert.deepStrictEqual(await seo({
      'apps/lsp-playground/package.json': { name: 'web', private: true, scripts: { build: 'vite build' } },
      'apps/lsp-playground/index.html': PAGE,
    }), FIRED);
  });

  it('POSITIVE: the same page in a PUBLISHED package with a bin still fires', async () => {
    assert.deepStrictEqual(await seo({
      'apps/lsp-playground/package.json': { name: 'docs-cli', bin: { docs: './bin/docs.mjs' } },
      'apps/lsp-playground/index.html': PAGE,
    }), FIRED);
  });

  it('POSITIVE: the same page with no package.json still fires', async () => {
    assert.deepStrictEqual(await seo({ 'apps/lsp-playground/index.html': PAGE }), FIRED);
  });
});
