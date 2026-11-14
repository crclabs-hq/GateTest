'use strict';

// Head-tag structure: the default share image comes from one helper, public
// pages carry a canonical, and pages that are not working features are noindex.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const saved = {};
let schema;

before(() => {
  installTsRequire();
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
  schema = require(path.join(APP, 'lib', 'seo', 'schema.ts'));
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

describe('withDefaultOgImage', () => {
  it('adds the site image to an openGraph block that has none, and to twitter', () => {
    const m = schema.withDefaultOgImage({ title: 't', openGraph: { title: 't' }, twitter: { card: 'summary_large_image' } });
    assert.deepEqual(m.openGraph.images, [{ url: schema.SITE.ogImage }]);
    assert.deepEqual(m.twitter.images, [schema.SITE.ogImage]);
  });
  it('creates openGraph when the page had none', () => {
    assert.deepEqual(schema.withDefaultOgImage({ title: 't' }).openGraph.images, [{ url: schema.SITE.ogImage }]);
  });
  it('control: a page that chose its own image keeps it', () => {
    const m = schema.withDefaultOgImage({ openGraph: { images: [{ url: 'https://x.test/a.png' }] } });
    assert.deepEqual(m.openGraph.images, [{ url: 'https://x.test/a.png' }]);
  });
  it('the image URL is on the configured origin', () => {
    assert.ok(schema.SITE.ogImage.startsWith(schema.SITE.baseUrl));
  });
});

describe('public pages carry the default share image', () => {
  const PAGES = [
    'compare/snyk/page.tsx', 'compare/codeql/page.tsx', 'compare/deepsource/page.tsx', 'compare/eslint/page.tsx',
    'compare/github-code-scanning/page.tsx', 'compare/semgrep/page.tsx', 'compare/sonarqube/page.tsx',
    'find/page.tsx', 'find/[slug]/page.tsx', 'for/page.tsx', 'for/nextjs/page.tsx', 'for/nodejs/page.tsx',
    'for/typescript/page.tsx', 'for/[country]/layout.tsx', 'mcp/page.tsx', 'developers/layout.tsx',
    'no-slop/page.tsx', 'scan/url/layout.tsx', 'regulation/page.tsx', 'modules/page.tsx', 'modules/[slug]/page.tsx',
  ];
  it('every listed page routes its metadata through the helper (or contentMetadata)', () => {
    for (const rel of PAGES) assert.match(read(rel), /withDefaultOgImage\(|contentMetadata\(/, rel);
  });
  it('no page sets openGraph by hand without one of the two helpers or its own images', () => {
    const bad = [];
    (function walk(dir) {
      for (const n of fs.readdirSync(dir)) {
        const full = path.join(dir, n);
        if (fs.statSync(full).isDirectory()) { if (!/^(api|node_modules|admin|wp)$/.test(n)) walk(full); continue; }
        if (!/^(page|layout)\.tsx$/.test(n)) continue;
        const s = fs.readFileSync(full, 'utf8');
        if (/openGraph:\s*\{/.test(s) && /export (const metadata|async function generateMetadata)/.test(s)
          && !/withDefaultOgImage\(|contentMetadata\(|images:/.test(s)) bad.push(path.relative(APP, full));
      }
    })(APP);
    // The root layout and the OG-image-file routes own their images through the file convention.
    assert.deepEqual(bad.filter((f) => f !== 'layout.tsx'), []);
  });
});

describe('canonical and indexing', () => {
  it('pages the audit found without a canonical now have their own', () => {
    for (const [rel, route] of [
      ['connect/gluecron/page.tsx', '/connect/gluecron'], ['github/installed/page.tsx', '/github/installed'],
      ['github/setup/page.tsx', '/github/setup'], ['login/page.tsx', '/login'], ['login/password/page.tsx', '/login/password'],
      ['checkout/cancel/page.tsx', '/checkout/cancel'], ['playground/layout.tsx', '/playground'],
    ]) {
      assert.match(read(rel), new RegExp(`canonical:\\s*siteUrl\\("${route}"\\)`), rel);
    }
  });
  it('/checkout/cancel does not canonicalise to /checkout', () => {
    assert.doesNotMatch(read('checkout/cancel/page.tsx'), /siteUrl\("\/checkout"\)/);
  });
  it('/checkout has exactly one h1 in its server markup', () => {
    assert.equal((read('checkout/page.tsx').match(/<h1\b/g) || []).length, 1);
  });
  it('pages that are not working features are noindex', () => {
    for (const rel of ['testing/page.tsx', 'fixes/page.tsx', 'connect/gluecron/page.tsx']) {
      assert.match(read(rel), /robots:\s*\{\s*index:\s*false/, rel);
    }
    // control: a working page is not
    assert.doesNotMatch(read('pricing/page.tsx'), /index:\s*false/);
  });
});
