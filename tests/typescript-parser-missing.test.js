'use strict';

// `typescript` is an optional peer (about 23 MB for one feature). When it does not resolve, every .ts/.tsx
// file is NOT CHECKED with the fix in the reason: never a PASSED over files that were not parsed (vite:
// 640 .ts files read `parser_unavailable` with no remedy named). `gatetest doctor` reports the same fact.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { TYPESCRIPT_MISSING_REASON, typescriptStatus } = require('../src/core/typescript-parser');
const { recordTypeScript } = require('../src/core/doctor');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE_TS = 'export function add(a: number, b: number): number { return a + b; }\n';
const RUN_PACK = `
const { loadValidatedPack } = require(${JSON.stringify(path.join(ROOT, 'packs/_sdk/pack-contract'))});
const { createCoreContext } = require(${JSON.stringify(path.join(ROOT, 'src/core/pack-context'))});
const r = loadValidatedPack(${JSON.stringify(path.join(ROOT, 'packs/tech-dd-license'))}).run({ ...createCoreContext(), targetDir: process.argv[1] });
console.log(JSON.stringify({ verdict: r.verdict, ast: r.notChecked.filter((n) => n.domain === 'astSecurity'), files: r.summary.filesScanned }));
`;
// Makes require('typescript') fail the way a customer install without the peer does.
const HIDE_TS = `
const M = require('module'); const orig = M._resolveFilename;
M._resolveFilename = function (req, ...rest) { if (req === 'typescript') { const e = new Error("Cannot find module 'typescript'"); e.code = 'MODULE_NOT_FOUND'; throw e; } return orig.call(this, req, ...rest); };
`;

function findTypescriptDir() {
  for (const paths of [[ROOT], [path.join(ROOT, 'website')], [path.join(ROOT, '..', '..', '..', 'website')]]) {
    try { return path.dirname(path.dirname(require.resolve('typescript/package.json', { paths }))); } catch { /* error-ok: probing for a copy */ }
  }
  return null;
}

function runPack(dir, { hideTs, nodePath }) {
  const hook = path.join(dir, '..', `hide-${path.basename(dir)}.js`);
  const args = [];
  if (hideTs) { fs.writeFileSync(hook, HIDE_TS); args.push('-r', hook); }
  const env = { ...process.env, ...(nodePath ? { NODE_PATH: nodePath } : {}) };
  const res = spawnSync(process.execPath, [...args, '-e', RUN_PACK, dir], { encoding: 'utf8', env, timeout: 60000 });
  if (hideTs) fs.rmSync(hook, { force: true });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}

describe('typescript parser availability', () => {
  it('typescriptStatus: unresolvable names the fix; resolvable is available', () => {
    const missing = typescriptStatus(() => { throw new Error('nope'); });
    assert.equal(missing.available, false);
    assert.equal(missing.reason, TYPESCRIPT_MISSING_REASON);
    assert.match(TYPESCRIPT_MISSING_REASON, /install typescript \(npm i -D typescript\)/);
    assert.equal(typescriptStatus(() => '/x/typescript/lib/typescript.js').available, true);
  });

  it('doctor: warns with the reason when typescript does not resolve, ok when it does', () => {
    const seen = [];
    recordTypeScript((level, msg, hint) => seen.push({ level, msg, hint }), () => { throw new Error('nope'); });
    assert.equal(seen[0].level, 'warn');
    assert.ok(seen[0].msg.includes(TYPESCRIPT_MISSING_REASON));
    const okSeen = [];
    recordTypeScript((level, msg) => okSeen.push({ level, msg }), () => '/x/typescript.js');
    assert.equal(okSeen[0].level, 'ok');
  });

  it('pack, typescript unresolvable: a .ts-only tree is NOT CHECKED with the install reason', (t) => {
    const dir = makeTempDir('gt-ts-missing-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'a.ts'), FIXTURE_TS);
    const out = runPack(dir, { hideTs: true });
    assert.notEqual(out.verdict, 'PASSED');
    assert.equal(out.ast.length, 1);
    assert.match(out.ast[0].reason, /install typescript \(npm i -D typescript\)/);
  });

  it('pack, typescript present: the same fixture is parsed (no astSecurity gap)', (t) => {
    const tsDir = findTypescriptDir();
    if (!tsDir) { t.skip('no typescript copy resolvable in this checkout; the missing-parser control above still runs'); return; }
    const dir = makeTempDir('gt-ts-present-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'a.ts'), FIXTURE_TS);
    const out = runPack(dir, { hideTs: false, nodePath: tsDir });
    assert.deepEqual(out.ast, []);
    assert.equal(out.files, 1);
  });
});
