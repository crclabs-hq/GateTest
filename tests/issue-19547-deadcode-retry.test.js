// Issue #19547 (Zoobicon dogfood): two false-positive classes.
//  1. dead-code: `export type { X } from './y'` (and `export type * from`)
//     is a consumer of X; and a scan path that is a subdirectory of a repo
//     cannot see its importers, so unused-export is "not checked".
//  2. retryHygiene: a sleeping loop is a retry only with retry evidence.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const DeadCode = require('../src/modules/dead-code');
const RetryHygiene = require('../src/modules/retry-hygiene');
const { scanRootIsSubtree } = require('../src/modules/dead-code-index');
const { extractJsImports } = require('../src/modules/dead-code-extractor');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gt-19547-')); }
function put(root, rel, text) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
async function run(Mod, root) {
  const checks = [];
  await new Mod().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
  return checks;
}

describe('dead-code: type re-export forms count as consumers (#19547)', () => {
  it('names and namespace paths are read from export type forms', () => {
    const a = extractJsImports("export type { Foo, type Bar } from './y';\n");
    assert.ok(a.names.has('Foo') && a.names.has('Bar') && a.paths.has('./y'));
    const b = extractJsImports("export type * from './z';\n");
    assert.ok(b.namespacePaths.has('./z'));
  });
  it('FIRES: an export nobody re-exports or imports is still unused', async () => {
    const root = tmp();
    try {
      put(root, 'src/y.ts', 'export interface Foo { a: 1 }\nexport interface Lonely { b: 2 }\n');
      put(root, 'src/index.ts', "export type { Foo } from './y';\n");
      const c = await run(DeadCode, root);
      const unused = c.filter((x) => !x.p && x.n.startsWith('dead-code:unused-export:')).map((x) => x.export);
      assert.ok(unused.includes('Lonely'), 'control: Lonely must fire');
      assert.ok(!unused.includes('Foo'), 'Foo is re-exported with export type');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('NOT CHECKED: scan path is a subdirectory of a repository', async () => {
    const repo = tmp();
    try {
      fs.mkdirSync(path.join(repo, '.git'));
      put(repo, 'pkg/y.ts', 'export const unusedHere = 1;\n');
      const sub = await run(DeadCode, path.join(repo, 'pkg'));
      assert.ok(sub.some((x) => x.n === 'dead-code:subtree-not-checked' && x.notChecked));
      assert.ok(!sub.some((x) => !x.p && x.n.startsWith('dead-code:unused-export:')));
      const whole = await run(DeadCode, repo);
      assert.ok(whole.some((x) => !x.p && x.n.startsWith('dead-code:unused-export:')), 'control: repo root still fires');
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });
});

describe('dead-code: subtree test uses the one repo-root definition (#19547)', () => {
  it('a scan dir whose only ancestor .git is at home is NOT a subtree', () => {
    const home = tmp();
    try {
      fs.mkdirSync(path.join(home, '.git'));
      fs.mkdirSync(path.join(home, 'proj'));
      assert.strictEqual(scanRootIsSubtree(path.join(home, 'proj'), { home }), false);
      assert.strictEqual(scanRootIsSubtree(path.join(home, 'proj'), { home: path.join(home, 'elsewhere') }), true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('retryHygiene: pacing is not retrying (#19547)', () => {
  const fired = (c) => c.filter((x) => !x.p && /no-backoff|no-jitter/.test(x.n)).length;
  it('QUIET: scroll-pacing loop with a literal sleep', async () => {
    const root = tmp();
    try {
      put(root, 'src/scroll.ts', [
        'async function autoScroll(page) {',
        '  for (let i = 0; i < 10; i++) {',
        '    window.scrollBy(0, 400);',
        '    await sleep(300);',
        '  }',
        '}',
      ].join('\n') + '\n');
      assert.strictEqual(fired(await run(RetryHygiene, root)), 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('FIRES: a catch-driven retry loop with a constant sleep and no HTTP call', async () => {
    const root = tmp();
    try {
      put(root, 'src/job.ts', [
        'async function run(job) {',
        '  for (let i = 0; i < 5; i++) {',
        '    try { await job(); return; } catch (e) { await sleep(200); }',
        '  }',
        '}',
      ].join('\n') + '\n');
      assert.ok(fired(await run(RetryHygiene, root)) >= 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
