// Failure class from CI (PR #10093): `eslint --cache` with the default
// metadata strategy reuses a stale pass on a same-size edit. Control pair:
// every spelling that fires sits beside the idiom that must stay quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const CiParamValidator = require('../src/modules/ci-param-validator');
const cache = require('../src/core/eslint-cache-strategy');

async function scan(files) {
  const root = makeTempDir('gt-eslint-cache-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new CiParamValidator().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('ci-param-validator:eslint-cache-stale:'));
}

describe('eslint --cache without --cache-strategy content', () => {
  it('FIRES in package.json scripts, workflow run lines (with a continuation) and argv arrays', async () => {
    const hits = await scan({
      'package.json': JSON.stringify({ scripts: { lint: 'eslint . --cache' } }),
      '.gluecron/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: |\n          npx eslint . \\\n            --cache\n',
      'src/run-lint.js': "const { execFile } = require('child_process');\nexecFile('eslint', ['.', '--cache', '--cache-location', loc]);\n",
    });
    assert.strictEqual(hits.length, 3, hits.map((h) => h.name).join(', '));
    assert.ok(hits.every((h) => h.severity === 'warning' && /same-size edit can reuse a stale pass/.test(h.message)));
  });

  it('QUIET when the content strategy is present, when --cache is absent, and in a test file', async () => {
    const hits = await scan({
      'package.json': JSON.stringify({ scripts: {
        lint: 'eslint . --cache --cache-strategy content',
        lint2: 'eslint .',
        lint3: 'eslint . --cache-location x',
        other: 'prettier --cache .',
      } }),
      '.gluecron/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: npx eslint . --cache --cache-strategy=content\n      - run: npx eslint .\n',
      'src/run-lint.js': "execFile('eslint', ['.', '--cache', '--cache-strategy', 'content']);\nspawn('eslint', ['.']);\n",
      'tests/fixture.test.js': "const args = ['eslint', '--cache'];\n",
    });
    assert.deepStrictEqual(hits.map((h) => h.name), []);
  });

  it('pure helpers agree', () => {
    assert.strictEqual(cache.commandHasStaleCache('eslint --cache src'), true);
    assert.strictEqual(cache.commandHasStaleCache('eslint --cache --cache-strategy content'), false);
    assert.strictEqual(cache.commandHasStaleCache('eslint src'), false);
  });
});
