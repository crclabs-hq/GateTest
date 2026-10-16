// =============================================================================
// thin-action-sync.test.js
//
// The published action lives in its own public repository, which holds only
// action.yml plus a wrapper that runs @gatetest/cli from npm (no engine). Its
// home is named ONCE, in vendor/thin-action/SOURCE.json; vendor/thin-action/
// action.yml is a copy of that repository's action.yml at the recorded tag.
//
// This test fails when the two action.yml files drift: every input and output
// of the full-source action here must exist in the thin one with the same
// default, so `uses: crclabs-hq/GateTest@v1` keeps accepting every workflow
// written against this one. The thin action may add only the inputs listed in
// SOURCE.json "addedInputs".
//
// To update after a change on either side: copy the thin repository's
// action.yml over vendor/thin-action/action.yml and bump SOURCE.json "ref",
// "commit" and "cliVersion" — or add the new input to the thin repository
// first. See docs/marketplace/THIN-ACTION.md.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// The inputs:/outputs: maps of an action.yml: name -> { default, value }.
// Both files keep two-space names with one-line `key: value` fields.
function section(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l === `${name}:`);
  assert.ok(start >= 0, `no top-level "${name}:"`);
  const out = {};
  let cur = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const item = line.match(/^ {2}([a-z0-9-]+):\s*$/);
    if (item) { cur = item[1]; out[cur] = {}; continue; }
    const field = line.match(/^ {4}([a-z]+):\s*(.*)$/);
    if (field && cur) out[cur][field[1]] = field[2].trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
  }
  return out;
}

const SOURCE = JSON.parse(read('vendor/thin-action/SOURCE.json'));
const PRIVATE = read('action.yml');
const THIN = read('vendor/thin-action/action.yml');

describe('thin action: the published action.yml matches this one', () => {
  it('SOURCE.json names the thin repository on Gluecron and the uses: line', () => {
    assert.equal(SOURCE.repo, 'https://gluecron.com/crclabs-hq/GateTest');
    assert.equal(SOURCE.uses, 'crclabs-hq/GateTest@v1');
    assert.match(SOURCE.ref, /^v1\.\d+\.\d+$/, 'ref is the exact tag the copy was taken from');
    assert.match(SOURCE.commit, /^[0-9a-f]{40}$/, 'commit is the full sha of that tag');
    assert.match(SOURCE.cliVersion, /^\d+\.\d+\.\d+$/, 'cliVersion is the CLI version that tag pins');
    assert.ok(Array.isArray(SOURCE.addedInputs), 'addedInputs lists the inputs only the thin action has');
  });

  it('the pinned CLI is not newer than this engine', () => {
    const num = (v) => v.split('.').map(Number);
    const [a, b] = [num(SOURCE.cliVersion), num(JSON.parse(read('package.json')).version)];
    const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    assert.ok(cmp <= 0, `thin action pins ${SOURCE.cliVersion}, newer than package.json`);
  });

  it('every input here exists in the thin action with the same default', () => {
    const mine = section(PRIVATE, 'inputs');
    const thin = section(THIN, 'inputs');
    for (const [name, spec] of Object.entries(mine)) {
      assert.ok(thin[name], `input "${name}" is missing from the thin action — existing workflows would break`);
      assert.equal(thin[name].default, spec.default, `input "${name}" default drifted`);
    }
    const extra = Object.keys(thin).filter((n) => !mine[n]).sort();
    assert.deepEqual(extra, [...SOURCE.addedInputs].sort(), 'the thin action has inputs not listed in SOURCE.json addedInputs');
  });

  it('the outputs are the same set', () => {
    assert.deepEqual(Object.keys(section(THIN, 'outputs')).sort(), Object.keys(section(PRIVATE, 'outputs')).sort());
  });

  it('name and branding match, so the listing reads the same', () => {
    for (const re of [/^name: '([^']+)'/m, /^ {2}icon: '([^']+)'/m, /^ {2}color: '([^']+)'/m]) {
      assert.equal(THIN.match(re)[1], PRIVATE.match(re)[1]);
    }
  });

  it('the thin action runs the published CLI, not engine code from a checkout', () => {
    assert.match(THIN, /scripts\/run\.sh/);
    assert.doesNotMatch(THIN, /bin\/gatetest\.js|npm ci|GATETEST_HOME/);
    assert.doesNotMatch(THIN, /^\s+(-\s+)?uses:/m, 'only run: steps, so it resolves on any host');
  });
});
