'use strict';

/**
 * Tree coverage (src/core/tree-coverage.js): a check that concludes something is ABSENT must not
 * do so on a tree declared incomplete (a hosted scan reads at most N files of the repository).
 *
 * Every converted rule has a control triple (Doctrine 3):
 *   FULL     the thing is truly absent, full tree          -> the finding fires, as on main
 *   PARTIAL  the same files, tree declared partial         -> NOT CHECKED with "N of M files read",
 *                                                             no finding
 *   PRESENT  partial tree, the thing IS in the sample      -> quiet (no finding, no absence note)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { normaliseCoverage, coverageOf, isPartialTree, partialTreeCounts } = require('../src/core/tree-coverage');

const PARTIAL = { truncated: true, filesAnalysed: 3, filesInRepo: 6101 };

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function runModule(modulePath, files, coverage) {
  const root = makeTempDir('gt-treecov-');
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  const Mod = require(modulePath);
  const result = makeResult();
  const config = { projectRoot: root, getModuleConfig: () => ({}), ...(coverage ? { _runnerOptions: { coverage } } : {}) };
  await new Mod().run(result, config);
  return result.checks;
}

const failing = (checks, re) => checks.filter((c) => c.passed === false && c.notChecked !== true && re.test(c.name));
const notChecked = (checks) => checks.filter((c) => c.notChecked === true);

describe('tree-coverage: the one definition', () => {
  it('a complete tree is null, whatever else the options carry', () => {
    assert.strictEqual(normaliseCoverage(undefined), null);
    assert.strictEqual(normaliseCoverage({ truncated: false, filesAnalysed: 1, filesInRepo: 2 }), null);
    assert.strictEqual(coverageOf({}), null);
    assert.strictEqual(isPartialTree({ _runnerOptions: { hosted: true } }), false);
    assert.strictEqual(partialTreeCounts({}), '');
  });
  it('a truncated tree is read from engine options and from a module config', () => {
    assert.deepStrictEqual(coverageOf({ coverage: PARTIAL }), { truncated: true, filesAnalysed: 3, filesInRepo: 6101, treePaths: null });
    assert.strictEqual(isPartialTree({ _runnerOptions: { coverage: PARTIAL } }), true);
    assert.strictEqual(partialTreeCounts({ coverage: PARTIAL }), '3 of 6101 files read');
  });
  it('unknown counts still say the tree is partial, never invent numbers', () => {
    assert.strictEqual(partialTreeCounts({ coverage: { truncated: true } }), 'only part of the repository was read');
    assert.strictEqual(coverageOf({ coverage: { truncated: true, filesAnalysed: -1, filesInRepo: 'x' } }).filesInRepo, null);
  });
});

const CASES = [
  {
    name: 'envVars missing-from-example', what: 'missing-from-example',
    mod: '../src/modules/env-vars', re: /^env-vars:missing-from-example:/,
    absent: { 'src/a.js': 'const k = process.env.GATETEST_API_KEY;\n', '.env.example': 'OTHER=\n' },
    present: { 'src/a.js': 'const k = process.env.GATETEST_API_KEY;\n', '.env.example': 'GATETEST_API_KEY=\n' },
  },
  {
    name: 'envVars unused-in-code', what: 'unused-in-code',
    mod: '../src/modules/env-vars', re: /^env-vars:unused-in-code:/,
    absent: { 'src/a.js': 'const x = 1;\n', '.env.example': 'DEAD_KEY=\n' },
    present: { 'src/a.js': 'const k = process.env.DEAD_KEY;\n', '.env.example': 'DEAD_KEY=\n' },
  },
  {
    name: 'deployContract no route handler', what: 'no-route-handler',
    mod: '../src/modules/deploy-contract', re: /^deploy-contract:\/api\/health$/,
    absent: {
      'scripts/deploy.sh': 'curl -fsS http://localhost:3000/api/health\n',
      'src/server.js': "const app = require('express')();\napp.get('/ping', (q, r) => r.end('ok'));\napp.get('/a', (q, r) => r.end('a'));\napp.get('/b', (q, r) => r.end('b'));\n",
    },
    present: {
      'scripts/deploy.sh': 'curl -fsS http://localhost:3000/api/health\n',
      'src/server.js': "const app = require('express')();\napp.get('/api/health', (q, r) => r.end('ok'));\napp.get('/a', (q, r) => r.end('a'));\napp.get('/b', (q, r) => r.end('b'));\n",
    },
  },
  {
    name: 'seo sitemap', what: 'site-file',
    mod: '../src/modules/seo', re: /^seo:sitemap$/,
    absent: { 'index.html': '<html><head><title>t</title></head><body></body></html>\n' },
    present: { 'index.html': '<html><head><title>t</title></head><body></body></html>\n', 'sitemap.xml': '<urlset></urlset>\n', 'robots.txt': 'User-agent: *\n' },
  },
  {
    name: 'documentation changelog', what: 'changelog',
    mod: '../src/modules/documentation', re: /^docs:changelog$/,
    absent: { 'README.md': '# T\n\nHello.\n' },
    present: { 'README.md': '# T\n\nHello.\n', 'CHANGELOG.md': '## [1.0.0] - 2026-01-01\n- x\n' },
  },
  {
    name: 'documentation readme link target', what: 'link-targets',
    mod: '../src/modules/documentation', re: /^docs:readme-link$/,
    absent: { 'README.md': '# T\n\nSee [guide](docs/guide.md).\n' },
    present: { 'README.md': '# T\n\nSee [guide](docs/guide.md).\n', 'docs/guide.md': '# g\n' },
  },
  {
    name: 'links internal target', what: 'link-targets',
    mod: '../src/modules/links', re: /^links:internal$/,
    absent: { 'docs/a.md': 'See [b](./b.md).\n' },
    present: { 'docs/a.md': 'See [b](./b.md).\n', 'docs/b.md': '# b\n' },
  },
  {
    name: 'dependencies lockfile', what: 'lockfile',
    mod: '../src/modules/dependencies', re: /^dependencies:no-lockfile:/,
    absent: { 'package.json': '{"name":"t","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n' },
    present: {
      'package.json': '{"name":"t","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n',
      'package-lock.json': '{"name":"t","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"t","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}},"node_modules/left-pad":{"version":"1.3.0"}}}\n',
    },
  },
  {
    name: 'compatibility viewport', what: 'viewport-meta',
    mod: '../src/modules/compatibility', re: /^compat:viewport-meta$/,
    absent: { 'index.html': '<html><head><title>t</title></head><body></body></html>\n' },
    present: { 'index.html': '<html><head><meta name="viewport" content="width=device-width"><title>t</title></head><body></body></html>\n' },
  },
  {
    name: 'secrets gitignore', what: 'gitignore',
    mod: '../src/modules/secrets', re: /^secrets:gitignore-exists$/,
    absent: { 'src/a.js': 'const x = 1;\n' },
    present: { 'src/a.js': 'const x = 1;\n', '.gitignore': 'node_modules\n.env\n' },
  },
  {
    name: 'security gitignore', what: 'gitignore',
    mod: '../src/modules/security', re: /^security:gitignore-missing$/,
    absent: { 'src/a.js': 'const x = 1;\n', '.git/HEAD': 'ref: refs/heads/main\n' },
    present: { 'src/a.js': 'const x = 1;\n', '.git/HEAD': 'ref: refs/heads/main\n', '.gitignore': 'node_modules\n.env\n' },
  },
  {
    name: 'sbom lockfile', what: 'lockfile',
    mod: '../src/modules/sbom', re: /^sbom:npm-lockfile$/,
    absent: { 'package.json': '{"name":"t","version":"1.0.0"}\n' },
    present: { 'package.json': '{"name":"t","version":"1.0.0"}\n', 'package-lock.json': '{"name":"t","lockfileVersion":3,"packages":{"":{"name":"t"}}}\n' },
  },
  {
    name: 'dataIntegrity backup scripts', what: 'backup-scripts',
    mod: '../src/modules/data-integrity', re: /^data:backup$/,
    absent: { 'src/db.js': "const { PrismaClient } = require('prisma');\n" },
    present: { 'src/db.js': "const { PrismaClient } = require('prisma');\n", 'backup.sh': '#!/bin/sh\npg_dump x\n' },
  },
  {
    name: 'systemd missing binary', what: 'exec-binary',
    mod: '../src/modules/systemd', re: /^systemd:missing-binary:/,
    absent: { 'infra/app.service': '[Service]\nExecStart=bin/server --port 3000\nRestart=always\n' },
    present: { 'infra/app.service': '[Service]\nExecStart=bin/server --port 3000\nRestart=always\n', 'bin/server': '#!/bin/sh\n' },
  },
];

describe('tree-coverage: absence findings become NOT CHECKED on a partial tree', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      it('FULL tree, truly absent: the finding fires', async () => {
        const checks = await runModule(c.mod, c.absent, null);
        assert.ok(failing(checks, c.re).length > 0, `expected a failing check matching ${c.re}, got ${checks.map((x) => x.name).join(', ')}`);
        assert.strictEqual(notChecked(checks).filter((x) => /files read/.test(x.message || '')).length, 0, 'a complete tree never carries a partial-tree note');
      });
      it('PARTIAL tree, not in the sample: not checked, with the count, never a finding', async () => {
        const checks = await runModule(c.mod, c.absent, PARTIAL);
        assert.deepStrictEqual(failing(checks, c.re).map((x) => x.name), []);
        const notes = notChecked(checks).filter((x) => x.name.endsWith(`:not-checked:${c.what}`) && /3 of 6101 files read/.test(x.message || ''));
        assert.ok(notes.length >= 1, `expected a "3 of 6101 files read" not-checked note, got ${JSON.stringify(notChecked(checks))}`);
        assert.ok(notes.every((n) => n.severity === 'info' && n.passed === false), 'a not-checked note is info and not a pass');
      });
      it('PARTIAL tree, the thing is in the sample: quiet', async () => {
        const checks = await runModule(c.mod, c.present, PARTIAL);
        assert.deepStrictEqual(failing(checks, c.re).map((x) => x.name), []);
        assert.strictEqual(notChecked(checks).filter((x) => x.name.endsWith(`:not-checked:${c.what}`)).length, 0);
      });
    });
  }
});
