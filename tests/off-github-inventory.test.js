'use strict';

// ============================================================================
// docs/ops/off-github.md must name every file in .github/workflows/
// ============================================================================
// Found 2026-10-16: the inventory written on 2026-10-11 had rows for 20 of
// the 28 GitHub workflows. Seven had no row at all, among them
// reliability-corpus.yml — the false-positive gate the Doctrine (§2) says CI
// runs on every push, which the Gluecron merge gate does not run. A list that
// is not checked against the directory it describes is stale the day a
// workflow is added, so this test reads both.
//
// The rules (scripts/ops/off-github-inventory.js): one row per workflow; a
// status from a fixed set; "moved" names a .gluecron/workflows file that
// exists; "blocked" names a G- capability defined in the capability table;
// every capability and every Gluecron workflow is used by some row.
// ============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  STATUSES,
  checkInventory,
  checkRepo,
  parseInventory,
  parseCapabilities,
} = require('../scripts/ops/off-github-inventory');

const REPO_ROOT = path.resolve(__dirname, '..');

/** A small, valid document in the real format; controls mutate it. */
function doc({ rows, capabilities = ['| `G-DOCKER` | Docker in steps | RUNNER.md:69 |'] }) {
  return [
    '# Off GitHub',
    '',
    '## Workflow inventory',
    '',
    '| GitHub workflow | Status | Gluecron file | Needs | What is left |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    '## Gluecron capabilities still missing',
    '',
    '| Id | Capability | Evidence |',
    '|---|---|---|',
    ...capabilities,
    '',
  ].join('\n');
}

const GOOD_ROWS = [
  '| `ci.yml` | **moved** | `.gluecron/workflows/ci.yml` | — | merge gate |',
  '| `docker-build.yml` | **blocked** | — | `G-DOCKER` | image build |',
];

function check(markdown, githubWorkflows = ['ci.yml', 'docker-build.yml'], gluecronWorkflows = ['ci.yml']) {
  return checkInventory({ markdown, githubWorkflows, gluecronWorkflows });
}

test('the real inventory names every GitHub workflow and every Gluecron workflow', () => {
  const problems = checkRepo(REPO_ROOT);
  assert.deepEqual(problems, [], `docs/ops/off-github.md is out of date:\n${problems.join('\n')}`);
});

test('the real inventory has a status for every row and uses every status word it defines', () => {
  const fs = require('node:fs');
  const markdown = fs.readFileSync(path.join(REPO_ROOT, 'docs/ops/off-github.md'), 'utf8');
  const rows = parseInventory(markdown);
  assert.ok(rows && rows.length > 0, 'inventory table parsed');
  for (const row of rows) assert.ok(Object.hasOwn(STATUSES, row.status), `${row.workflow}: ${row.status}`);
  const caps = parseCapabilities(markdown);
  assert.ok(caps && caps.length > 0, 'capability table parsed');
});

// --- control pair: the clean document passes ------------------------------

test('control: a document that names every workflow passes', () => {
  assert.deepEqual(check(doc({ rows: GOOD_ROWS })), []);
});

// --- positive controls: each defect is reported by name -------------------

test('a new GitHub workflow without a row fails and names the file', () => {
  const problems = check(doc({ rows: GOOD_ROWS }), ['ci.yml', 'docker-build.yml', 'brand-new.yml']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.github\/workflows\/brand-new\.yml has no row/);
});

test('a row for a deleted workflow fails as stale', () => {
  const problems = check(doc({ rows: GOOD_ROWS }), ['ci.yml']);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /row for docker-build\.yml, which is not in \.github\/workflows/);
});

test('"moved" must name a Gluecron file that exists', () => {
  const rows = ['| `ci.yml` | moved | `.gluecron/workflows/gone.yml` | — | x |', GOOD_ROWS[1]];
  const problems = check(doc({ rows }));
  assert.ok(problems.some((p) => /names \.gluecron\/workflows\/gone\.yml, which does not exist/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /\.gluecron\/workflows\/ci\.yml is named by no inventory row/.test(p)));
});

test('"native" is a Gluecron-born workflow: no GitHub file is required, the Gluecron file must exist', () => {
  const native = '| `born-here.yml` | native | `.gluecron/workflows/born-here.yml` | — | born on Gluecron |';
  // control: passes with no GitHub twin, and satisfies "every Gluecron workflow is named"
  assert.deepEqual(check(doc({ rows: [...GOOD_ROWS, native] }), undefined, ['ci.yml', 'born-here.yml']), []);
  // the Gluecron file must exist
  const missing = check(doc({ rows: [...GOOD_ROWS, native] }));
  assert.ok(missing.some((p) => /born-here\.yml\): names \.gluecron\/workflows\/born-here\.yml, which does not exist/.test(p)), missing.join('\n'));
  // an empty Gluecron cell is a problem that names the status
  const empty = check(doc({ rows: [...GOOD_ROWS, '| `born-here.yml` | native | — | — | x |'] }), undefined, ['ci.yml', 'born-here.yml']);
  assert.ok(empty.some((p) => /status native but the Gluecron file column is empty/.test(p)), empty.join('\n'));
  // the first cell must be the Gluecron file's own name
  const renamed = check(doc({ rows: [...GOOD_ROWS, '| `other-name.yml` | native | `.gluecron/workflows/born-here.yml` | — | x |'] }), undefined, ['ci.yml', 'born-here.yml']);
  assert.ok(renamed.some((p) => /status native but the first cell is not the Gluecron file's own name \(born-here\.yml\)/.test(p)), renamed.join('\n'));
  // a GitHub twin means it is not native
  const twin = check(doc({ rows: [...GOOD_ROWS, native] }), ['ci.yml', 'docker-build.yml', 'born-here.yml'], ['ci.yml', 'born-here.yml']);
  assert.equal(twin.length, 1, twin.join('\n'));
  assert.match(twin[0], /born-here\.yml is marked native but \.github\/workflows\/born-here\.yml exists/);
});

test('"blocked" must name a capability, and the capability must be defined', () => {
  const unnamed = check(doc({ rows: [GOOD_ROWS[0], '| `docker-build.yml` | blocked | — | — | x |'] }));
  assert.ok(unnamed.some((p) => /status blocked but no Gluecron capability/.test(p)), unnamed.join('\n'));
  const undefinedId = check(doc({ rows: [GOOD_ROWS[0], '| `docker-build.yml` | blocked | — | `G-NOPE` | x |'] }));
  assert.ok(undefinedId.some((p) => /G-NOPE is not defined/.test(p)), undefinedId.join('\n'));
});

test('an unknown status word fails', () => {
  const problems = check(doc({ rows: [GOOD_ROWS[0], '| `docker-build.yml` | not ported | — | `G-DOCKER` | x |'] }));
  assert.ok(problems.some((p) => /status "not ported" is not one of/.test(p)), problems.join('\n'));
});

test('a capability no row uses fails as an orphan', () => {
  const capabilities = ['| `G-DOCKER` | Docker | x |', '| `G-UNUSED` | nothing | x |'];
  const problems = check(doc({ rows: GOOD_ROWS, capabilities }));
  assert.deepEqual(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /G-UNUSED is named by no inventory row/);
});

test('a duplicate row fails', () => {
  const problems = check(doc({ rows: [...GOOD_ROWS, GOOD_ROWS[0]] }));
  assert.ok(problems.some((p) => /ci\.yml has a second row/.test(p)), problems.join('\n'));
});

test('a document without the inventory section is a failure, never a silent pass', () => {
  const problems = check('# Off GitHub\n\nSome prose and no table.\n');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no "## Workflow inventory" section/);
});

// --- Tallrig citations must point at real lines ----------------------------

const TALLRIG = [
  '## Tallrig — what is still on another vendor in code',
  '',
  '| Vendor | Where in code |',
  '|---|---|',
  '| Neon | `website/app/lib/db.ts:9` |',
  '',
].join('\n');

function counter(files) {
  return (file) => (Object.hasOwn(files, file) ? files[file] : null);
}

test('control: a Tallrig citation inside its file passes', () => {
  const markdown = `${doc({ rows: GOOD_ROWS })}\n${TALLRIG}`;
  const problems = checkInventory({
    markdown, githubWorkflows: ['ci.yml', 'docker-build.yml'], gluecronWorkflows: ['ci.yml'],
    lineCountOf: counter({ 'website/app/lib/db.ts': 20 }),
  });
  assert.deepEqual(problems, []);
});

test('a Tallrig citation to a moved file or past its end fails', () => {
  const markdown = `${doc({ rows: GOOD_ROWS })}\n${TALLRIG}`;
  const base = { markdown, githubWorkflows: ['ci.yml', 'docker-build.yml'], gluecronWorkflows: ['ci.yml'] };
  const gone = checkInventory({ ...base, lineCountOf: counter({}) });
  assert.equal(gone.length, 1);
  assert.match(gone[0], /cites website\/app\/lib\/db\.ts, which does not exist/);
  const short = checkInventory({ ...base, lineCountOf: counter({ 'website/app/lib/db.ts': 5 }) });
  assert.match(short[0], /db\.ts:9, but the file has 5 lines/);
});

test('a missing Tallrig section fails when citations are checked', () => {
  const problems = checkInventory({
    markdown: doc({ rows: GOOD_ROWS }), githubWorkflows: ['ci.yml', 'docker-build.yml'],
    gluecronWorkflows: ['ci.yml'], lineCountOf: counter({}),
  });
  assert.deepEqual(problems, ['docs/ops/off-github.md has no "## Tallrig" section']);
});

test('a document whose inventory table is empty is a failure', () => {
  const problems = check(doc({ rows: [] }));
  assert.match(problems[0], /"Workflow inventory" has no rows/);
});

test('diagnostics use the resolved wfDir for the scanned repo', () => {
  const rows = ['| `ci.yml` | moved | `.merjax/workflows/gone.yml` | — | x |', GOOD_ROWS[1]];
  const problems = checkInventory({
    markdown: doc({ rows }),
    githubWorkflows: ['ci.yml', 'docker-build.yml'],
    gluecronWorkflows: ['ci.yml'], // retired-ok: existing checkInventory option key
    wfDir: '.merjax/workflows',
  });
  assert.ok(problems.some((p) => /names \.merjax\/workflows\/gone\.yml, which does not exist/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /\.merjax\/workflows\/ci\.yml is named by no inventory row/.test(p)), problems.join('\n'));

  const fs = require('node:fs');
  const os = require('node:os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-off-gh-'));
  try {
    fs.mkdirSync(path.join(tmp, 'docs/ops'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.merjax/workflows'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'website/app/lib'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'website/app/lib/db.ts'), `${'line\n'.repeat(20)}`);
    fs.writeFileSync(path.join(tmp, '.github/workflows/ci.yml'), 'on: [push]\n');
    fs.writeFileSync(path.join(tmp, '.github/workflows/docker-build.yml'), 'on: [push]\n');
    fs.writeFileSync(path.join(tmp, '.merjax/workflows/ci.yml'), 'on: [push]\n');
    fs.writeFileSync(path.join(tmp, 'docs/ops/off-github.md'), `${doc({ rows })}\n${TALLRIG}`);

    const repoProblems = checkRepo(tmp);
    assert.ok(repoProblems.some((p) => /names \.merjax\/workflows\/gone\.yml, which does not exist/.test(p)), repoProblems.join('\n'));
    assert.ok(repoProblems.some((p) => /\.merjax\/workflows\/ci\.yml is named by no inventory row/.test(p)), repoProblems.join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
