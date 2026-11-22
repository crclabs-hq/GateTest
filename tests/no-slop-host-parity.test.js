'use strict';
/**
 * The sanctioned tracked to-do form (CLAUDE.md, Strategic Direction): a
 * host-parity note with a reason is quiet in BOTH noSlop rules, the whole-repo
 * `todo-marker` and the added-line gate `banned-line`. Every other form still fires.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const NoSlopModule = require('../src/modules/no-slop');
const { GateTestConfig } = require('../src/core/config');
const { SANCTIONED_TODO_TAGS, isSanctionedTodo } = require('../src/modules/no-slop-lex');

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf-8', stdio: 'pipe' });
const T = 'TODO';

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-noslop-hp-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

async function run(root, config) {
  const checks = [];
  const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  await new NoSlopModule().run(result, config);
  return checks;
}

async function marker(text) {
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'src/a.js'), `const x = 1;\n${text}\n`);
  return (await run(tmp, { projectRoot: tmp })).filter((c) => c.name.startsWith('noSlop:todo-marker:'));
}

async function banned(text) {
  git(tmp, 'init', '-q', '-b', 'trunk');
  fs.writeFileSync(path.join(tmp, 'seed.txt'), 'seed\n');
  git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', 'base'); git(tmp, 'tag', 'base');
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'src/a.js'), `const x = 1;\n${text}\n`);
  git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', 'change');
  const cfg = Object.assign(new GateTestConfig(tmp), { _runnerOptions: { against: 'base' } });
  return (await run(tmp, cfg)).filter((c) => c.name.startsWith('noSlop:banned-line:'));
}

const quiet = [
  [`// ${T}(host-parity): GitHub twin pending`, 'line comment with a reason'],
  [`/* ${T}(host-parity): reason */`, 'block comment with a reason'],
];
const fires = [
  [`// ${T}: fix later`, 'colon form'],
  [`// ${T} fix later`, 'bare marker'],
  [`// ${T}(host-parity)`, 'tag with nothing after it'],
  [`// ${T}(host-parity):`, 'tag with only a colon'],
  [`/* ${T}(host-parity) */`, 'tag with only a comment close'],
  [`// ${T}(host-parity)x`, 'no separator after the tag'],
  [`/* ${T}(host-parity): */ doIt()`, 'the reason sits outside the comment'],
  [`/* ${T}(host-parity): ***/`, 'no word character in the reason'],
  [`// ${T}(other): x`, 'another tag'],
  [`// ${T}(Host-Parity): x`, 'tag in another case'],
  ['// FIXME(host-parity): x', 'FIXME is not sanctioned'],
];

describe('noSlop host-parity - todo-marker', () => {
  for (const [text, why] of quiet) it(`quiet: ${why}`, async () => assert.strictEqual((await marker(text)).length, 0));
  for (const [text, why] of fires) it(`fires: ${why}`, async () => assert.strictEqual((await marker(text)).length, 1));
  it('a string literal is quiet, as for every marker', async () => {
    assert.strictEqual((await marker(`const s = "${T}(host-parity): x";`)).length, 0);
  });
});

describe('noSlop host-parity - banned-line (added lines)', () => {
  for (const [text, why] of quiet) it(`quiet: ${why}`, async () => assert.strictEqual((await banned(text)).length, 0));
  for (const [text, why] of fires) it(`fires: ${why}`, async () => assert.strictEqual((await banned(text)).length, 1));
  it('fires: the marker in lower case (the added-line gate is case-insensitive)', async () => {
    assert.strictEqual((await banned('// todo(host-parity): x')).length, 1);
  });
  it('a string literal still fires, as on main', async () => {
    assert.strictEqual((await banned(`const s = "${T}(host-parity): x";`)).length, 1);
  });
});

describe('noSlop host-parity - the one tag list', () => {
  it('exports the list and the predicate agrees with it', () => {
    assert.deepStrictEqual(SANCTIONED_TODO_TAGS, ['host-parity']);
    const s = `${T}(host-parity): why`;
    assert.strictEqual(isSanctionedTodo(s, 0, 4), true);
    assert.strictEqual(isSanctionedTodo(`${T}(host-parity)`, 0, 4), false);
  });
  it('is linear on a long run of asterisks after the tag', async () => {
    await assertNotSuperlinear(assert, 'isSanctionedTodo on a star run', (n) => {
      const text = `${T}(host-parity): ${'*'.repeat(n)}x`;
      return () => isSanctionedTodo(text, 0, 4);
    }, { sizes: [50000, 200000] });
  });
});
