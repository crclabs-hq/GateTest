'use strict';
/**
 * The two-judge labelling harness (ADR-034). No network: every model call is an
 * injected fake. Controls: the real line that must pass the quote check beside the
 * invented one that must be INVALID; a calibrated family beside an uncalibrated one.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { buildLedger } = require('../src/core/rule-standing');
const { cohenKappa, combine } = require('../scripts/lib/judge/stats');
const { parseJudgement } = require('../scripts/lib/judge/prompts');
const { buildPacket, loadFindings, familyOf } = require('../scripts/lib/judge/packet');
const { redactLine } = require('../scripts/lib/judge/redact');
const { Caps, judgeAll } = require('../scripts/lib/judge/client');
const { computeCalibration, familyGate, THRESHOLD } = require('../scripts/lib/judge/calibration');
const { buildOutputs } = require('../scripts/lib/judge/verdicts');
const { run } = require('../scripts/judge-findings');

const MODELS = { 'ai-a': 'claude-sonnet-5', 'ai-b': 'claude-sonnet-5' };
const SECRET = ['sk-ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUv'].join('-'); // fake fixture, assembled so no key literal sits in the file

function repoWith(lines) {
  const root = makeTempDir('gt-judge-');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), lines.join('\n'));
  return root;
}
const FILE = ['const k = "' + SECRET + '";', 'function handler(req) {', '  const v = eval(req.body.x);', '  return v;', '}'];
const finding = (o = {}) => ({ ruleId: 'inj:eval', file: 'src/a.js', line: 3, message: 'eval of request input', ...o });
const packetOf = (root, f = finding()) => { const r = buildPacket(f, root); assert.ok(r.ok, r.reason); return r.packet; };
const lineText = (p) => p.code.find((l) => l.n === p.line).text;
const answer = (label, p, reason = 'because') => ({ text: JSON.stringify({ label, evidence: label === 'UNSURE' ? '' : lineText(p), reason }), usage: { input: 900, output: 60 } });

describe('judge harness: packets and redaction', () => {
  it('builds a +-40 line window with the enclosing function from the AST', () => {
    const many = Array.from({ length: 120 }, (_, i) => `// filler ${i + 1}`);
    many[59] = 'function inner() { return eval(req.q); }';
    const p = packetOf(repoWith(many), finding({ line: 60 }));
    assert.equal(p.startLine, 20); assert.equal(p.endLine, 100);
    assert.equal(p.enclosing && p.enclosing.name, 'inner');
  });
  it('redacts secret-shaped text before it is hashed, quoted or sent', () => {
    const p = packetOf(repoWith(FILE));
    assert.ok(!p.codeText.includes(SECRET) && p.redactions >= 1);
    assert.ok(!redactLine('Authorization: Bearer abcdefghijklmnop123456').text.includes('abcdefghijklmnop123456'));
    assert.ok(redactLine('const total = a + b;').count === 0, 'ordinary code stays untouched');
  });
  it('refuses a path that escapes the checkout (NOT CHECKED, never read)', () => {
    const r = buildPacket(finding({ file: '../../etc/passwd' }), repoWith(FILE));
    assert.equal(r.ok, false);
  });
  it('reads SARIF and the family key comes from the rule id', () => {
    const f = path.join(makeTempDir('gt-sarif-'), 'r.sarif');
    fs.writeFileSync(f, JSON.stringify({ runs: [{ results: [{ ruleId: 'inj:eval', message: { text: 'm' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.js' }, region: { startLine: 3 } } }] }] }] }));
    assert.deepEqual(loadFindings(f).map((x) => [x.ruleId, x.line]), [['inj:eval', 3]]);
    assert.equal(familyOf('inj:eval'), 'inj'); assert.equal(familyOf('dd-attribution-notices-gap'), 'dd-attribution');
  });
});

describe('judge harness: the quote check', () => {
  const p = packetOf(repoWith(FILE));
  it('control: a line that is really in the packet is valid', () => {
    const j = parseJudgement({ label: 'TP', evidence: '  const v = eval(req.body.x);', reason: 'r' }, p);
    assert.equal(j.valid, true);
  });
  it('a quote that is not in the packet marks the judgement INVALID', () => {
    const j = parseJudgement({ label: 'FP', evidence: 'const v = JSON.parse(req.body.x);', reason: 'r' }, p);
    assert.equal(j.valid, false); assert.equal(j.invalidReason, 'quote-not-in-packet');
  });
  it('TP or FP without evidence, a bad label and non-JSON are INVALID; UNSURE needs no quote', () => {
    assert.equal(parseJudgement({ label: 'TP', evidence: '' }, p).invalidReason, 'no-evidence');
    assert.equal(parseJudgement({ label: 'MAYBE', evidence: 'x' }, p).invalidReason, 'bad-label');
    assert.equal(parseJudgement('I think it is fine', p).invalidReason, 'not-json');
    assert.equal(parseJudgement('```json\n{"label":"UNSURE","reason":"thin"}\n```', p).valid, true);
  });
});

describe('judge harness: agreement maths and routing', () => {
  it('kappa matches the textbook table (20/5/10/15 gives 0.4)', () => {
    const pairs = [...Array(20).fill(['TP', 'TP']), ...Array(5).fill(['TP', 'FP']), ...Array(10).fill(['FP', 'TP']), ...Array(15).fill(['FP', 'FP'])];
    assert.ok(Math.abs(cohenKappa(pairs) - 0.4) < 1e-12);
    assert.equal(cohenKappa([['TP', 'TP'], ['TP', 'TP']]), null, 'chance agreement 1 is undefined, not 1');
    assert.equal(cohenKappa([]), null);
    assert.ok(Math.abs(cohenKappa([['TP', 'FP'], ['FP', 'TP']]) - -1) < 1e-12);
  });
  it('splits agreed, disputed and invalid; invalid never counts as either', () => {
    const j = (label, valid = true) => ({ label, valid });
    const r = combine([{ id: 1, a: j('TP'), b: j('TP') }, { id: 2, a: j('TP'), b: j('FP') }, { id: 3, a: j('FP'), b: j(null, false) }]);
    assert.deepEqual([r.agreed.length, r.disputed.length, r.invalid.length], [1, 1, 1]);
  });
});

describe('judge harness: calibration refusal', () => {
  const mkRows = (family, total, wrong) => Array.from({ length: total }, (_, i) => {
    const id = `${family}-${i}`; const truth = i % 2 ? 'TP' : 'FP';
    const label = i < wrong ? (truth === 'TP' ? 'FP' : 'TP') : truth;
    const j = { label, valid: true };
    return { id, a: j, b: { ...j }, truth, ruleId: `${family}:r` };
  });
  const calibrate = (rows) => computeCalibration({ rows, models: MODELS, truthById: new Map(rows.map((r) => [r.id, { truth: r.truth, ruleId: r.ruleId }])) });
  it('passes a family at 100% and refuses one below 0.95 or too thin', () => {
    const cal = calibrate([...mkRows('good', 80, 0), ...mkRows('weak', 80, 12), ...mkRows('thin', 5, 0), ...mkRows('twenty', 20, 0)]);
    assert.equal(familyGate(cal, 'good', MODELS).ok, true);
    assert.equal(cal.families.twenty.agreedAccuracy, 1);
    assert.ok(cal.families.twenty.wilsonLowerBound < 0.95 && cal.families.twenty.wilsonLowerBound > 0.8, '20 of 20 has lower bound about 0.84');
    assert.equal(cal.families.twenty.pass, false, '20 of 20 correct must FAIL the gate');
    assert.equal(familyGate(cal, 'twenty', MODELS).ok, false);
    assert.equal(cal.families.good.pass, true, '80 of 80 passes');
    assert.ok(familyGate(calibrate(mkRows('f73', 73, 0)), 'f73', MODELS).ok, '73 of 73 passes');
    const weak = familyGate(cal, 'weak', MODELS);
    assert.equal(weak.ok, false); assert.match(weak.reason, new RegExp(`below-${THRESHOLD}`));
    assert.match(familyGate(cal, 'thin', MODELS).reason, /too-thin/);
    assert.equal(familyGate(cal, 'never-seen', MODELS).ok, false);
    assert.equal(familyGate(null, 'good', MODELS).reason, 'no-calibration');
    assert.equal(familyGate(cal, 'good', { 'ai-a': 'claude-opus-5', 'ai-b': 'claude-opus-5' }).ok, false, 'calibrated on other models');
  });
  it('emits ai-agreed verdicts only for calibrated families and routes the rest', () => {
    const cal = calibrate([...mkRows('good', 80, 0), ...mkRows('weak', 80, 12)]);
    const row = (id, family, a, b) => ({ id, packet: { ruleId: `${family}:r`, file: 'f.js', line: 1 }, a: { valid: true, label: a, evidence: 'e', reason: 'r' }, b: { valid: true, label: b, evidence: 'e', reason: 'r' } });
    const rows = [...Array(25).fill(0).map((_, i) => row(`g${i}`, 'good', 'TP', 'TP')), row('w1', 'weak', 'TP', 'TP'), row('d1', 'good', 'TP', 'FP')];
    const out = buildOutputs({ rows, models: MODELS, calibration: cal, kappa: 0.5, repoLabel: 'Demo repo', judgedOn: '2026-11-29' });
    assert.equal(out.doc.verdicts.length, 25);
    assert.ok(out.doc.verdicts.every((v) => v.source === 'ai-agreed' && v.verdict === 'real' && !('file' in v)));
    assert.equal(out.doc.source.kind, 'ai-agreed');
    assert.deepEqual([out.review.disputed.length, out.gated.length], [1, 1]);
    assert.deepEqual(out.doc.apply, ['good:r']);
    const ledger = buildLedger({ verdicts: [], judgedSources: [out.doc] });
    const entry = ledger.rules.find((r) => r.ruleId === 'good:r');
    assert.ok(entry && entry.n === 25 && entry.fp === 0, 'the rule standing generator reads the agreed rows');
    assert.ok(!JSON.stringify(ledger.rules).includes('weak:r'), 'an uncalibrated family contributes nothing');
  });
});

describe('judge harness: caps, cache, key', () => {
  const packets = () => { const root = repoWith(FILE); return [1, 2, 3, 4].map((n) => packetOf(root, finding({ message: `m${n}` }))); };
  const counting = () => { const f = async ({ packet }) => { f.calls += 1; return answer('TP', packet); }; f.calls = 0; return f; };
  it('max-calls fails closed: no call past the cap, the rest are not-checked', async () => {
    const judge = counting();
    const rows = await judgeAll({ packets: packets(), judge, models: MODELS, caps: new Caps({ maxCalls: 3, maxUsd: 100 }) });
    assert.equal(judge.calls, 3);
    assert.ok(rows.some((r) => r.b.notChecked && r.b.invalidReason === 'max-calls'));
  });
  it('max-usd fails closed on the estimate before any call', async () => {
    const judge = counting();
    const rows = await judgeAll({ packets: packets(), judge, models: MODELS, caps: new Caps({ maxCalls: 100, maxUsd: 0.000001 }) });
    assert.equal(judge.calls, 0);
    assert.ok(rows.every((r) => r.a.notChecked && r.a.invalidReason === 'max-usd'));
  });
  it('a missing or invalid cap is an error, never "no cap"', () => {
    assert.throws(() => new Caps({ maxCalls: NaN, maxUsd: 1 })); assert.throws(() => new Caps({ maxCalls: 5, maxUsd: 0 }));
  });
  it('a re-run on the same code is served from the cache with zero calls', async () => {
    const cacheDir = makeTempDir('gt-judge-cache-'); const ps = packets();
    await judgeAll({ packets: ps, judge: counting(), models: MODELS, caps: new Caps({ maxCalls: 50, maxUsd: 50 }), cacheDir });
    const again = counting();
    const rows = await judgeAll({ packets: ps, judge: again, models: MODELS, caps: new Caps({ maxCalls: 1, maxUsd: 50 }), cacheDir });
    assert.equal(again.calls, 0); assert.ok(rows.every((r) => r.a.valid && r.a.cached));
  });
  it('a thrown call is not-checked, not a verdict', async () => {
    const rows = await judgeAll({ packets: packets().slice(0, 1), judge: async () => { throw new Error('HTTP 500'); }, models: MODELS, caps: new Caps({ maxCalls: 9, maxUsd: 9 }) });
    assert.ok(rows[0].a.notChecked && !rows[0].a.valid);
  });
  it('without ANTHROPIC_API_KEY every judgement is not checked and the exit code is 3', async () => {
    const root = repoWith(FILE); const out = makeTempDir('gt-judge-out-'); const lines = [];
    const rep = path.join(out, 'r.json'); fs.writeFileSync(rep, JSON.stringify([finding()]));
    const r = await run(['--report', rep, '--root', root, '--out-dir', out], { env: {}, log: (m) => lines.push(m) });
    assert.equal(r.exitCode, 3); assert.match(lines.join('\n'), /NOT CHECKED: ANTHROPIC_API_KEY/);
    assert.deepEqual(fs.readdirSync(out), ['r.json'], 'nothing was written or sent');
  });
  it('end to end with a fake judge: calibrated family gives verdicts and exit 0, uncalibrated gives exit 3', async () => {
    const root = repoWith(FILE); const out = makeTempDir('gt-judge-e2e-');
    const rep = path.join(out, 'r.json'); fs.writeFileSync(rep, JSON.stringify([finding()]));
    const cal = path.join(out, 'cal.json');
    const base = { schemaVersion: 1, promptVersion: 'judge-v1', models: MODELS, threshold: 0.95, minAgreed: 20 };
    const judge = async ({ packet }) => answer('TP', packet);
    fs.writeFileSync(cal, JSON.stringify({ ...base, families: { inj: { agreed: 80, agreedCorrect: 80, agreedAccuracy: 1 } } }));
    const ok = await run(['--report', rep, '--root', root, '--calibration', cal, '--out-dir', path.join(out, 'o1'), '--date', '2026-11-29'], { env: {}, judge, log: () => {} });
    assert.equal(ok.exitCode, 0); assert.equal(ok.summary.emitted, 1);
    fs.writeFileSync(cal, JSON.stringify({ ...base, families: { inj: { agreed: 80, agreedCorrect: 55, agreedAccuracy: 0.6875 } } }));
    const bad = await run(['--report', rep, '--root', root, '--calibration', cal, '--out-dir', path.join(out, 'o2'), '--date', '2026-11-29'], { env: {}, judge, log: () => {} });
    assert.equal(bad.exitCode, 3); assert.equal(bad.summary.emitted, 0);
  });
  it('the harness never names a provider host or reads a server key', () => {
    const dir = path.join(__dirname, '..', 'scripts', 'lib', 'judge');
    const src = [...fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), fs.readFileSync(path.join(__dirname, '..', 'scripts', 'judge-findings.js'), 'utf8')].join('\n');
    assert.ok(!/api\.anthropic\.com|api\.openai\.com/.test(src), 'the host comes from anthropic-config');
    assert.ok(!/ANTHROPIC_API_KEY_SERVER|GATETEST_SERVER_KEY/.test(src));
  });
});
