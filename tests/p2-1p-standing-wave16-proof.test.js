'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const standing = require('../src/core/rule-standing');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');
const { ruleIdentity } = require('../src/core/rule-identity');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const CookieSecurityModule = require('../src/modules/cookie-security');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1p-real-world-oss-2026-12-05.json');
const VERDICT_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave16.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

async function runCookie(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w16-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.js'), code);
    const res = new TestResult('cookieSecurity');
    await new CookieSecurityModule().run(res, new GateTestConfig(dir));
    return res.checks.filter((c) => !c.passed).map((c) => ({ id: ruleIdentity(c), severity: c.severity, line: c.line }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1p Wave 16 — JS session weak-secret control pair (Doctrine #3)', () => {
  // control-pair: cookie-sec:js-weak-secret
  it('cookie-sec:js-weak-secret blocks hardcoded placeholder secrets and stays quiet on env-loaded secrets', async () => {
    const bad = await runCookie("const session = require('express-session');\napp.use(session({ secret: 'keyboard cat', resave: false, saveUninitialized: false }));\n");
    assert.ok(bad.some((h) => h.id === 'cookie-sec:js-weak-secret' && h.severity === 'error'));

    const good = await runCookie("const session = require('express-session');\napp.use(session({ secret: process.env.SESSION_SECRET, resave: false, saveUninitialized: false, cookie: { secure: true, httpOnly: true } }));\n");
    assert.equal(good.some((h) => h.id === 'cookie-sec:js-weak-secret'), false);
  });
});

describe('P2.1p Wave 16 — real-world OSS standing proof', () => {
  it('promotes cookie-sec:js-weak-secret with zero holdout overlap and 1:1 verdict provenance', () => {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(VERDICT_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)));

    for (const r of proof.repositories) {
      assert.equal(holdoutSet.has(normUrl(r.url)), false, `holdout overlap: ${r.url}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${r.slug}`);
    }
    assert.equal(proof.findings.length, verdict.verdicts.length);
    for (let i = 0; i < proof.findings.length; i += 1) {
      assert.equal(proof.findings[i].fingerprint, verdict.verdicts[i].fingerprint);
      assert.equal(proof.findings[i].rule, verdict.verdicts[i].rule);
    }

    const row = ledger.rules.find((r) => r.ruleId === 'cookie-sec:js-weak-secret');
    assert.ok(row, 'cookie-sec:js-weak-secret must appear in rule-standing.json');
    assert.equal(row.standing, 'proven');
    assert.equal(row.controlPair, true);
    assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `lowerBound=${row.lowerBound}`);
    assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `distinctRepos=${row.distinctRepos}`);
    assert.equal(hasBlockingStanding('cookie-sec:js-weak-secret', row.module, { ledger }), true);
  });
});
