'use strict';

// prSize — a generated baseline (config/merjax-rename-baseline.json) is data a script writes, so it is
// not counted against the per-file ceiling. The exemption is keyed on the explicit header the generator
// writes, never on a filename; a hand-written file of the same size is still flagged.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PrSizeModule = require('../src/modules/pr-size');

const HEADER = '{\n "generated": "node scripts/ops/merjax-rename.js --write",\n "files": {\n';
const body = (n) => Array.from({ length: n }, (_, i) => `  "file-${i}.md": ${i + 1},`).join('\n') + '\n  "z": 1\n }\n}\n';

describe('PrSizeModule — generated baselines are exempt, hand-written files of the same size are not', () => {
  let tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const commit = (msg) => { git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg); };
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), text); };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-gen-'));
    git('init', '-q', '-b', 'main');
    write('base.txt', 'base\n');
    commit('base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'change');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const run = async () => {
    const checks = [];
    const result = { addCheck(name, passed, details) { checks.push({ name, passed, ...(details || {}) }); } };
    await new PrSizeModule().run(result, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } });
    return checks;
  };
  const flagged = (checks, file) => checks.some((c) => !c.passed && c.name === `pr-size:file-too-large:${file}`);

  it('a generated baseline of 800 lines whose generator exists is not flagged', async () => {
    write('scripts/ops/merjax-rename.js', '// generator\n');
    write('config/baseline.json', HEADER + body(800));
    commit('baseline');
    assert.equal(flagged(await run(), 'config/baseline.json'), false);
  });

  it('control: a hand-written JSON of the same size (no header) is still flagged', async () => {
    write('scripts/ops/merjax-rename.js', '// generator\n');
    write('config/handwritten.json', '{\n "files": {\n' + body(800).slice(0));
    commit('handwritten');
    assert.equal(flagged(await run(), 'config/handwritten.json'), true);
  });

  it('control: the header without an existing generator script does not exempt', async () => {
    write('config/forged.json', HEADER + body(800));
    commit('forged');
    assert.equal(flagged(await run(), 'config/forged.json'), true);
  });

  it('control: the same body under a different generated field is not exempt (header is exact)', async () => {
    write('scripts/ops/merjax-rename.js', '// generator\n');
    write('config/other.json', '{\n "generated": "by hand",\n "files": {\n' + body(800));
    commit('other');
    assert.equal(flagged(await run(), 'config/other.json'), true);
  });
});
