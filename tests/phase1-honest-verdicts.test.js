'use strict';

/**
 * Phase 1 "honest verdicts": control pairs for the four fixes.
 *   1. a sovereign run that left source files unparsed is never PASSED or signed PASSED
 *   2. a pack's self-declared standing never grants blocking; only the measured ledger does
 *   3. synthetic calibration never blocks (customer invariants still may)
 *   4. a config owner marker is not a licence; our own first-party grant is
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { runSovereignGate } = require('../src/core/sovereign-gate');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');
const { evaluateSovereignPolicyDecision } = require('../src/core/sovereign-policy');
const { calibrateSovereignProvers } = require('../src/core/sovereign-calibration');
const licensed = require('../src/core/licensed-modules');
const { FIRST_PARTY_OWNER } = require('../src/core/admin-override');

const JSX = 'export default function A() { return <div className="x">hi</div>; }\n';
const CLEAN_JS = 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n';
const SQLI_JS = 'async function bad(req, db) {\n  const id = req.query.id;\n  return db.query("SELECT * FROM users WHERE id = " + id);\n}\nmodule.exports = { bad };\n';

function repo(files) {
  const dir = makeTempDir('gt-phase1-');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

describe('1. unparsed source files are never a PASSED verdict', () => {
  it('two JSX files the parser cannot read: NOT_CHECKED, exit 2, nothing counted as scanned, attestation not PASSED', () => {
    const kp = generateAttestationKeypair();
    const r = runSovereignGate({ dir: repo({ 'a.jsx': JSX, 'b.jsx': JSX }), keyPem: kp.privateKeyPem });
    assert.equal(r.verdict, 'NOT_CHECKED');
    assert.equal(r.exitCode, 2);
    assert.equal(r.summary.filesScanned, 0);
    assert.equal(r.notChecked.length, 2);
    assert.equal(JSON.parse(Buffer.from(r.attestation.payload, 'base64').toString()).predicate.verdict, 'NOT_CHECKED');
  });

  it('control: a directory of parseable clean files is still PASSED, exit 0', () => {
    const r = runSovereignGate({ dir: repo({ 'a.js': CLEAN_JS, 'b.js': CLEAN_JS }) });
    assert.equal(r.verdict, 'PASSED');
    assert.equal(r.exitCode, 0);
    assert.equal(r.summary.filesScanned, 2);
    assert.equal(r.notChecked.length, 0);
  });

  it('control: a real blocking finding plus one unparsed file is BLOCKED (blocked wins over not-checked)', () => {
    const ledger = { rules: [{ ruleId: 'taint:sql-query', tp: 200, fp: 0, controlPairs: 1 }] };
    const r = runSovereignGate({ dir: repo({ 'bad.js': SQLI_JS, 'a.jsx': JSX }), ledger });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.exitCode, 1);
    assert.equal(r.notChecked.length, 1);
  });
});

describe('2. self-declared standing never blocks', () => {
  const ledger = { rules: [{ ruleId: 'pack:judged-rule', module: 'p', tp: 200, fp: 0, controlPairs: 1 }] };

  it('a rule id with no ledger standing cannot block, whatever its pack.json says', () => {
    assert.equal(hasBlockingStanding('pack:self-declared-proven', 'p', { ledger }), false);
  });

  it('control: a rule id with ledger blocking standing still blocks', () => {
    assert.equal(hasBlockingStanding('pack:judged-rule', 'p', { ledger }), true);
  });

  it('control: no ledger at all is not a grant', () => {
    assert.equal(hasBlockingStanding('pack:judged-rule', 'p', { ledgerPath: path.join(__dirname, 'no-such-ledger.json') }), false);
  });
});

describe('3. synthetic calibration never blocks; the customer\'s own invariant may', () => {
  it('a calibrated prover with no ledger standing is advisory even when opted in', () => {
    const d = evaluateSovereignPolicyDecision(
      { ruleId: 'taint:sql-query', module: 'cfg-taint' },
      { ledger: { rules: [] }, calibration: calibrateSovereignProvers(), allowVerifiedProvers: true },
    );
    assert.equal(d.effect, 'warn');
  });

  it('control: the same rule with ledger standing blocks; a verified customer invariant (no bound) blocks', () => {
    const proven = evaluateSovereignPolicyDecision(
      { ruleId: 'taint:sql-query', module: 'cfg-taint' },
      { ledger: { rules: [{ ruleId: 'taint:sql-query', tp: 200, fp: 0, controlPairs: 1 }] } },
    );
    assert.equal(proven.effect, 'block');
    assert.equal(proven.basis, 'ledger-proven');
    const custom = evaluateSovereignPolicyDecision(
      { ruleId: 'tenant:filter', module: 'custom-invariants' },
      { ledger: { rules: [] }, customInvariants: { verified: ['tenant:filter'], unproven: [] } },
    );
    assert.equal(custom.effect, 'block');
    assert.equal(custom.basis, 'custom-invariant-verified');
  });

  it('a real finding with no standing makes the gate ADVISORY (exit 0), never PASSED', () => {
    const r = runSovereignGate({ dir: repo({ 'bad.js': SQLI_JS }), ledger: { rules: [] } });
    assert.ok(r.advisoryFindings.length > 0, 'the SQL injection is reported');
    assert.equal(r.blockingFindings.length, 0);
    assert.equal(r.verdict, 'ADVISORY');
    assert.equal(r.exitCode, 0);
  });

  it('the signed attestation of an ADVISORY run says ADVISORY, never BLOCKED or PASSED', () => {
    const kp = generateAttestationKeypair();
    const r = runSovereignGate({ dir: repo({ 'bad.js': SQLI_JS }), ledger: { rules: [] }, keyPem: kp.privateKeyPem });
    const payload = JSON.parse(Buffer.from(r.attestation.payload, 'base64').toString('utf8'));
    assert.equal(payload.predicate.verdict, 'ADVISORY');
    assert.equal(verifyMergeAttestation(r.attestation, kp.publicKeyPem, { requireVerdict: 'ADVISORY' }).ok, true);
    assert.equal(verifyMergeAttestation(r.attestation, kp.publicKeyPem, { requireVerdict: 'PASSED' }).ok, false);
  });

  it('allowVerifiedProvers defaults to false in the gate report', () => {
    assert.equal(runSovereignGate({ dir: repo({ 'a.js': CLEAN_JS }) }).summary.allowVerifiedProvers, false);
  });
});

describe('5. one report, one verdict', () => {
  it('a pack scorecard that said BLOCKED is restated as the audit gate final ADVISORY, keeping packVerdict', () => {
    const { spawnSync } = require('node:child_process');
    const dir = repo({ 'bad.js': SQLI_JS, 'eval.js': 'module.exports = (req) => eval(req.query.code);\n' });
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest-audit.js'), dir, '--profile=polyglot-appsec', '--format=json'],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    const j = JSON.parse(r.stdout);
    assert.notEqual(j.verdict, 'BLOCKED');
    if (j.scorecard) {
      assert.equal(j.scorecard.verdict, j.verdict, 'scorecard verdict matches the report verdict');
      const md = ((j.scorecard.audiences || {})['plain-english'] || {}).markdown || '';
      assert.doesNotMatch(md, /— BLOCKED/, 'no stale BLOCKED headline');
    }
  });
});

describe('4. a config owner marker is not a licence', () => {
  const config = { get: (k) => (k === 'owner' ? FIRST_PARTY_OWNER : undefined) };

  it('customer config naming the first-party owner and no key: no entitlement (NOT CHECKED)', async () => {
    const r = await licensed.resolveEntitlements({ config, env: {} });
    assert.equal(r.source, 'none');
    assert.equal(r.entitlements.size, 0);
    assert.ok(r.notChecked);
  });

  it('control: our own CI path (the in-process first-party grant, scripts/lib/first-party-cli.js) is entitled', async (t) => {
    licensed.grantFirstParty();
    t.after(() => licensed._revokeFirstParty());
    const r = await licensed.resolveEntitlements({ config: { get: () => undefined }, env: {} });
    assert.equal(r.source, 'first-party');
    assert.ok(r.entitlements.has('no-slop'));
  });

  it('control: every merge-gate and daily-scan command runs the engine through the first-party CLI', () => {
    const root = path.resolve(__dirname, '..');
    const ci = fs.readFileSync(path.join(root, '.gluecron', 'workflows', 'ci.yml'), 'utf8'); // retired-ok: host-dictated workflow directory
    assert.match(ci, /first-party-cli\.js --module noSlop/);
    assert.match(ci, /scripts\/ci\/unified-self-scan\.js/);
    const unified = fs.readFileSync(path.join(root, 'scripts', 'ci', 'unified-self-scan.js'), 'utf8');
    assert.match(unified, /first-party-cli\.js/);
    assert.match(unified, /'--suite',\s*'full'/);
    assert.doesNotMatch(unified, /bin\/gatetest\.js/);
    assert.match(unified, /deriveSuiteVerdictFromFull/);
    const daily = fs.readFileSync(path.join(root, '.gluecron', 'workflows', 'daily-full-scan.yml'), 'utf8'); // retired-ok: host-dictated workflow directory
    assert.match(daily, /first-party-cli\.js --suite full/);
  });
});
