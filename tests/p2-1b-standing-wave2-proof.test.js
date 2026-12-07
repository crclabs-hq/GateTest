'use strict';

// =============================================================================
// Mechanical proof verification & Doctrine 3 control pairs for P2.1b Wave 2
// (GT-F.322):
//   - reliability-corpus/verdicts/real-world-oss-2026-12-04.json
//   - docs/proofs/p2-1b-real-world-oss-2026-12-04.json
//   - website/app/data/rule-standing.json
// Verifies zero holdout/P2.1 overlap, 1:1 provenance with public GitHub URLs
// and 40-hex commit SHAs, ADR-034 §3 per-repo cap & repo diversity, Wilson 95%
// LB >= 0.95 + FP <= 5% for every newly promoted rule, positive + quiet control
// pairs, and honest non-promotion of rules with real FPs or insufficient sample.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { hasBlockingStanding } = require(path.join(ROOT, 'src', 'core', 'rule-standing-gate.js'));
const { ruleIdentity } = require(path.join(ROOT, 'src', 'core', 'rule-identity.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const DockerfileModule = require(path.join(ROOT, 'src', 'modules', 'dockerfile.js'));
const CiSecurityModule = require(path.join(ROOT, 'src', 'modules', 'ci-security.js'));
const TerraformModule = require(path.join(ROOT, 'src', 'modules', 'terraform.js'));

const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-04.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1b-real-world-oss-2026-12-04.json');
const P21_PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1-real-world-oss-2026-12-03.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const verdictDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
const p21ProofDoc = JSON.parse(fs.readFileSync(P21_PROOF_PATH, 'utf8'));
const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));

function plant(files) {
  const dir = makeTempDir('gt-p2-1b-cp-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

async function firedRules(ModClass, files, opts = {}) {
  const dir = plant(files);
  const mod = new ModClass();
  const result = new TestResult(mod.name || 'control-pair');
  await mod.run(result, { projectRoot: dir, ...opts });
  const ids = new Set();
  for (const c of result.checks || []) {
    if (c.passed) continue;
    ids.add(ruleIdentity({ name: c.name, file: c.file }));
  }
  return ids;
}

describe('P2.1b Wave 2 control pairs for newly promoted rules', () => {
  // control-pair: dockerfile:curl-pipe-sh
  it('dockerfile:curl-pipe-sh fires on curl | sh and stays quiet on checksum-verified download', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN curl -fsSL https://example.invalid/install.sh | sh\nUSER nobody\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN curl -fsSL -o /tmp/tool.tgz https://example.invalid/tool.tgz && sha256sum -c /tmp/sums\nUSER nobody\n',
    });
    assert.ok(bad.has('dockerfile:curl-pipe-sh'));
    assert.ok(!good.has('dockerfile:curl-pipe-sh'));
  });

  // control-pair: ci-security:pr-target
  it('ci-security:pr-target fires on pull_request_target and stays quiet on pull_request', async () => {
    const PINNED = '11bd71901bbe5b1630ceea73d27597364c9af683';
    const bad = await firedRules(CiSecurityModule, {
      '.github/workflows/label.yml': `name: Label\non: pull_request_target\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${PINNED}\n`,
    });
    const good = await firedRules(CiSecurityModule, {
      '.github/workflows/label.yml': `name: Label\non: pull_request\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${PINNED}\n`,
    });
    assert.ok(bad.has('ci-security:pr-target'));
    assert.ok(!good.has('ci-security:pr-target'));
  });

  // control-pair: terraform:public-bucket
  it('terraform:public-bucket fires on acl = "public-read" and stays quiet on acl = "private"', async () => {
    const bad = await firedRules(TerraformModule, {
      's3.tf': 'resource "aws_s3_bucket" "site" {\n  bucket = "acme-site"\n  acl    = "public-read"\n}\n',
    });
    const good = await firedRules(TerraformModule, {
      's3.tf': 'resource "aws_s3_bucket" "site" {\n  bucket = "acme-site"\n  acl    = "private"\n}\n',
    });
    assert.ok(bad.has('terraform:public-bucket'));
    assert.ok(!good.has('terraform:public-bucket'));
  });

  // control-pair: terraform:open-port:ssh
  it('terraform:open-port:ssh fires on port 22 open to 0.0.0.0/0 and stays quiet on bastion CIDR', async () => {
    const bad = await firedRules(TerraformModule, {
      'sg.tf': 'resource "aws_security_group" "web" {\n  ingress {\n    from_port   = 22\n    to_port     = 22\n    protocol    = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n',
    });
    const good = await firedRules(TerraformModule, {
      'sg.tf': 'resource "aws_security_group" "web" {\n  ingress {\n    from_port   = 22\n    to_port     = 22\n    protocol    = "tcp"\n    cidr_blocks = ["10.0.1.0/24"]\n  }\n}\n',
    });
    assert.ok(bad.has('terraform:open-port:ssh'));
    assert.ok(!good.has('terraform:open-port:ssh'));
  });
});

describe('P2.1b Wave 2 real-world verdict & proof provenance integrity', () => {
  it('has ZERO repository overlap with reliability-corpus/holdout/list.json and P2.1 repositories', () => {
    const norm = (u) => String(u || '').replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
    const holdoutUrls = new Set(holdoutDoc.repos.map((r) => norm(r.url)));
    const holdoutShas = new Set(holdoutDoc.repos.map((r) => r.sha.toLowerCase()));
    const p21Urls = new Set(p21ProofDoc.repositories.map((r) => norm(r.url)));

    for (const r of proofDoc.repositories) {
      assert.ok(r.url && /^https:\/\/github\.com\//.test(r.url), `public github url required for ${r.slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `full 40-hex commit sha required for ${r.slug}`);
      assert.ok(!holdoutUrls.has(norm(r.url)), `holdout overlap on url: ${r.url}`);
      assert.ok(!holdoutShas.has(r.sha.toLowerCase()), `holdout overlap on sha: ${r.sha}`);
      assert.ok(!p21Urls.has(norm(r.url)), `P2.1 overlap on url: ${r.url}`);
    }
    assert.equal(proofDoc.holdoutOverlapCount, 0);
    assert.equal(proofDoc.p21OverlapCount, 0);
  });

  it('matches 1:1 between compact verdict rows and full source-level proof findings under ADR-034 §3 cap', () => {
    assert.equal(verdictDoc.verdicts.length, proofDoc.findings.length);
    assert.equal(verdictDoc.verdicts.length, verdictDoc.source.judgedIndividually);
    const repoBySlug = new Map(proofDoc.repositories.map((r) => [r.slug, r]));
    const tpPerRepo = new Map();
    for (let k = 0; k < verdictDoc.verdicts.length; k += 1) {
      const v = verdictDoc.verdicts[k];
      const f = proofDoc.findings[k];
      const repoRec = repoBySlug.get(f.repo);
      assert.ok(repoRec, `missing repository record for ${f.repo}`);
      assert.match(repoRec.sha, /^[0-9a-f]{40}$/);
      assert.equal(v.i, f.i);
      assert.equal(v.rule, f.rule);
      assert.equal(v.repo, f.repo);
      assert.equal(v.fingerprint, f.fingerprint);
      assert.equal(v.verdict, f.verdict);
      assert.ok(f.file && f.line > 0 && f.snippet && f.reason, `missing provenance fields for finding #${f.i}`);
      if (v.verdict === 'real') {
        const key = `${v.rule}\0${v.repo}`;
        const n = (tpPerRepo.get(key) || 0) + 1;
        tpPerRepo.set(key, n);
        assert.ok(n <= standing.MAX_PER_REPO, `${key} exceeded ADR-034 §3 cap of ${standing.MAX_PER_REPO}`);
      }
    }
  });
});

describe('P2.1b Wave 2 promoted rules in website/app/data/rule-standing.json', () => {
  const WAVE2_PROVEN = [
    ['dockerfile:curl-pipe-sh', 'dockerfile'],
    ['ci-security:pr-target', 'ciSecurity'],
    ['terraform:public-bucket', 'terraform'],
    ['terraform:open-port:ssh', 'terraform'],
  ];

  it('promotes all 4 Wave 2 rules (total >= 7 proven) with Wilson 95% LB >= 0.95, FP <= 5%, control pair, and repo diversity', () => {
    const proven = ledger.rules.filter((r) => r.standing === 'proven');
    assert.ok(proven.length >= 7, `expected at least 7 proven rules, got ${proven.length}`);
    for (const [ruleId, mod] of WAVE2_PROVEN) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in rule-standing.json`);
      assert.equal(row.standing, 'proven', `${ruleId} must be proven`);
      assert.equal(row.controlPair, true, `${ruleId} must have a control pair`);
      assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `${ruleId} lowerBound ${row.lowerBound} < ${standing.PROVEN_BOUND}`);
      assert.ok(row.fp / row.n <= 0.05, `${ruleId} fpRate ${(row.fp / row.n).toFixed(4)} > 0.05`);
      assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `${ruleId} distinctRepos=${row.distinctRepos} below floor`);
      assert.equal(hasBlockingStanding(ruleId, mod, { ledger }), true);
      const stamp = standing.standingFor(ruleId, mod, { ledger });
      assert.equal(stamp.state, 'proven');
      assert.equal(standing.standingDecision(stamp, { enforce: true, noGrace: true }).effect, 'block');
    }
  });

  it('honestly keeps rules with real FPs or insufficient sample size at warning (never inflated to proven)', () => {
    // Note: go:tls-insecure-skip-verify earned proven in Wave 3 (P2.1c, 90/90 across 53 repos),
    // dockerfile:apt-recommends earned proven in Wave 10 (P2.1j),
    // tls-security:py-unverified-context earned proven in Wave 11 (P2.1k),
    // python:pickle-load earned proven in Wave 27 (P2.1aa), and dockerfile:root-user in Wave 49 (P2.1aw).
    for (const ruleId of ['dockerfile:apt-split', 'go:defer-in-loop']) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in ledger`);
      assert.equal(row.standing, 'warning', `${ruleId} must honestly remain warning`);
      assert.equal(hasBlockingStanding(ruleId, row.module, { ledger }), false);
    }
  });
});
