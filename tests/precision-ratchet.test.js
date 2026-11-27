'use strict';
/**
 * GT-S.13 — the precision ratchet. A change may tighten a bar, never loosen
 * one (Doctrine 2: ceilings only ratchet down; Doctrine 16: a rule earns its
 * standing from evidence). The bars are judged against the PR base (the CI
 * base sha, else the merge-base with main). No base resolvable, or a bar file
 * absent there: the live test reports NOT CHECKED (skipped, loudly), never a
 * pass. The control pair below runs the same comparison on planted copies:
 * every loosening kind must fail, tightening and adding a repo must pass.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const R = require('./helpers/precision-ratchet');

const ROOT = path.join(__dirname, '..');
const corpus = () => JSON.parse(fs.readFileSync(path.join(ROOT, R.CORPUS), 'utf8'));
const ledger = () => JSON.parse(fs.readFileSync(path.join(ROOT, R.LEDGER), 'utf8'));
const consts = () => R.parseConstants(fs.readFileSync(path.join(ROOT, R.STANDING_SRC), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));

describe('precision ratchet — the live tree against its base', () => {
  const base = R.resolveBase(ROOT);
  it('no bar is looser than at the base', (t) => {
    if (!base) { t.skip('NOT CHECKED: no PR base sha and no merge-base with main'); console.log('precision-ratchet: NOT CHECKED (no base resolvable)'); return; }
    const bc = R.showAt(ROOT, base.sha, R.CORPUS);
    const bs = R.showAt(ROOT, base.sha, R.STANDING_SRC);
    if (bc === null || bs === null) { t.skip(`NOT CHECKED: a bar file is absent at ${base.sha.slice(0, 9)}`); return; }
    const bl = R.showAt(ROOT, base.sha, R.LEDGER);
    const found = [
      ...R.compareCorpus(JSON.parse(bc), corpus(), { verdicts: R.loadVerdicts(ROOT), baseDate: R.commitDate(ROOT, base.sha) }),
      ...R.compareConstants(R.parseConstants(bs), consts()),
      ...(bl === null ? [] : R.compareStanding(JSON.parse(bl), ledger())),
    ];
    assert.deepEqual(found, [], `a bar was loosened versus ${base.via} ${base.sha.slice(0, 9)}:\n  ${found.join('\n  ')}`);
  });
});

describe('precision ratchet — planted controls (copies, never the real files)', () => {
  it('the unchanged tree passes every comparison (positive control)', () => {
    assert.deepEqual(R.compareCorpus(corpus(), corpus()), []);
    assert.deepEqual(R.compareConstants(consts(), consts()), []);
    assert.deepEqual(R.compareStanding(ledger(), ledger()), []);
  });
  it('the real files are readable: every constant parses, NodeGoat has a floor, a ceiling exists', () => {
    for (const v of Object.values(consts())) assert.equal(typeof v, 'number');
    const c = corpus();
    assert.equal(typeof c.repos.find((r) => r.name === 'NodeGoat').minBlocking, 'number');
    assert.ok(c.repos.some((r) => typeof r.maxBlocking === 'number'));
  });
  it('a raised ceiling fails', () => {
    const h = clone(corpus()); const r = h.repos.find((x) => typeof x.maxBlocking === 'number'); r.maxBlocking += 1;
    assert.match(R.compareCorpus(corpus(), h).join('\n'), /maxBlocking ceiling loosened/);
  });
  it('a removed ceiling fails', () => {
    const h = clone(corpus()); delete h.repos.find((x) => typeof x.maxBlocking === 'number').maxBlocking;
    assert.equal(R.compareCorpus(corpus(), h).length, 1);
  });
  // A floor drops only with judged false-positive verdicts for the lost units (one per unit, same repo, dated on or after the base).
  const BASE_DATE = '2026-11-20';
  const fp = (o = {}) => ({ repo: 'NodeGoat', module: 'secrets', rule: 'secrets', file: 'a.yml', line: 8, verdict: 'false-positive', reason: 'no credential in the value', fixRef: '#10269', checkedOn: '2026-11-25', ...o });
  const lowered = (n) => { const h = clone(corpus()); h.repos.find((x) => x.name === 'NodeGoat').minBlocking -= n; return h; };
  const judge = (h, verdicts) => R.compareCorpus(corpus(), h, { verdicts, baseDate: BASE_DATE }).join('\n');
  it('a lowered NodeGoat floor with no verdict fails', () => {
    assert.match(R.compareCorpus(corpus(), lowered(1)).join('\n'), /NodeGoat: minBlocking floor loosened/);
    assert.match(judge(lowered(1), []), /with 0 judged false-positive verdict/);
  });
  it('a floor lowered by 2 with only 1 verdict fails', () => {
    assert.match(judge(lowered(2), [fp()]), /with 1 judged false-positive verdict.*for 2 lost unit/);
  });
  it('a verdict judged "real" does not lower the floor', () => {
    assert.match(judge(lowered(1), [fp({ verdict: 'real' })]), /floor loosened/);
  });
  it('a verdict for a different repo does not lower the floor', () => {
    assert.match(judge(lowered(1), [fp({ repo: 'flask' })]), /floor loosened/);
  });
  it('a verdict without a fixRef, a reason, a line, or dated before the base does not lower the floor', () => {
    for (const bad of [{ fixRef: '' }, { reason: ' ' }, { line: null }, { checkedOn: '2026-11-19' }, { file: '' }]) {
      assert.match(judge(lowered(1), [fp(bad)]), /floor loosened/, JSON.stringify(bad));
    }
  });
  it('two verdicts for the same unit count once', () => {
    assert.match(judge(lowered(2), [fp(), fp()]), /floor loosened/);
  });
  it('a floor removed outright fails even with verdicts', () => {
    const h = clone(corpus()); delete h.repos.find((x) => x.name === 'NodeGoat').minBlocking;
    assert.match(judge(h, [fp(), fp({ line: 9 })]), /floor loosened .* -> none/);
  });
  it('POSITIVE CONTROL: a floor lowered by 1 with one matching false-positive verdict passes; by 2 with two passes', () => {
    assert.deepEqual(R.compareCorpus(corpus(), lowered(1), { verdicts: [fp()], baseDate: BASE_DATE }), []);
    assert.deepEqual(R.compareCorpus(corpus(), lowered(2), { verdicts: [fp(), fp({ line: 9 })], baseDate: BASE_DATE }), []);
  });
  it('a raised ceiling fails even with verdicts', () => {
    const h = lowered(1); const r = h.repos.find((x) => typeof x.maxBlocking === 'number'); r.maxBlocking += 1;
    assert.match(judge(h, [fp()]), /maxBlocking ceiling loosened/);
  });
  it('a deleted repo fails', () => {
    const h = clone(corpus()); h.repos.splice(0, 1);
    assert.match(R.compareCorpus(corpus(), h).join('\n'), /corpus repo removed/);
  });
  it('a lowered ceiling, a raised floor and an added repo pass (tightening)', () => {
    const h = clone(corpus());
    const r = h.repos.find((x) => x.maxBlocking > 0); r.maxBlocking -= 1;
    h.repos.find((x) => x.name === 'NodeGoat').minBlocking += 1;
    h.repos.push({ name: 'new-repo', maxBlocking: 99 });
    assert.deepEqual(R.compareCorpus(corpus(), h), []);
  });
  it('each standing constant moved in the loosening direction fails; tightening passes', () => {
    const b = consts();
    for (const name of Object.keys(b)) {
      assert.equal(R.compareConstants(b, { ...b, [name]: b[name] - 0.01 }).length, 1, `${name} lowered`);
      assert.deepEqual(R.compareConstants(b, { ...b, [name]: b[name] + 1 }), [], `${name} raised`);
    }
    assert.equal(R.compareConstants(b, { ...b, MIN_JUDGED: null }).length, 1);
  });
  it('the constants parse from source text shaped like rule-standing.js', () => {
    assert.deepEqual(R.parseConstants('const Z = 1.96;\nconst MIN_JUDGED = 20;\nconst PROVEN_BOUND = 0.95;\nconst WARNING_BOUND = 0.8;\n'), { MIN_JUDGED: 20, PROVEN_BOUND: 0.95, WARNING_BOUND: 0.8, Z: 1.96 });
  });
  it('a promotion with no new judged evidence fails; with new evidence it passes', () => {
    const b = { rules: [{ ruleId: 'x:y', standing: 'warning', n: 5 }, { ruleId: 'a:b', standing: 'proven', n: 30 }] };
    const same = { rules: [{ ruleId: 'x:y', standing: 'proven', n: 5 }, { ruleId: 'a:b', standing: 'proven', n: 30 }] };
    assert.match(R.compareStanding(b, same).join(), /x:y: standing warning -> proven with no new judged evidence/);
    const more = { rules: [{ ruleId: 'x:y', standing: 'proven', n: 25 }, { ruleId: 'a:b', standing: 'proven', n: 30 }] };
    assert.deepEqual(R.compareStanding(b, more), []);
    const demoted = { rules: [{ ruleId: 'x:y', standing: 'unproven', n: 5 }, { ruleId: 'a:b', standing: 'warning', n: 30 }] };
    assert.deepEqual(R.compareStanding(b, demoted), [], 'a demotion is never a loosening');
    assert.equal(R.compareStanding({ rules: [] }, { rules: [{ ruleId: 'n:r', standing: 'proven', n: 0 }] }).length, 1);
    // A new rule with a control pair starts at warning with no evidence (it had no bar before); without one it may not.
    assert.deepEqual(R.compareStanding({ rules: [] }, { rules: [{ ruleId: 'n:r', standing: 'warning', controlPair: true, n: 0 }] }), []);
    assert.equal(R.compareStanding({ rules: [] }, { rules: [{ ruleId: 'n:r', standing: 'warning', controlPair: false, n: 0 }] }).length, 1);
    assert.equal(R.compareStanding({ rules: [] }, { rules: [{ ruleId: 'n:r', standing: 'proven', controlPair: true, n: 0 }] }).length, 1);
  });
  it('evasion 2: a renamed top-level rules key fails at head and at base (never compares [])', () => {
    const l = ledger();
    const renamed = { ...clone(l), rulez: l.rules }; delete renamed.rules;
    assert.match(R.compareStanding(l, renamed).join(), /head ledger: `rules` is missing/);
    assert.match(R.compareStanding(renamed, l).join(), /base ledger: `rules` is missing/);
    assert.match(R.compareStanding(l, { rules: 'x' }).join(), /not an array/);
  });
  it('evasion 3: an unknown standing string fails, naming the rule and the value', () => {
    const h = clone(ledger()); h.rules[0].standing = 'Proven';
    const msg = R.compareStanding(ledger(), h).join();
    assert.ok(msg.includes(`${h.rules[0].ruleId}: unknown standing "Proven"`), msg);
    const b = clone(ledger()); b.rules[0].standing = 'Proven';
    assert.match(R.compareStanding(b, ledger()).join(), /unknown standing "Proven" in the base ledger/);
  });
  it('evasion 1: a hand-promoted rule with a bumped n is caught by the generator-equality test, asserted directly here', () => {
    // The ledger equals its generator's output (tests/rule-standing.test.js, one definition: Doctrine 4).
    // A bumped n makes the ratchet pass (new evidence by count), so the sync test is what closes it.
    const { generate, render } = require(path.join(ROOT, 'scripts', 'generate-rule-standing.js'));
    assert.equal(fs.readFileSync(path.join(ROOT, R.LEDGER), 'utf8'), render(generate()), 'run: node scripts/generate-rule-standing.js');
    // Control: the planted bump (promote + n+1) passes the ratchet comparison but not the equality.
    const h = clone(ledger()); const r = h.rules.find((x) => x.standing === 'unproven');
    r.standing = 'proven'; r.n = (r.n || 0) + 1;
    assert.deepEqual(R.compareStanding(ledger(), h), [], 'ratchet alone is fooled by a bumped n');
    assert.notEqual(JSON.stringify(h), JSON.stringify(ledger()));
    assert.notEqual(render(h), render(generate()), 'the generator equality catches the planted bump');
  });
  it('no base resolvable reports null, never a pass value', () => {
    assert.equal(R.resolveBase(require('os').tmpdir(), {}), null);
  });
});
