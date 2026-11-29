'use strict';
/**
 * Subscription-agent mode of the two-judge harness: export, agents answer in JSONL, import.
 * No network, no key. Controls: a complete answer set round-trips to a verdict beside the
 * malformed, missing, unknown-id and ungrounded answers that must not.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { run } = require('../scripts/judge-findings');
const { exportPackets } = require('../scripts/lib/judge/agent');
const { buildPacket } = require('../scripts/lib/judge/packet');

const AGENTS = { 'ai-a': 'agent:claude-opus-5-5', 'ai-b': 'agent:claude-sonnet-5-5' };
const MODEL_ARGS = ['--model', AGENTS['ai-a'], '--model-b', AGENTS['ai-b']];
const FILE = ['function handler(req) {', '  const v = eval(req.body.x);', '  return v;', '}'];
const EVAL_LINE = 'const v = eval(req.body.x);';

function setup() {
  const root = makeTempDir('gt-agent-repo-'); fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'secretname.js'), FILE.join('\n'));
  const work = makeTempDir('gt-agent-work-'); const dir = path.join(work, 'packets');
  const rep = path.join(work, 'r.json');
  fs.writeFileSync(rep, JSON.stringify([{ ruleId: 'inj:eval', file: 'src/secretname.js', line: 2, message: 'eval of request input' }]));
  return { root, work, dir, rep };
}
const exportRun = (s) => run(['--report', s.rep, '--root', s.root, '--export-packets', s.dir, '--date', '2026-11-30'], { env: {}, log: () => {} });
const readIds = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.id);
const HEADER = (name) => ({ judge: name.includes('judge-a') ? 'a' : 'b', promptVersion: 'judge-v1' });
const writeOut = (dir, name, lines, header = HEADER(name)) => fs.writeFileSync(path.join(dir, name), [header, ...lines].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
const good = (id, label = 'TP') => ({ id, label, evidence: label === 'UNSURE' ? '' : EVAL_LINE, reason: 'eval of request input' });
function calFile(work, accuracy, models = AGENTS) {
  const f = path.join(work, 'cal.json');
  const agreedCorrect = Math.round(80 * accuracy);
  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, promptVersion: 'judge-v1', models, threshold: 0.95, minAgreed: 20, families: { inj: { agreed: 80, agreedCorrect, agreedAccuracy: accuracy } } }));
  return f;
}
const importRun = (s, cal, extra = []) => {
  const lines = [];
  return run(['--import-judgements', s.dir, ...MODEL_ARGS, '--calibration', cal, '--out-dir', path.join(s.work, 'out'), '--date', '2026-11-30', ...extra], { env: {}, log: (m) => lines.push(m) })
    .then((r) => ({ ...r, lines }));
};

describe('judge harness: agent mode export', () => {
  it('writes one JSONL per judge with opaque ids, different prompts, and a manifest', async () => {
    const s = setup(); const r = await exportRun(s);
    assert.equal(r.exitCode, 0); assert.equal(r.summary.exported, 1);
    const a = readIds(path.join(s.dir, 'judge-a.jsonl')); const b = readIds(path.join(s.dir, 'judge-b.jsonl'));
    assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
    assert.match(a[0].id, /^[0-9a-f]{24}$/);
    for (const row of [...a, ...b]) assert.ok(!JSON.stringify(row).includes('"src/') || row.prompt.includes('File:'), 'shape');
    assert.ok(!a[0].id.includes('secretname'));
    assert.notEqual(a[0].prompt, b[0].prompt, 'the judges stay independent');
    assert.match(b[0].prompt, /adversarial/); assert.ok(a[0].schema.required.includes('label'));
    const man = JSON.parse(fs.readFileSync(path.join(s.dir, 'manifest.json'), 'utf8'));
    assert.equal(man.promptVersion, 'judge-v1'); assert.equal(man.packets, 1);
  });
  it('redacts secrets in the exported prompts exactly as the API path does', () => {
    const root = makeTempDir('gt-agent-redact-'); const secret = ['sk-ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUv'].join('-');
    fs.writeFileSync(path.join(root, 'a.js'), `const k = "${secret}";\nconst v = eval(x);\n`);
    const p = buildPacket({ ruleId: 'inj:eval', file: 'a.js', line: 2, message: 'm' }, root).packet;
    const dir = makeTempDir('gt-agent-red-out-');
    exportPackets({ dir, packets: [p], mode: 'judge', extra: {}, date: '2026-11-30' });
    assert.ok(!fs.readFileSync(path.join(dir, 'judge-a.jsonl'), 'utf8').includes(secret));
    assert.ok(!fs.readFileSync(path.join(dir, '.private', 'state.json'), 'utf8').includes(secret));
  });
});

describe('judge harness: agent mode import', () => {
  it('round-trips: export, answer, import emits an ai-agreed verdict with the models as given', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    const r = await importRun(s, calFile(s.work, 1));
    assert.equal(r.exitCode, 0); assert.equal(r.summary.emitted, 1);
    const doc = JSON.parse(fs.readFileSync(path.join(s.work, 'out', fs.readdirSync(path.join(s.work, 'out')).find((f) => !f.includes('review'))), 'utf8'));
    assert.equal(doc.source.kind, 'ai-agreed');
    assert.deepEqual(doc.source.judges, AGENTS);
  });
  it('malformed, duplicate and missing answers read NOT CHECKED, never a guess', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    const cal = calFile(s.work, 1);
    for (const bad of [[], ['{not json'], [{ id, label: 'MAYBE', reason: 'x' }], [{ id, label: 'TP', reason: 5 }], [good(id), good(id)]]) {
      writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', bad);
      const r = await importRun(s, cal);
      assert.equal(r.exitCode, 3, JSON.stringify(bad)); assert.equal(r.summary.emitted, 0);
    }
    fs.rmSync(path.join(s.dir, 'judge-b.out.jsonl'));
    const gone = await importRun(s, cal);
    assert.equal(gone.exitCode, 3); assert.match(gone.lines.join('\n'), /missing judge-b\.out\.jsonl/);
  });
  it('rejects an id that was never exported', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id), good('f'.repeat(24))]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    const r = await importRun(s, calFile(s.work, 1));
    assert.equal(r.exitCode, 3); assert.match(r.lines.join('\n'), /never exported/);
  });
  it('an answer whose quote is not in the packet is invalid, not a verdict', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    const invented = { id, label: 'TP', evidence: 'exec(userInput)', reason: 'x' };
    writeOut(s.dir, 'judge-a.out.jsonl', [invented]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    const r = await importRun(s, calFile(s.work, 1));
    assert.equal(r.summary.emitted, 0); assert.equal(r.summary.invalid, 1);
  });
  it('an imported answer cannot bypass the calibration gate', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    assert.equal((await importRun(s, calFile(s.work, 1))).summary.emitted, 1, 'control: a calibrated family emits');
    assert.equal((await importRun(s, calFile(s.work, 0.667))).summary.emitted, 0, 'below the threshold');
    assert.equal((await importRun(s, calFile(s.work, 1, { 'ai-a': 'claude-sonnet-5', 'ai-b': 'claude-sonnet-5' }))).summary.emitted, 0, 'calibrated on other models');
    assert.equal((await importRun(s, path.join(s.work, 'no-such.json'))).summary.emitted, 0, 'no calibration at all');
  });
  it('refuses a model name that is not an agent, so a record never claims an API model', async () => {
    const s = setup(); await exportRun(s);
    await assert.rejects(run(['--import-judgements', s.dir, '--model', 'claude-sonnet-5', '--model-b', 'agent:x'], { env: {}, log: () => {} }), /agent:<model>/);
  });
});

describe('judge harness: judge isolation', () => {
  it('a judge file carries no repo path and no real line number, only a language tag', async () => {
    const s = setup(); await exportRun(s);
    for (const f of ['judge-a.jsonl', 'judge-b.jsonl']) {
      const text = fs.readFileSync(path.join(s.dir, f), 'utf8');
      assert.ok(!text.includes('secretname') && !text.includes('src/') && !/File:|Line:/.test(text), f);
      assert.match(text, /Language: javascript/);
      assert.match(text, />    2\| /, 'the finding line is numbered inside the window, not by its file line');
    }
    assert.ok(fs.existsSync(path.join(s.dir, '.private', 'state.json')) && !fs.existsSync(path.join(s.dir, 'state.json')), 'truth labels never sit beside the judge files');
  });
  it('refuses with exit 3 when a state.json sits beside the judge files (control: without it the import runs)', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    const cal = calFile(s.work, 1);
    assert.equal((await importRun(s, cal)).exitCode, 0);
    fs.copyFileSync(path.join(s.dir, '.private', 'state.json'), path.join(s.dir, 'state.json'));
    const r = await importRun(s, cal);
    assert.equal(r.exitCode, 3); assert.equal(r.summary.emitted === undefined, true); assert.match(r.lines.join('\n'), /sits beside the judge files/);
  });
  it('swapped, edited or headerless answer files are NOT CHECKED with exit 3', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    const cal = calFile(s.work, 1);
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    assert.equal((await importRun(s, cal)).exitCode, 0, 'control: correct headers import');
    const aOut = fs.readFileSync(path.join(s.dir, 'judge-a.out.jsonl'), 'utf8'); const bOut = fs.readFileSync(path.join(s.dir, 'judge-b.out.jsonl'), 'utf8');
    fs.writeFileSync(path.join(s.dir, 'judge-a.out.jsonl'), bOut); fs.writeFileSync(path.join(s.dir, 'judge-b.out.jsonl'), aOut);
    assert.equal((await importRun(s, cal)).exitCode, 3, 'swapped files');
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)], { judge: 'b', promptVersion: 'judge-v0' });
    assert.equal((await importRun(s, cal)).exitCode, 3, 'wrong prompt version');
    fs.writeFileSync(path.join(s.dir, 'judge-b.out.jsonl'), `${JSON.stringify(good(id))}\n`);
    assert.equal((await importRun(s, cal)).exitCode, 3, 'no header echoed');
  });
  it('a TP or an FP whose quote is not in its packet is NOT CHECKED on the import path (control: an UNSURE and a found quote are not)', async () => {
    const s = setup(); await exportRun(s);
    const [{ id }] = readIds(path.join(s.dir, 'judge-a.jsonl'));
    const cal = calFile(s.work, 1);
    for (const label of ['TP', 'FP']) {
      writeOut(s.dir, 'judge-a.out.jsonl', [{ id, label, evidence: 'exec(notInThePacket)', reason: 'x' }]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
      const r = await importRun(s, cal);
      assert.equal(r.exitCode, 3, label); assert.equal(r.summary.emitted, 0, label); assert.equal(r.summary.invalid, 1, label);
    }
    writeOut(s.dir, 'judge-a.out.jsonl', [good(id)]); writeOut(s.dir, 'judge-b.out.jsonl', [good(id)]);
    assert.equal((await importRun(s, cal)).exitCode, 0, 'control: a quote found in the packet');
  });
});

describe('judge harness: agent mode calibration', () => {
  it('--calibrate with --import-judgements writes the calibration with the models as given', async () => {
    const root = makeTempDir('gt-agent-cal-'); const work = makeTempDir('gt-agent-calw-'); const dir = path.join(work, 'p');
    fs.writeFileSync(path.join(root, 'a.js'), 'const v = eval(x);\n');
    const packets = []; const truth = [];
    for (let i = 0; i < 3; i += 1) {
      const p = buildPacket({ ruleId: 'inj:eval', file: 'a.js', line: 1, message: `m${i}` }, root).packet;
      packets.push(p); truth.push({ id: p.identity, truth: i ? 'TP' : 'FP', ruleId: 'inj:eval' });
    }
    exportPackets({ dir, packets, mode: 'calibrate', extra: { truth, sources: [], sampled: 3, unbuildable: {} }, date: '2026-11-30' });
    const ans = (id, label) => ({ id, label, evidence: 'const v = eval(x);', reason: 'r' });
    writeOut(dir, 'judge-a.out.jsonl', packets.map((p, i) => ans(p.identity, i ? 'TP' : 'FP')));
    writeOut(dir, 'judge-b.out.jsonl', packets.map((p, i) => ans(p.identity, i ? 'TP' : 'FP')));
    const out = path.join(work, 'cal.json');
    const r = await run(['--calibrate', '--import-judgements', dir, ...MODEL_ARGS, '--calibration-out', out], { env: {}, log: () => {} });
    assert.equal(r.exitCode, 0);
    const cal = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(cal.models, AGENTS); assert.equal(cal.cases, 3);
    assert.equal(cal.spend.usd, 0);
    // a missing answer leaves the case out and the run NOT CHECKED
    writeOut(dir, 'judge-b.out.jsonl', packets.slice(1).map((p) => ans(p.identity, 'TP')));
    const gap = await run(['--calibrate', '--import-judgements', dir, ...MODEL_ARGS, '--calibration-out', out], { env: {}, log: () => {} });
    assert.equal(gap.exitCode, 3);
  });
});
