'use strict';

/**
 * Absence findings in `documentation` and `links` on a hosted tree (src/core/tree-coverage.js).
 * Control pair per rule (Doctrine 3): FIRES when the tree lacks the file; NOT CHECKED when the tree
 * lists it but the loader did not hand it over; unchanged with no coverage (CLI / local).
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DocumentationModule = require('../src/modules/documentation');
const LinksModule = require('../src/modules/links');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}
function put(root, rel, content) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
}
const cov = (treePaths) => ({ coverage: { truncated: false, filesAnalysed: 1, filesInRepo: treePaths.length, treePaths } });

describe('documentation: absence is NOT CHECKED when the tree lists the file', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-docs-abs-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function run(config) {
    const r = makeResult();
    await new DocumentationModule().run(r, { projectRoot: tmp, ...config });
    return r;
  }
  const rule = (r, id) => r.checks.filter((c) => c.name === id);

  it('README: FIRES when the tree lists none', async () => {
    const r = await run(cov(['package.json']));
    assert.strictEqual(rule(r, 'docs:readme').filter((c) => c.passed === false).length, 1);
  });
  it('README: NOT CHECKED when the tree lists Readme.md (case variant) that was not loaded', async () => {
    const r = await run(cov(['Readme.md']));
    assert.strictEqual(rule(r, 'docs:readme').filter((c) => c.passed === false).length, 0);
    assert.ok(r.checks.some((c) => c.notChecked === true && /readme-file/.test(c.name)), JSON.stringify(r.checks.map((c) => c.name)));
  });
  it('README: with no coverage, exactly as before (fires)', async () => {
    const r = await run({});
    assert.strictEqual(rule(r, 'docs:readme').filter((c) => c.passed === false).length, 1);
  });
  it('README: a README in a subdirectory of the tree is not the root README (still fires)', async () => {
    const r = await run(cov(['sub/README.md']));
    assert.strictEqual(rule(r, 'docs:readme').filter((c) => c.passed === false).length, 1);
  });

  it('env-example (error): FIRES when .env exists and the tree lists no example', async () => {
    put(tmp, '.env', 'A=1\n');
    const r = await run(cov(['.env']));
    const f = rule(r, 'docs:env-example').filter((c) => c.passed === false);
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'error');
  });
  it('env-example: NOT CHECKED when the tree lists .env.example that was not loaded', async () => {
    put(tmp, '.env', 'A=1\n');
    const r = await run(cov(['.env', '.env.example']));
    assert.strictEqual(rule(r, 'docs:env-example').filter((c) => c.passed === false).length, 0);
    assert.ok(r.checks.some((c) => c.notChecked === true && /example-env-file/.test(c.name)));
  });
  it('env-example: with no coverage, exactly as before (fires)', async () => {
    put(tmp, '.env', 'A=1\n');
    const r = await run({});
    assert.strictEqual(rule(r, 'docs:env-example').filter((c) => c.passed === false).length, 1);
  });

  it('changelog / contributing / license: fire without the file, not checked when listed', async () => {
    put(tmp, 'package.json', '{"name":"x"}');
    const fires = await run(cov(['package.json']));
    for (const id of ['docs:changelog', 'docs:contributing', 'docs:license']) {
      assert.strictEqual(rule(fires, id).filter((c) => c.passed === false).length, 1, id);
    }
    const quiet = await run(cov(['package.json', 'CHANGELOG.md', '.github/CONTRIBUTING.md', 'LICENSE']));
    for (const id of ['docs:changelog', 'docs:contributing', 'docs:license']) {
      assert.strictEqual(rule(quiet, id).filter((c) => c.passed === false).length, 0, id);
    }
  });
  it('api-docs: fires with API routes and no spec in the tree; not checked when the tree lists openapi.yaml', async () => {
    put(tmp, 'server.js', "const app = require('express')();\napp.get('/api/users', (req, res) => res.json([]));\n");
    const fires = await run(cov(['server.js']));
    assert.strictEqual(rule(fires, 'docs:api').filter((c) => c.passed === false).length, 1);
    const quiet = await run(cov(['server.js', 'openapi.yaml']));
    assert.strictEqual(rule(quiet, 'docs:api').filter((c) => c.passed === false).length, 0);
  });
});

describe('documentation: README links', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-docs-link-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const body = 'x'.repeat(10) + '\n## Installation\n## Usage\n';
  async function run(readme, config) {
    put(tmp, 'README.md', `# x\n${body}${readme}\n`);
    const r = makeResult();
    await new DocumentationModule().run(r, { projectRoot: tmp, ...config });
    return r;
  }
  const links = (r) => r.checks.filter((c) => /^docs:(readme-link|dead-link)/.test(c.name) && c.passed === false);

  it('a relative link to a missing file still fires', async () => {
    assert.strictEqual(links(await run('[a](./gone.md)', {})).length >= 1, true);
  });
  // A git host renders a leading `/` in repository Markdown against the repo root (never the filesystem
  // root): fires when docs/x.md is absent, quiet when present (tests/doc-links-root-absolute.test.js).
  it('a root-absolute link resolves against the repo root: fires when absent, quiet when present', async () => {
    assert.strictEqual(links(await run('[a](/docs/x.md)', {})).length >= 1, true);
    put(tmp, 'docs/x.md', '# x\n');
    assert.strictEqual(links(await run('[a](/docs/x.md)', {})).length, 0);
  });
  it('a relative target the tree lists but the loader did not hand over is NOT CHECKED', async () => {
    const r = await run('[a](./gone.md)', cov(['README.md', 'gone.md']));
    assert.strictEqual(links(r).length, 0);
    assert.ok(r.checks.some((c) => c.notChecked === true && /link-targets/.test(c.name)));
  });
});

describe('links: a root-absolute href is a route, never resolved against the source directory', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-links-abs-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function run(config) {
    put(tmp, 'sub/README.md', 'See [x](/docs/x.md) and [y](./gone.md).\n');
    const r = makeResult();
    await new LinksModule().run(r, { projectRoot: tmp, ...config });
    return r;
  }
  const broken = (r) => r.checks.filter((c) => c.name === 'links:internal' && c.passed === false);
  const detail = (r) => JSON.stringify(broken(r).map((c) => c.details));

  it('a relative broken link still fires; the root-absolute link is not reported either way', async () => {
    const r = await run(cov(['sub/README.md']));
    assert.strictEqual(broken(r).length, 1);
    assert.ok(/gone\.md/.test(detail(r)) && !/docs\/x\.md/.test(detail(r)), detail(r));
  });
  it('a tree listing <sourcedir>/docs/x.md cannot silence or surface the root link', async () => {
    const r = await run(cov(['sub/README.md', 'sub/docs/x.md']));
    assert.ok(!/docs\/x\.md/.test(detail(r)), detail(r));
    assert.strictEqual(broken(r).length, 1, 'the unrelated relative link still fires');
  });
  it('a relative link the tree lists but the loader did not hand over is not broken', async () => {
    const r = await run(cov(['sub/README.md', 'sub/gone.md']));
    assert.strictEqual(broken(r).length, 0);
  });
});
