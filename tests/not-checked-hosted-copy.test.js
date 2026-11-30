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
