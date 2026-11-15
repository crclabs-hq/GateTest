'use strict';

/**
 * Root-absolute Markdown links in `documentation` resolve against the repository root, as git hosts
 * render them; in a docs-site file they are routes and are skipped. Control pair per rule (Doctrine 3).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DocumentationModule = require('../src/modules/documentation');
const { isDocsSiteMarkdown } = require('../src/core/docs-site');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}
function put(root, rel, content = '') {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
}
const README = (link) => `# Project\n\n${'A real description of the project. '.repeat(8)}\n\n[x](${link})\n`;

describe('documentation: root-absolute links', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-doc-rootabs-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function run(config = {}) {
    const r = makeResult();
    await new DocumentationModule().run(r, { projectRoot: tmp, ...config });
    return r;
  }
  const failed = (r, prefix) => r.checks.filter((c) => c.name.startsWith(prefix) && c.passed === false && !c.notChecked);

  it('README /docs/gone.md missing: FIRES (readme-link and dead-link)', async () => {
    put(tmp, 'README.md', README('/docs/gone.md'));
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 1);
    assert.strictEqual(failed(r, 'docs:dead-link').length, 1);
  });
  it('README /docs/here.md present: quiet', async () => {
    put(tmp, 'README.md', README('/docs/here.md'));
    put(tmp, 'docs/here.md', '# here\n');
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 0);
    assert.strictEqual(failed(r, 'docs:dead-link').length, 0);
  });
  it('docs/guide.md in a Docusaurus repo with /intro: quiet (route)', async () => {
    put(tmp, 'docusaurus.config.js', 'module.exports = {};\n');
    put(tmp, 'docs/guide.md', '# Guide\n\n[x](/intro)\n');
    const r = await run();
    assert.strictEqual(failed(r, 'docs:dead-link').length, 0);
  });
  it('the same docs/guide.md in a plain repo, /intro missing: FIRES', async () => {
    put(tmp, 'docs/guide.md', '# Guide\n\n[x](/intro)\n');
    const r = await run();
    assert.strictEqual(failed(r, 'docs:dead-link').length, 1);
  });
  it('root README in a Docusaurus repo with a missing /docs/gone.md: FIRES', async () => {
    put(tmp, 'docusaurus.config.js', 'module.exports = {};\n');
    put(tmp, 'README.md', README('/docs/gone.md'));
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 1);
    assert.strictEqual(failed(r, 'docs:dead-link').length, 1);
  });
  it('hosted tree lists docs/x.md but it was not read: NOT CHECKED, never broken', async () => {
    put(tmp, 'README.md', README('/docs/x.md'));
    const r = await run({ coverage: { truncated: false, filesAnalysed: 1, filesInRepo: 2, treePaths: ['README.md', 'docs/x.md'] } });
    assert.strictEqual(failed(r, 'docs:readme-link').length, 0);
    assert.strictEqual(failed(r, 'docs:dead-link').length, 0);
    assert.ok(r.checks.some((c) => c.notChecked === true && /link-targets/.test(c.name)), JSON.stringify(r.checks.map((c) => c.name)));
  });
  it('/x#frag, /x?y and %20 resolve to the file x', async () => {
    put(tmp, 'README.md', `# P\n\n${'Description text. '.repeat(20)}\n\n[a](/x.md#frag) [b](/x.md?y=1) [c](/a%20b.md)\n`);
    put(tmp, 'x.md', '# x\n');
    put(tmp, 'a b.md', '# ab\n');
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 0);
    assert.strictEqual(failed(r, 'docs:dead-link').length, 0);
  });
  it('/missing.md#frag still FIRES (the fragment does not hide a missing file)', async () => {
    put(tmp, 'README.md', README('/missing.md#frag'));
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 1);
  });
  it('a link that escapes the repo root is not resolved outside it', async () => {
    put(tmp, 'README.md', README('/../../etc/passwd'));
    const r = await run();
    assert.strictEqual(failed(r, 'docs:readme-link').length, 0);
  });
});

describe('isDocsSiteMarkdown', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-docsite-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const cases = [
    ['docusaurus.config.ts', ''], ['mkdocs.yml', ''], ['book.toml', ''], ['_config.yml', ''],
    ['.vitepress/config.js', ''], ['mint.json', '{}'], ['docs.json', '{}'], ['.gitbook.yaml', ''], ['hugo.toml', ''],
    ['theme.config.jsx', ''], ['theme.config.tsx', ''], // Nextra
  ];
  it('Docsify: _sidebar.md beside index.html marks the docs (monorepo apps/docs); either alone does not', () => {
    put(tmp, 'apps/docs/intro.md', '#');
    put(tmp, 'apps/docs/_sidebar.md', '- [x](/guide/foo)');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'apps/docs/intro.md')), false);
    put(tmp, 'apps/docs/index.html', '<div id="app"></div>');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'apps/docs/intro.md')), true);
    put(tmp, 'web/index.html', '<div></div>');
    put(tmp, 'web/a.md', '#');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'web/a.md')), false);
  });
  for (const [marker, body] of cases) {
    it(`${marker} at the root marks nested docs`, () => {
      put(tmp, marker, body);
      put(tmp, 'docs/a.md', '#');
      assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'docs/a.md')), true);
    });
  }
  it('astro.config with a content dir marks docs; without one it does not', () => {
    put(tmp, 'astro.config.mjs', '');
    put(tmp, 'docs/a.md', '#');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'docs/a.md')), false);
    put(tmp, 'src/content/x.md', '#');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'docs/a.md')), true);
  });
  it('a marker in a sibling dir does not mark this file', () => {
    put(tmp, 'site/mkdocs.yml', '');
    put(tmp, 'docs/a.md', '#');
    assert.strictEqual(isDocsSiteMarkdown(tmp, path.join(tmp, 'docs/a.md')), false);
  });
});
