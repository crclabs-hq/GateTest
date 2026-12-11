'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'precision-proof-ledger-sync.js');
const { tallyLedger, checkProofLedger, syncProofLedger } = require(SCRIPT);

const RULES = [
  { ruleId: 'a', standing: 'proven' },
  { ruleId: 'b', standing: 'proven' },
  { ruleId: 'c', standing: 'warning' },
  { ruleId: 'd', standing: 'unproven' },
];
const COUNTS = { proven: 2, warning: 1, unproven: 1, total: 4 };
const STALE = { proven: 0, warning: 0, unproven: 3, total: 3 };

// A throwaway repo layout, so no test ever writes to the real artifact.
let dir;
let ledgerPath;
let proofPath;
let scriptPath;

function setup() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-sync-'));
  ledgerPath = path.join(dir, 'website', 'app', 'data', 'rule-standing.json');
  proofPath = path.join(dir, 'artifacts', 'precision-proof.json');
  scriptPath = path.join(dir, 'scripts', 'precision-proof-ledger-sync.js');
  for (const file of [ledgerPath, proofPath, scriptPath]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.copyFileSync(SCRIPT, scriptPath);
}

function teardown() {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

describe('tallyLedger', () => {
  it('counts each standing and the total from the rules', () => {
    assert.deepEqual(tallyLedger({ rules: RULES }), COUNTS);
  });

  it('ignores the ledger counts block', () => {
    assert.deepEqual(tallyLedger({ rules: RULES, counts: STALE }), COUNTS);
  });

  it('returns zeros when there are no rules', () => {
    assert.deepEqual(tallyLedger({}), { proven: 0, warning: 0, unproven: 0, total: 0 });
  });

  for (const standing of ['retired', 'total', 'toString', undefined]) {
    it(`rejects the standing ${String(standing)} and names the rule`, () => {
      assert.throws(
        () => tallyLedger({ rules: [{ ruleId: 'bad-rule', standing }] }),
        /rule bad-rule has unknown standing/,
      );
    });
  }
});

describe('checkProofLedger', () => {
  beforeEach(setup);
  afterEach(teardown);

  const check = () => checkProofLedger({ ledgerPath, proofPath });

  it('is ok when both sources match the rules', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { ledgerCounts: COUNTS });
    assert.deepEqual(check(), { status: 'ok', expected: COUNTS, actual: COUNTS });
  });

  it('reports drift when the proof artifact is stale', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { ledgerCounts: STALE });
    const res = check();
    assert.equal(res.status, 'drift');
    assert.match(res.reason, /precision-proof\.json ledgerCounts/);
    assert.deepEqual(res.expected, COUNTS);
    assert.deepEqual(res.actual, STALE);
  });

  it('reports drift when the ledger disagrees with its own rules', () => {
    writeJson(ledgerPath, { counts: STALE, rules: RULES });
    writeJson(proofPath, { ledgerCounts: STALE });
    const res = check();
    assert.equal(res.status, 'drift');
    assert.match(res.reason, /rule-standing\.json counts/);
    assert.deepEqual(res.actual, STALE);
  });

  it('is not_checked when a source is missing', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    const res = check();
    assert.equal(res.status, 'not_checked');
    assert.match(res.reason, /unreadable source: ENOENT/);
  });

  it('is not_checked when a source is not valid JSON', () => {
    fs.writeFileSync(ledgerPath, '{ nope');
    writeJson(proofPath, { ledgerCounts: COUNTS });
    const res = check();
    assert.equal(res.status, 'not_checked');
    assert.match(res.reason, /unreadable source/);
  });

  it('is not_checked when a rule has an unknown standing', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: [{ ruleId: 'x', standing: 'maybe' }] });
    writeJson(proofPath, { ledgerCounts: COUNTS });
    const res = check();
    assert.equal(res.status, 'not_checked');
    assert.match(res.reason, /rule x has unknown standing "maybe"/);
  });
});

describe('syncProofLedger', () => {
  beforeEach(setup);
  afterEach(teardown);

  const sync = () => syncProofLedger({ ledgerPath, proofPath });

  it('rewrites only ledgerCounts and leaves the check passing', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { measuredAt: '2026-01-01', ledgerCounts: STALE, results: [1] });
    assert.deepEqual(sync(), COUNTS);
    assert.deepEqual(readJson(proofPath), { measuredAt: '2026-01-01', ledgerCounts: COUNTS, results: [1] });
    assert.equal(checkProofLedger({ ledgerPath, proofPath }).status, 'ok');
  });

  for (const eol of ['\n', '\r\n']) {
    for (const trailing of [true, false]) {
      it(`preserves ${JSON.stringify(eol)} endings, trailing newline: ${trailing}`, () => {
        const render = (counts) => JSON.stringify({ ledgerCounts: counts }, null, 2).replace(/\n/g, eol)
          + (trailing ? eol : '');
        writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
        fs.writeFileSync(proofPath, render(STALE));
        sync();
        assert.equal(fs.readFileSync(proofPath, 'utf8'), render(COUNTS));
      });
    }
  }

  it('throws and leaves the artifact untouched on an unknown standing', () => {
    writeJson(ledgerPath, { rules: [{ ruleId: 'x', standing: 'maybe' }] });
    writeJson(proofPath, { ledgerCounts: STALE });
    const before = fs.readFileSync(proofPath, 'utf8');
    assert.throws(sync, /unknown standing/);
    assert.equal(fs.readFileSync(proofPath, 'utf8'), before);
  });
});

describe('precision-proof-ledger-sync CLI', () => {
  beforeEach(setup);
  afterEach(teardown);

  const run = (...args) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });

  it('--check exits 0 when in sync', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { ledgerCounts: COUNTS });
    const res = run('--check');
    assert.equal(res.status, 0);
    assert.match(res.stdout, /precision-proof ledger: ok/);
  });

  it('--check exits 1 on drift without rewriting the artifact', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { ledgerCounts: STALE });
    const res = run('--check');
    assert.equal(res.status, 1);
    assert.match(res.stdout, /precision-proof ledger: drift/);
    assert.deepEqual(readJson(proofPath).ledgerCounts, STALE);
  });

  it('--check exits 3 when a source is unreadable', () => {
    const res = run('--check');
    assert.equal(res.status, 3);
    assert.match(res.stdout, /precision-proof ledger: not_checked/);
  });

  it('without flags rewrites ledgerCounts', () => {
    writeJson(ledgerPath, { counts: COUNTS, rules: RULES });
    writeJson(proofPath, { ledgerCounts: STALE });
    const res = run();
    assert.equal(res.status, 0);
    assert.equal(res.stdout, `ledgerCounts = ${JSON.stringify(COUNTS)}\n`);
    assert.deepEqual(readJson(proofPath).ledgerCounts, COUNTS);
  });
});

describe('committed precision-proof artifact', () => {
  it('agrees with the committed rule-standing ledger', () => {
    const res = checkProofLedger();
    assert.equal(res.status, 'ok', res.reason);
  });
});
