/**
 * One baseline vocabulary (docs/onboarding-audit/05-synthesis.md §3 and §7,
 * PR 8): the CLI recap, the baseline wizard and the website all name the
 * same two commands — `gatetest baseline --init` to capture, and the npx
 * line for CI — and none of them hand a customer a command that cannot run
 * on their machine (`node bin/gatetest.js`, a curl installer from a private
 * repository) or a page that says the public App is in private beta.
 *
 * The wizard and recap outputs are held to inline snapshots: a wording
 * change has to be made here on purpose, in the same commit.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { recapLines, projectArgForCi, GRACE_PERIOD_DAYS } = require('../bin/gatetest-baseline');
const { plainSummaryLines } = require('../src/core/plain-summary');
const inv = require('../src/core/cli-invocation');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the wizard snapshot prints the npx CI line, not a path inside this repo', () => {
  const recap = {
    captured: 3,
    byModule: { secrets: 2, lint: 1 },
    path: '/work/app/.gatetest/baseline.json',
    reportOnlyUntil: '2026-10-22',
    configSnippet: { reportOnlyUntil: '2026-10-22' },
    ciLine: inv.ciScanLine({ suite: 'standard' }),
  };
  assert.equal(recapLines(recap).join('\n'), [
    '',
    '[GateTest] Baseline captured: 3 finding(s) grandfathered.',
    '[GateTest] Written to: /work/app/.gatetest/baseline.json',
    '',
    '  Per module:',
    '       2  secrets',
    '       1  lint',
    '',
    '[GateTest] Commit .gatetest/baseline.json — later runs only fail on NEW findings.',
    '',
    `[GateTest] Optional: a ${GRACE_PERIOD_DAYS}-day report-only grace period while your team triages the rest.`,
    '[GateTest] Add to .gatetest.json:',
    '',
    '  {',
    '    "reportOnlyUntil": "2026-10-22"',
    '  }',
    '',
    '[GateTest] Or pass it directly on the CLI: --report-only-until 2026-10-22',
    '',
    '[GateTest] CI enforces on NEW findings only once the baseline file is committed — no flag needed:',
    '  npx -p @gatetest/cli gatetest --suite standard --sarif --junit --parallel',
    '',
  ].join('\n'));
});

test('the CI line carries --project only for a project below the repository root', () => {
  const repo = path.resolve('/work/mono');
  const isRepo = (p) => p === path.join(repo, '.git');
  assert.equal(projectArgForCi(repo, isRepo), '', 'the repository root itself');
  assert.equal(projectArgForCi(path.join(repo, 'packages', 'api'), isRepo), 'packages/api');
  assert.equal(projectArgForCi(path.resolve('/elsewhere'), () => false), '', 'no repository: CI starts at its own root');
  assert.equal(inv.ciScanLine({ suite: 'full', projectArg: 'packages/api' }),
    'npx -p @gatetest/cli gatetest --suite full --sarif --junit --parallel --project packages/api');
  assert.equal(inv.ciScanLine({ suite: 'quick', projectArg: '.' }),
    'npx -p @gatetest/cli gatetest --suite quick --sarif --junit --parallel');
});

test('the "What now?" snapshot leads with baseline --init, under npx too', () => {
  const blocked = { gateStatus: 'FAILED', checks: { blockingErrors: 2, softErrors: 0, warnings: 0, baselined: 0 } };
  const whatNow = (cli) => {
    const lines = plainSummaryLines(blocked, { hasBaseline: false, diffScoped: false, cli }, { color: false });
    return lines.slice(lines.findIndex((l) => l.includes('What now?'))).join('\n');
  };
  assert.equal(whatNow('gatetest'), [
    '  What now? Pick one:',
    "    gatetest baseline --init  — turning the gate on for an existing repo? Grandfather these 2 as today's debt;",
    '                                commit .gatetest/baseline.json and from then on only NEW findings block',
    '    gatetest fix --apply      — let AI fix them, then review the diff (needs ANTHROPIC_API_KEY)',
    '    gatetest --noise          — if these look like false alarms, see which modules are noisy',
    "    add a line to .gatetestignore — permanently silence a check you've judged safe",
    '',
  ].join('\n'));
  const npx = whatNow(inv.cliPrefix({ npm_command: 'exec' }));
  assert.match(npx, /^ {4}npx -p @gatetest\/cli gatetest baseline --init {2}— turning/m);
  assert.match(npx, /^ {4}npx -p @gatetest\/cli gatetest fix --apply {6}— let AI/m, 'the reasons stay in one column');
});

test('a run with grandfathered findings names the wizard as the refresh', () => {
  const passed = { gateStatus: 'PASSED', checks: { blockingErrors: 0, softErrors: 0, warnings: 0, baselined: 4 } };
  const out = plainSummaryLines(passed, { cli: 'gatetest' }, { color: false }).join('\n');
  assert.match(out, /4 pre-existing finding\(s\) baselined — not blocking\. Refresh: gatetest baseline --init/);
  assert.doesNotMatch(out, /gatetest --baseline/);
});

test('only an npx invocation gets the npx prefix', () => {
  assert.equal(inv.cliPrefix({ npm_command: 'exec' }), 'npx -p @gatetest/cli gatetest');
  assert.equal(inv.cliPrefix({ npm_command: 'run-script' }), 'gatetest');
  assert.equal(inv.cliPrefix({}), 'gatetest');
  assert.equal(inv.NPX_GATETEST, `npx -p ${require('../package.json').name} gatetest`, 'the package name is the one npm publishes');
});

// The pages a visitor reads between the first scan and the first gated PR.
const PAGES = [
  'website/app/quickstart/page.tsx',
  'website/app/developers/page.tsx',
  'website/app/github/setup/page.tsx',
  'website/app/docs/baseline/page.tsx',
  'website/app/docs/configuration/page.tsx',
  // The landing page's FAQ answers the baseline question too — the review of
  // this PR found it still speaking the retired flag, invisible to every
  // other ratchet.
  'website/app/components/v2/Faq.tsx',
];
const RETIRED = [
  [/gatetest --baseline\b/, 'the bare --baseline flag (say `gatetest baseline --init`)'],
  [/bin\/gatetest\.js/, 'a path that only exists inside this repository'],
  [/private beta/i, '"private beta" (the App is public)'],
  [/install\.sh/, 'the curl installer from a private repository'],
  [/marketplace\/actions\/gatetest-quality-gate/, 'the unlisted Marketplace Action (404)'],
];

for (const rel of PAGES) {
  test(`${rel} speaks the one baseline vocabulary`, () => {
    const src = read(rel);
    for (const [re, why] of RETIRED) assert.doesNotMatch(src, re, `${rel} still carries ${why}`);
  });
}

test('the quickstart and /docs/baseline render the commands from the one definition', () => {
  for (const rel of ['website/app/quickstart/page.tsx', 'website/app/docs/baseline/page.tsx', 'website/app/developers/page.tsx']) {
    assert.match(read(rel), /from "@\/app\/lib\/cli-invocation"/, `${rel} must import the CLI strings, not type them`);
  }
  assert.doesNotMatch(read('bin/gatetest-baseline.js'), /node bin\/gatetest\.js/);
});
