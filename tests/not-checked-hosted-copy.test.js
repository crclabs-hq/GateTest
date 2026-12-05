// =============================================================================
// A module that could not look here is never "All N modules passed" on the
// GitHub status or comment, its reason is vendor-neutral, and a cut reason
// never ends mid-token (Doctrine 1, 6; public copy is vendor-neutral).
// Every case runs through the REAL translateResult, never a hand-built module.
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { translateResult } = require('../website/app/lib/cli-engine-runner');
const { buildDescription, buildMarkdownComment } = require('../website/app/lib/github-callback');
const { notCheckedSentence, notCheckedModulesOf } = require('../website/app/lib/gate-verdict');
const { FORBIDDEN, GLOBAL_ALLOW } = require('./helpers/vendor-names');

const engineModule = (module, extra) => ({ module, status: 'passed', passed: 1, errors: 0, warnings: 0, info: 0, checks: [], duration: 1, ...extra });
const resultOf = (...mods) => ({ totalIssues: 0, modules: mods.map(translateResult) });
const cveNotChecked = engineModule('cveFeed', { status: 'passed', skipKind: 'not_checked', skipped: 'NOT CHECKED: 2 advisories without detail' });
const neutralOf = (text) => GLOBAL_ALLOW.reduce((t, a) => t.split(a).join(' '), text);
const comment = (r) => buildMarkdownComment('o/r', 'a'.repeat(40), r, null, 'strict');

describe('GitHub status and comment name a module that could not look', () => {
  it('a clean run plus a not-checked cveFeed is never "All N modules passed"', () => {
    const r = resultOf(engineModule('syntax'), cveNotChecked);
    const d = buildDescription(r, 'strict');
    assert.doesNotMatch(d, /^All \d+ modules? passed/);
    assert.match(d, /1 not checked/);
    assert.match(d, /cveFeed/);
  });

  it('the comment lists the module and its reason under "Not checked"', () => {
    assert.match(comment(resultOf(engineModule('syntax'), cveNotChecked)), /\*\*Not checked:\*\* `cveFeed` \(2 advisories without detail\)/);
  });

  it('control: a clean run with nothing not-checked still says "All 2 modules passed"', () => {
    assert.match(buildDescription(resultOf(engineModule('syntax'), engineModule('secrets')), 'strict'), /^All 2 modules passed/);
  });

  it('control: a not-applicable skip is not named as not checked', () => {
    const r = resultOf(engineModule('syntax'), engineModule('bundleSize', { status: 'skipped', skipKind: 'not_applicable', skipped: 'not applicable: no build output' }));
    assert.strictEqual(notCheckedModulesOf(r).length, 0);
    assert.doesNotMatch(buildDescription(r, 'strict'), /not checked/i);
  });
});

describe('a not-checked reason is customer copy', () => {
  it('a reason naming a vendor or key variable becomes neutral text', () => {
    for (const raw of ['NOT CHECKED: AI code review skipped — set ANTHROPIC_API_KEY to enable', 'NOT CHECKED: Agentic exploration skipped — set the Claude key']) {
      const r = resultOf(engineModule('aiReview', { status: 'skipped', skipKind: 'not_checked', reasonKind: 'ai-unavailable', skipped: raw }));
      const s = notCheckedSentence(r);
      assert.match(s, /AI review was not available on this scan/);
      assert.doesNotMatch(neutralOf(s), FORBIDDEN);
      assert.doesNotMatch(comment(r), /ANTHROPIC|claude/i);
      const bare = notCheckedSentence(resultOf(engineModule('someOther', { status: 'skipped', skipKind: 'not_checked', skipped: raw })));
      assert.match(bare, /`someOther` \(not checked on this scan\)/, 'control: a module with no kind is not said to be about AI because its words name a key');
    }
  });

  it('a long reason is cut on a token boundary, never mid-token', () => {
    const long = `NOT CHECKED: ${'x'.repeat(145)} lodash@4.17.20 GHSA-35jh-r3h4-6jhm and more`;
    const [m] = notCheckedModulesOf(resultOf(engineModule('cveFeed', { skipKind: 'not_checked', skipped: long })));
    assert.match(m.reason, / …$/);
    assert.ok(!/lodash@4\.?\s?…$/.test(m.reason), m.reason);
    assert.ok(long.includes(m.reason.replace(/ …$/, '')), 'the kept text is a prefix of the reason');
  });

  it('control: a short reason is kept whole', () => {
    const [m] = notCheckedModulesOf(resultOf(cveNotChecked));
    assert.strictEqual(m.reason, '2 advisories without detail');
  });
});

// A module that could not look at PART of its job says so whatever else it found: the engine's own markers
// (src/core/not-checked.js) carried through the real translateResult to every hosted surface.
const { partialReasons, partialMarkers } = require('../src/core/not-checked');
const { customerModules } = require('../website/app/lib/customer-scan-payload');
const { computeGateVerdict } = require('../website/app/lib/gate-verdict');
const { buildGluecronPayload: hostPayload } = require('../website/app/lib/gluecron-callback'); // retired-ok: compatibility identifiers

const marker = (message, extra = {}) => ({ name: 'm:not-checked', passed: true, severity: 'info', notChecked: true, partial: true, message, ...extra });
const CUT = 'src/a.js: SSRF data flow NOT CHECKED to completion for 2 loop/switch statement(s) (line 4, 9): the file reached the analysis work budget (20000 steps). Findings reported for this file stand.';
const finding = (severity) => ({ name: 'ssrf:tainted-url:src/b.js:3', passed: false, severity, message: 'x', file: 'src/b.js', line: 3 });
const COUNTS = { error: { errors: 1, status: 'failed' }, warning: { warnings: 1 }, info: { infoFindings: 1 } };
const partialModule = (severity, markers) => engineModule('ssrf', { ...COUNTS[severity], checks: [...markers, ...(severity ? [finding(severity)] : [])] });
const SAID = /`ssrf` \(reached its work limit before finishing\)/;

describe('a partial not-checked marker is carried beside any finding', () => {
  for (const severity of ['error', 'warning', 'info', null]) {
    const label = severity || 'no finding';
    const r = { ...resultOf(engineModule('syntax'), partialModule(severity, [marker(CUT)])), totalIssues: severity && severity !== 'info' ? 1 : 0 };
    it(`${label}: the sentence, the comment, the verdict and the customer JSON all name it and its true reason`, () => {
      assert.match(notCheckedSentence(r), SAID);
      assert.match(comment(r), /\*\*Not checked:\*\* `ssrf` \(reached its work limit before finishing\)/);
      assert.match(computeGateVerdict(r, 'strict').reason, SAID);
      const [, json] = customerModules(r.modules);
      assert.equal(json.notChecked, 'reached its work limit before finishing');
      assert.doesNotMatch(JSON.stringify([notCheckedSentence(r), comment(r), json]), /timed out|20000/);
    });
    it(`${label}: the 140-character status counts it, and never says all passed`, () => {
      assert.match(buildDescription(r, 'strict'), /1 not checked/);
      assert.doesNotMatch(buildDescription(r, 'strict'), /^All /);
    });
    it(`control, ${label}: the same module with no marker says nothing is unchecked`, () => {
      const clean = { ...resultOf(engineModule('syntax'), partialModule(severity, [])), totalIssues: r.totalIssues };
      assert.equal(notCheckedSentence(clean), null);
      assert.doesNotMatch(comment(clean), /\*\*Not checked:\*\*/);
      assert.equal(customerModules(clean.modules)[1].notChecked, undefined);
      assert.doesNotMatch(buildDescription(clean, 'strict'), /not checked/);
    });
  }

  it('the Merjax summary of a passing scan with a warning names it', () => {
    const r = { ...resultOf(partialModule('warning', [marker(CUT)])), totalIssues: 1, tier: 'full' };
    const payload = hostPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/heads/main', scanResult: r, mode: 'strict' });
    assert.match(payload.summary, SAID);
  });

  it('through the real runner: a module that hit its work budget and still reports a warning', async () => {
    const { GateTest } = require('../src/index');
    const { makeTempDir } = require('./helpers/tmp-dir');
    const gt = new GateTest(makeTempDir('gt-partial-'), { silent: true }).init();
    gt.registry.get('ssrf').run = async (result) => {
      result.addCheck('ssrf:not-checked:a.js', true, { severity: 'info', notChecked: true, partial: true, message: CUT });
      result.addCheck('ssrf:tainted-url:b.js:3', false, { severity: 'warning', file: 'b.js', line: 3, message: 'x' });
    };
    const log = console.log; console.log = () => {}; const prev = process.exitCode;
    let summary;
    try { summary = await gt.runModules(['ssrf']); } finally { console.log = log; process.exitCode = prev; }
    assert.deepEqual(summary.skippedNotChecked.map((m) => [m.module, m.kind]), [['ssrf', 'partial']]);
    const m = translateResult(summary.results.find((r) => r.module === 'ssrf'));
    assert.equal(m.status, 'passed');
    assert.match(notCheckedSentence({ modules: [m] }), SAID);
  });

  it('every marker is carried, each with its own reason, once', () => {
    const texts = [CUT, CUT.replace('src/a.js', 'src/c.js'), 'Security scan stopped at its time budget (12s of the module\'s 15s): 4 file(s) not analysed; not run at all: dependency rules in package.json.', 'PHP/WordPress AST checks incomplete (reached 2000-file PHP AST cap)'];
    const r = resultOf(engineModule('security', { warnings: 1, checks: texts.map((t) => marker(t)) }));
    assert.match(notCheckedSentence(r), /`security` \(reached its work limit before finishing; timed out before finishing; could not read part of its input\)/);
    assert.match(comment(r), /`security` \(reached its work limit before finishing; timed out before finishing; could not read part of its input\)/);
    assert.deepEqual(partialReasons([marker(CUT), marker(`NOT CHECKED: ${CUT}`)]), [CUT]);
    const [json] = customerModules(r.modules);
    assert.equal(customerModules([json])[0].notChecked, json.notChecked, 'mapping the mapped text changes nothing');
  });

  it("php's failed-info marker counts, in the engine's list too", () => {
    const m = marker('PHP/WordPress AST checks incomplete (2 unreadable dir(s): a, b)', { passed: false });
    assert.equal(partialMarkers([m]).length, 1);
    assert.match(notCheckedSentence(resultOf(engineModule('php', { warnings: 1, checks: [m] }))), /`php` \(could not read part of its input\)/);
  });

  it('a long path cannot hide the reason, and a module that crashed keeps its crash sentence', () => {
    const long = resultOf(partialModule('warning', [marker(CUT.replace('src/a.js', `${'d/'.repeat(120)}a.js`))]));
    assert.match(notCheckedSentence(long), SAID);
    const crashed = translateResult(engineModule('ssrf', { status: 'failed', error: 'boom', checks: [marker(CUT)] }));
    assert.ok(crashed.crashed && !crashed.notChecked);
  });

  it('more markers than a stored row holds are counted, not dropped', () => {
    const many = translateResult(engineModule('security', { warnings: 1, checks: Array.from({ length: 60 }, (_, i) => marker(`f${i}.js: the file reached the work budget`)) }));
    assert.equal(many.notCheckedReasons.length, 51);
    assert.match(customerModules([many])[0].notChecked, /10 more parts not checked/);
  });

  it('control: a marker that is not partial, or a real failure carrying the flags, is not one', () => {
    assert.deepEqual(partialReasons([{ ...marker(CUT), partial: undefined }, { ...marker(CUT), passed: false, severity: 'error' }]), []);
  });
});
