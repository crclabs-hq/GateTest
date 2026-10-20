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

// =============================================================================
// Status honesty (independent review of Gluecron #6535, 2026-10-16).
//
// The decision (2026-10-16, Craig) is a public repository at SOURCE.json
// "repo". On 2026-10-20 `curl -s -o /dev/null -w '%{http_code}'
// https://gluecron.com/crclabs-hq/GateTest` printed 404: the repository was
// built and tagged locally and never pushed. The in-tree documents said it
// was live ("resolves to", "now belongs to", "(public)", "mirrored to GitHub
// for the Marketplace") — a claim about a URL that returned 404.
//
// SOURCE.json "status" is the one switch. While it is "not-published" every
// document that names the repository must say "Not live yet" and must not use
// a present-tense claim; flipping it to "published" is a deliberate edit that
// also removes the banners. The CLAIMS fixtures are the pre-fix sentences: the
// probe must flag each of them, or the guard below is silence.
// =============================================================================

const NOT_LIVE = 'Not live yet';
const CLAIM_FILES = [
  'action.yml',
  'docs/marketplace/THIN-ACTION.md',
  'docs/ops/off-github.md',
  'docs/marketplace/DISTRIBUTION-CHANNELS.md',
];
const LIVE_CLAIMS = [
  /resolves\s+to\s+a\s+thin\s+public\s+repository/i,
  /now\s+belongs\s+to\s+a\s+thin\s+public\s+repository/i,
  /tagged\s+`v1`\s+there,\s+mirrored\s+to\s+GitHub/i,
  /\*\*moved\s+2026-10-16\s+\(Craig\)\*\*\s+—\s+the\s+published\s+action\s+is/i,
  /\|\s*Repository\s*\|\s*`https:\/\/gluecron\.com\/crclabs-hq\/GateTest`\s*\(public\)/,
];
/** The present-tense live claims in a text. */
const liveClaims = (text) => LIVE_CLAIMS.filter((re) => re.test(text)).map(String);

describe('thin action: no document claims the repository is live while it is not', () => {
  it('SOURCE.json carries the one status switch, with the measurement behind it', () => {
    assert.ok(['not-published', 'published'].includes(SOURCE.status), `status is ${JSON.stringify(SOURCE.status)}`);
    assert.match(SOURCE.statusMeasured || '', /^\d{4}-\d{2}-\d{2}: .+ -> HTTP \d{3}$/, 'statusMeasured quotes the date, URL and status code');
  });

  it('control: each pre-fix sentence IS flagged by the probe (it is not blind)', () => {
    const preFix = [
      '# `uses: crclabs-hq/GateTest@v1` line. PUBLISHED HOME (2026-10-16): customers\' `uses: crclabs-hq/GateTest@v1`\n# resolves to a thin public repository that runs @gatetest/cli from npm',
      '`uses: crclabs-hq/GateTest@v1` now\nbelongs to a thin public repository on Gluecron',
      'a thin public repository on Gluecron (`action.yml` + a wrapper running `@gatetest/cli` from npm; no engine), tagged `v1` there, mirrored to GitHub for the Marketplace.',
      '**moved 2026-10-16 (Craig)** — the published action is a thin public repository',
      '| Repository | `https://gluecron.com/crclabs-hq/GateTest` (public) |',
    ];
    for (const text of preFix) assert.ok(liveClaims(text).length >= 1, `not flagged: ${text}`);
    assert.deepEqual(liveClaims('A thin public repository is planned; Not live yet.'), [], 'control: a status-honest sentence is not flagged');
  });

  for (const file of CLAIM_FILES) {
    it(`${file} says the repository is "${NOT_LIVE}" and makes no present-tense live claim (status ${SOURCE.status})`, () => {
      const text = read(file);
      if (SOURCE.status === 'published') {
        assert.ok(!text.includes(NOT_LIVE), `${file} still carries the "${NOT_LIVE}" banner after status was set to published`);
        return;
      }
      assert.ok(text.includes(NOT_LIVE), `${file} names the thin repository but does not say "${NOT_LIVE}"`);
      assert.deepEqual(liveClaims(text), [], `${file} claims the repository is live: SOURCE.json status is "not-published"`);
    });
  }
});
