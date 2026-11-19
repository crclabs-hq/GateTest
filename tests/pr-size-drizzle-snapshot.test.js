'use strict';

// prSize — drizzle-kit's generated meta/NNNN_snapshot.json and meta/_journal.json
// are generated payloads (like lockfiles): they count toward neither the per-file
// ceiling nor the total-lines ceiling. Look-alikes and real code stay counted.

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const PrSizeModule = require('../src/modules/pr-size');

const lines = (tag, n) => Array.from({ length: n }, (_, i) => `  "${tag}${i}": ${i},`);
const SNAP = 'packages/db/src/migrations/meta/0023_snapshot.json';

describe('PrSizeModule — drizzle-kit generated meta files', () => {
  let tmp;
  const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (f, l) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), l.join('\n') + '\n'); };
  const run = async () => {
    git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'work');
    const checks = [];
    await new PrSizeModule().run({ addCheck(name, passed, d) { checks.push({ name, passed, ...(d || {}) }); } },
      { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } });
    return checks;
  };
  const errors = (c) => c.filter((x) => !x.passed && x.severity === 'error').map((x) => x.name);

  beforeEach(() => {
    tmp = makeTempDir('gt-prsize-drizzle-');
    git('init', '-q', '-b', 'main');
    write('README.md', ['base']);
    git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD'); git('checkout', '-q', '-b', 'work');
  });

  it('QUIET: a 25,000-line drizzle snapshot plus a 50-line .ts change', async () => {
    write(SNAP, lines('t', 25000));
    write('packages/db/src/schema.ts', lines('s', 50));
    assert.deepEqual(errors(await run()), []);
  });

  it('QUIET: a 25,000-line snapshot does not enter the total-lines count', async () => {
    write(SNAP, lines('t', 25000));
    write('packages/db/src/migrations/meta/_journal.json', lines('j', 700));
    write('src/a.ts', lines('s', 400));
    const c = await run();
    assert.deepEqual(errors(c), []);
    assert.equal(c.some((x) => x.name.startsWith('pr-size:too-many-lines') && !x.passed), false);
  });

  it('FIRES: a 600-line hand-written src/meta/0023_snapshot.ts', async () => {
    write('src/meta/0023_snapshot.ts', lines('s', 600));
    assert.ok(errors(await run()).includes('pr-size:file-too-large:src/meta/0023_snapshot.ts'));
  });

  it('FIRES: a 600-line meta/notes.json', async () => {
    write('meta/notes.json', lines('n', 600));
    assert.ok(errors(await run()).includes('pr-size:file-too-large:meta/notes.json'));
  });

  it('FIRES: 1,100 real .ts lines plus a snapshot still trip too-many-lines on the .ts', async () => {
    write(SNAP, lines('t', 25000));
    for (const n of ['a', 'b', 'c', 'd']) write(`src/${n}.ts`, lines(n, 275));
    const e = errors(await run());
    assert.ok(e.some((n) => n.startsWith('pr-size:too-many-lines')), e.join());
  });
});
