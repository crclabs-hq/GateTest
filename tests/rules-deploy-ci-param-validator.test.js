// =============================================================================
// rules-deploy-ci-param-validator.test.js — RULES-DEPLOY 5
//
// ciParamValidator validated only LOCAL actions and still reported
// `ci-param-validator:clean` when every `uses:` was external: a workflow with
// `actions/setup-node@v4` + `node-versoin: 20` passed as "clean". It now says
// what it checked (N validated, M external NOT CHECKED, listed), is "clean"
// only when at least one action was validated, and knows the inputs of the most
// used first-party actions (table sourced from each action.yml, dated in the
// module).
//
// Control pair (Doctrine 3): the typo fires, the correct input stays quiet.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const CiParamValidator = require('../src/modules/ci-param-validator');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

async function scan(files) {
  const tmp = makeTempDir('gt-rules-ciparam-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const r = makeResult();
  await new CiParamValidator().run(r, { projectRoot: tmp });
  return {
    unknown: r.checks.filter(c => !c.passed && c.name.includes(':unknown-input:')),
    clean: r.checks.find(c => c.name === 'ci-param-validator:clean'),
    notChecked: r.checks.find(c => c.notChecked === true),
    r,
  };
}

const wf = (steps) => `jobs:\n  build:\n    steps:\n${steps}`;

describe('ciParamValidator: first-party action inputs are checked', () => {
  test('fires: node-versoin on actions/setup-node@v4, with a did-you-mean', async () => {
    const { unknown, clean } = await scan({
      '.github/workflows/ci.yml': wf('      - uses: actions/setup-node@v4\n        with:\n          node-versoin: 20\n'),
    });
    assert.strictEqual(unknown.length, 1);
    assert.match(unknown[0].message, /node-version/);
    assert.match(unknown[0].message, /Did you mean `node-version`/);
    assert.strictEqual(clean, undefined);
  });

  test('quiet: the correct input on every table action is clean and says what was validated', async () => {
    const { unknown, clean } = await scan({
      '.github/workflows/ci.yml': wf([
        '      - uses: actions/checkout@v4', '        with:', '          fetch-depth: 0',
        '      - uses: actions/setup-node@v4', '        with:', '          node-version: 20', '          cache: npm',
        '      - uses: actions/setup-python@v5', '        with:', '          python-version: "3.12"',
        '      - uses: actions/cache@v4', '        with:', '          path: ~/.npm', '          key: k',
        '      - uses: actions/upload-artifact@v4', '        with:', '          name: a', '          path: out',
        '      - uses: actions/download-artifact@v4', '        with:', '          name: a', '',
      ].join('\n')),
    });
    assert.deepStrictEqual(unknown, []);
    assert(clean && clean.passed);
    assert.match(clean.message, /6 /);
    assert.match(clean.message, /validated/i);
  });

  test('fires: a typo on each of the other table actions', async () => {
    const cases = [
      ['actions/checkout@v4', 'fetch-deph'],
      ['actions/setup-python@v5', 'python-verison'],
      ['actions/cache@v4', 'restore-key'],
      ['actions/upload-artifact@v4', 'retention-day'],
      ['actions/download-artifact@v4', 'merge-multple'],
    ];
    for (const [uses, key] of cases) {
      const { unknown } = await scan({ '.github/workflows/ci.yml': wf(`      - uses: ${uses}\n        with:\n          ${key}: x\n`) });
      assert.strictEqual(unknown.length, 1, `${uses} ${key}`);
    }
  });
});

describe('ciParamValidator: it says what it did not check', () => {
  test('fires: all-external workflow of unknown actions is NOT CHECKED (listed), never clean', async () => {
    const { clean, notChecked, r } = await scan({
      '.github/workflows/ci.yml': wf('      - uses: softprops/action-gh-release@v2\n        with:\n          fiels: x\n      - uses: actions/github-script@v7\n'),
    });
    assert.strictEqual(clean, undefined);
    assert(notChecked, 'a not-checked check is emitted');
    assert.match(notChecked.message, /softprops\/action-gh-release@v2/);
    assert.match(notChecked.message, /actions\/github-script@v7/);
    assert(!r.checks.some(c => c.name === 'ci-param-validator:clean'));
  });

  test('fires: a SHA-pinned or unknown-major table action is not verified against the table', async () => {
    const { notChecked } = await scan({
      '.github/workflows/ci.yml': wf('      - uses: actions/setup-node@8f152de45cc393bb48ce5d89d36b731f54556e65\n      - uses: actions/checkout@v99\n'),
    });
    assert(notChecked);
    assert.match(notChecked.message, /actions\/checkout@v99/);
  });

  test('quiet: local action validated + external listed -> clean names both counts', async () => {
    const { clean, unknown } = await scan({
      '.github/workflows/ci.yml': wf('      - uses: ./actions/mine\n        with:\n          token: t\n      - uses: softprops/action-gh-release@v2\n'),
      'actions/mine/action.yml': 'name: m\ninputs:\n  token:\n    required: true\nruns:\n  using: node20\n  main: i.js\n',
    });
    assert.deepStrictEqual(unknown, []);
    assert(clean && clean.passed);
    assert.match(clean.message, /1 local/);
    assert.match(clean.message, /softprops\/action-gh-release@v2/);
    assert.match(clean.message, /NOT CHECKED/);
  });

  test('fires: a job-level reusable-workflow call is counted and listed NOT CHECKED, not "no uses: steps"', async () => {
    const { clean, notChecked, r } = await scan({
      '.github/workflows/ci.yml': 'jobs:\n  call:\n    uses: org/repo/.github/workflows/build.yml@v1\n    with:\n      target: x\n  other:\n    steps:\n      - run: echo hi\n',
    });
    assert.strictEqual(clean, undefined);
    assert(notChecked);
    assert.match(notChecked.message, /org\/repo\/\.github\/workflows\/build\.yml@v1/);
    assert(!r.checks.some(c => c.name === 'ci-param-validator:no-uses-steps'));
  });

  test('quiet: a job-level call beside a validated step lists the call in the clean message; a step `uses:` is not mistaken for a job call', async () => {
    const { clean } = await scan({
      '.github/workflows/ci.yml': 'jobs:\n  call:\n    uses: ./.github/workflows/build.yml\n  b:\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n',
    });
    assert(clean && clean.passed);
    assert.match(clean.message, /1 action\(s\) validated/);
    assert.match(clean.message, /\.github\/workflows\/build\.yml/);
  });

  test('fires: .merjax/workflows is read too (same step syntax)', async () => {
    const { unknown } = await scan({
      '.merjax/workflows/ci.yml': wf('      - uses: actions/setup-node@v4\n        with:\n          node-versoin: 20\n'),
    });
    assert.strictEqual(unknown.length, 1);
    assert.match(unknown[0].file, /^\.merjax\/workflows\/ci\.yml$/);
  });

  test('fires: .gluecron/workflows is read too (same step syntax)', async () => {
    const { unknown } = await scan({
      '.gluecron/workflows/ci.yml': wf('      - uses: actions/setup-node@v4\n        with:\n          node-versoin: 20\n'),
    });
    assert.strictEqual(unknown.length, 1);
    assert.match(unknown[0].file, /^\.gluecron\/workflows\/ci\.yml$/);
  });

  test('quiet: a workflow with no uses: steps is not applicable, not clean', async () => {
    const { clean, r } = await scan({ '.github/workflows/ci.yml': wf('      - run: echo hi\n') });
    assert.strictEqual(clean, undefined);
    assert(r.checks.some(c => c.notApplicable === true && c.passed));
  });
});
