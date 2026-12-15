'use strict';

// =============================================================================
// Human-judged verdicts enter the rule standing (Doctrine 16, ADR-021).
// An estate lead judged 404 blocking findings of GateTest 1.64.0 on code we did
// not write (reliability-corpus/verdicts/estate-a-2026-11-21.json). The decision
// on record: a rule in the file's `apply` list moves only when it has at least
// MIN_JUDGED judged findings (two findings must not silence a rule); below that,
// and for every rule not listed, the evidence is recorded and the rule is HELD:
// standing and effect unchanged. Protected families keep their floor.
// The pairs: n at MIN_JUDGED changes the effect, one below does not; the
// protected rules stay at warning or above; the ledger and the verdict file
// carry no private repository name, sha or path.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { generate, render, loadJudgedSources } = require(path.join(ROOT, 'scripts', 'generate-rule-standing.js'));
const { ruleIdentity } = require(path.join(ROOT, 'src', 'core', 'rule-identity.js'));

const FILE = path.join(ROOT, 'reliability-corpus', 'verdicts', 'estate-a-2026-11-21.json');
const doc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const without = generate(ROOT, { judgedSources: [] });
const withEstateOnly = generate(ROOT, { judgedSources: [doc] });
const withFile = generate(ROOT);
const DURING_GRACE = new Date('2026-12-01T00:00:00Z');
const AFTER_GRACE = new Date('2027-01-17T00:00:00Z');
const QUALITY = 'quality:console.log/debug/info found';

const stampOf = (ledger, rule, module) => standing.standingFor(rule, module, { ledger });
const effectOf = (ledger, rule, module, now) => standing.standingDecision(stampOf(ledger, rule, module), { enforce: true, now }).effect;
const rowOf = (ledger, rule) => ledger.rules.find((r) => r.ruleId === rule);

const BELOW = [['security:upstream-error-leak', 'security', 10], ['money-float:arithmetic', 'moneyFloat', 8], ['money-float:js-parse-float', 'moneyFloat', 1]];

describe('control pair 1: only a rule with enough judged findings moves', () => {
  it(`${QUALITY} (n=53 >= MIN_JUDGED) stops blocking, and says why`, () => {
    assert.equal(effectOf(without, QUALITY, 'codeQuality', DURING_GRACE), 'warn');
    assert.equal(effectOf(withFile, QUALITY, 'codeQuality', DURING_GRACE), 'not-checked');
    const row = rowOf(withFile, QUALITY);
    assert.ok(row.n >= standing.MIN_JUDGED);
    assert.match(row.reason, /not checked because it has no control pair, not because of its precision/);
    assert.equal(row.tp - (rowOf(without, QUALITY)?.tp || 0), 52);
    assert.equal(row.judged[0].real, 0);
    assert.equal(row.judged[0].acceptable, 52);
  });

  for (const [rule, module, n] of BELOW) {
    it(`${rule} (n=${n}, below MIN_JUDGED) is held: stamp and effect unchanged, evidence recorded`, () => {
      assert.ok(doc.apply.includes(rule) || rule === 'money-float:js-parse-float');
      assert.deepEqual(stampOf(withFile, rule, module), stampOf(without, rule, module));
      assert.equal(effectOf(withFile, rule, module, DURING_GRACE), 'warn', 'unproven: advisory, not blocking');
      const row = rowOf(withFile, rule);
      assert.equal(row.held.evidence.n, n);
      assert.match(row.reason, new RegExp(`held: n=${n} of the ${standing.MIN_JUDGED} needed`));
    });
  }

  function syntheticLedger(n) {
    const verdicts = Array.from({ length: n }, () => ({ module: 'lint', rule: 'lint:noisy', verdict: 'false-positive' }));
    const src = { id: 's', source: { judgedOn: '2026-11-21' }, apply: ['lint:noisy'], verdicts };
    return standing.buildLedger({ judgedSources: [src], controlPairs: new Map() });
  }
  it('an apply entry one below MIN_JUDGED does not change the effect; at MIN_JUDGED it does', () => {
    const below = syntheticLedger(standing.MIN_JUDGED - 1);
    const at = syntheticLedger(standing.MIN_JUDGED);
    assert.equal(effectOf(below, 'lint:noisy', 'lint', DURING_GRACE), 'warn', 'unproven: advisory, never blocking');
    assert.equal(effectOf(at, 'lint:noisy', 'lint', DURING_GRACE), 'not-checked');
    assert.ok(rowOf(below, 'lint:noisy').held);
    assert.equal(rowOf(at, 'lint:noisy').held, undefined);
  });
});

describe('control pair 2: protected families keep their floor under 0-real evidence', () => {
  for (const [rule, module] of [['secrets', 'secrets'], ['security:secret', 'security']]) {
    it(`${rule} stays at warning or above: a warning, never below`, () => {
      const row = rowOf(withFile, rule);
      const base = rowOf(without, rule);
      assert.ok(row.fp - (base?.fp || 0) >= 5 && row.tp - (base?.tp || 0) <= 2, 'the 0-real evidence is applied, not held');
      assert.equal(stampOf(withFile, rule, module).state, 'warning');
      assert.equal(effectOf(withFile, rule, module, DURING_GRACE), 'warn');
      assert.equal(effectOf(withFile, rule, module, AFTER_GRACE), 'warn');
    });
  }

  it('the generator floors every protected rule exactly as the runtime does', () => {
    for (const r of withFile.rules) {
      if (standing.protectedFamilyFor({ module: r.module, rule: r.ruleId })) assert.notEqual(r.standing, 'unproven', r.ruleId);
    }
    const synth = standing.buildLedger({ plantedHits: [], precisionRules: [{ rule: 'security:injection:delimiter', module: 'security', findings: 1 }], controlPairs: new Map() });
    assert.equal(rowOf(synth, 'security:injection:delimiter').standing, 'warning');
  });
});

describe('every other judged rule is held, and nothing is promoted', () => {
  const HELD = [['security:error-detail-leak', 'security'], ['hardcoded-url:localhost', 'hardcodedUrl'], ['bash-safety:pipe-true', 'bashSafety'],
    ['error-swallow:catch-noop', 'errorSwallow'], ['n-plus-one:query-in-loop', 'nPlusOne'], ['resource-leak:setinterval', 'resourceLeak']];
  for (const [rule, module] of HELD) {
    it(`${rule} stands exactly as it stood, with its evidence recorded`, () => {
      assert.deepEqual(stampOf(withFile, rule, module), stampOf(without, rule, module));
      assert.equal(effectOf(withFile, rule, module, DURING_GRACE), effectOf(without, rule, module, DURING_GRACE));
      const row = rowOf(withFile, rule);
      assert.ok(row.held && row.held.evidence.n > 0, 'held evidence is shown');
    });
  }

  it('estate-a alone promotes no rule above its baseline and changes only QUALITY', () => {
    const rank = { unproven: 0, warning: 1, proven: 2 };
    const changed = [];
    for (const r of withEstateOnly.rules) {
      const was = stampOf(without, r.ruleId, r.module);
      assert.ok(rank[r.standing] <= rank[was.state], `${r.ruleId} was promoted by estate-a`);
      if (effectOf(withEstateOnly, r.ruleId, r.module, DURING_GRACE) !== effectOf(without, r.ruleId, r.module, DURING_GRACE)) changed.push(r.ruleId);
    }
    assert.deepEqual(changed, [QUALITY]);
  });

  it('estate-a + holdout-w49 promotes no rule and moves only QUALITY plus the three holdout-judged rules', () => {
    const holdoutDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts', 'holdout-w49-2026-11-30.json'), 'utf8'));
    const withHoldout = generate(ROOT, { judgedSources: [doc, holdoutDoc] });
    const rank = { unproven: 0, warning: 1, proven: 2 };
    const changed = [];
    for (const r of withHoldout.rules) {
      const was = stampOf(without, r.ruleId, r.module);
      assert.ok(rank[r.standing] <= rank[was.state], `${r.ruleId} was promoted by holdout-w49`);
      if (effectOf(withHoldout, r.ruleId, r.module, DURING_GRACE) !== effectOf(without, r.ruleId, r.module, DURING_GRACE)) changed.push(r.ruleId);
    }
    // After stage-1 grace ended (#10843), unproven defaults to warn: estate-a moves QUALITY to not-checked,
    // holdout-w49 moves links:javascript-href (76 FP) and perf:render-blocking (499 FP) to not-checked,
    // while protected wp-php:xss-echo (25 FP) stays floored at warning with its judged evidence recorded.
    assert.deepEqual(changed, ['links:javascript-href', 'perf:render-blocking', QUALITY]);
    const wpRow = rowOf(withHoldout, 'wp-php:xss-echo');
    assert.equal(wpRow.standing, 'warning');
    assert.equal(wpRow.fp, 25);
    assert.equal(effectOf(withHoldout, 'wp-php:xss-echo', 'wordpress', DURING_GRACE), 'warn');
  });
});

describe('the verdicts file and the ledger', () => {
  it('is loaded from reliability-corpus/verdicts and the ledger equals the generator', () => {
    assert.ok(loadJudgedSources(path.join(ROOT, 'reliability-corpus')).some((s) => s.id === doc.id));
    assert.equal(fs.readFileSync(standing.DEFAULT_LEDGER_PATH, 'utf8'), render(generate(ROOT)));
  });

  it('carries the totals the judge reported', () => {
    const c = { real: 0, acceptable: 0, 'false-positive': 0 };
    for (const v of doc.verdicts) c[v.verdict] += 1;
    assert.deepEqual(c, { real: 24, acceptable: 237, 'false-positive': 143 });
    assert.equal(doc.verdicts.length, doc.source.judgedIndividually);
  });

  it('names each applied rule by the identity the runner stamps, not the report key', () => {
    const file = 'apps/x.ts';
    assert.equal(ruleIdentity({ name: `quality:console.log/debug/info found:${file}:3`, file }), QUALITY);
    assert.ok(doc.apply.includes(QUALITY));
    assert.ok(!doc.apply.includes('quality'));
    for (const v of doc.verdicts.filter((x) => x.reportRule)) assert.equal(v.reportRule, 'quality');
  });

  it('stores no file, line, code, evidence or secret value: module, rule, verdict and an opaque index only', () => {
    for (const v of doc.verdicts) {
      const keys = Object.keys(v).filter((k) => k !== 'reportRule').sort();
      assert.deepEqual(keys, ['i', 'module', 'rule', 'verdict']);
    }
  });

  const PRIVATE_NAMES = /tallrig|merjax|gluecron|5d3f8302/i;
  const PATH_LIKE = /[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|json|css|yml|yaml|sh|md|py)\b/;
  it('the verdict file names no private repository, sha or path', () => {
    const text = fs.readFileSync(FILE, 'utf8');
    assert.doesNotMatch(text, PRIVATE_NAMES);
    assert.doesNotMatch(text, PATH_LIKE);
  });

  // ruleIdentity (src/core/rule-identity.js) strips only file and line; it has no per-repo
  // normaliser, so a per-key suffix such as an env var NAME is repository data, not identity.
  // A verdict file must carry the key-free rule id (the stable-id map is a later stage, ADR-021 2.2).
  const ENV_NAME_SEGMENT = /(?:^|:)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?::|$)/;
  const carriesEnvName = (rule) => ENV_NAME_SEGMENT.test(rule) || /^env-vars:missing-from-example:/.test(rule);
  it('no verdict file in reliability-corpus/verdicts carries a per-repo name in a rule id', () => {
    const dir = path.join(ROOT, 'reliability-corpus', 'verdicts');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length > 0);
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      for (const v of d.verdicts) {
        assert.equal(ruleIdentity({ name: v.rule }), v.rule, `${f}: ${v.rule}`);
        assert.ok(!carriesEnvName(v.rule), `${f}: rule id carries an env var name: ${v.rule}`);
      }
      for (const a of d.apply || []) assert.ok(!carriesEnvName(a), `${f}: apply carries an env var name`);
    }
  });
  it('control: a rule id with an env var name suffix is caught; the key-free id is not', () => {
    assert.ok(carriesEnvName('env-vars:missing-from-example:SOME_ENV_NAME'));
    assert.ok(carriesEnvName('x:y:SOME_ENV_NAME'));
    assert.ok(!carriesEnvName('env-vars:missing-from-example'));
    assert.ok(!carriesEnvName('data:pii:PII in logs'));
    assert.ok(!carriesEnvName('a11y:reduced-motion-css'));
  });

  it('the generated ledger carries no private repository name, sha or path', () => {
    for (const r of withFile.rules) {
      const row = JSON.stringify(r);
      assert.doesNotMatch(row, PRIVATE_NAMES, r.ruleId);
      assert.doesNotMatch(row, PATH_LIKE, r.ruleId);
    }
    assert.doesNotMatch(JSON.stringify(withFile.judgedRulesSkippedUnstableId || ''), PRIVATE_NAMES);
  });

  it('every judged row has a rule id of a stable shape, or is named in apply', () => {
    for (const r of withFile.rules.filter((x) => x.judged)) {
      if (doc.apply.includes(r.ruleId)) continue;
      assert.match(r.ruleId, /^[a-z][a-z0-9-]*(:[a-z0-9._-]+){0,2}$/, r.ruleId);
      assert.doesNotMatch(r.ruleId, /\d{4,}/, 'no model id or date in a rule id');
      assert.doesNotMatch(r.ruleId, PATH_LIKE);
    }
  });
});
