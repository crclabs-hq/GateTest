'use strict';

// =============================================================================
// Mechanical proof verification & Doctrine 3 control pairs for P2.1c Wave 3
// (GT-F.322):
//   - reliability-corpus/verdicts/real-world-oss-2026-12-05.json
//   - docs/proofs/p2-1c-real-world-oss-2026-12-05.json
//   - website/app/data/rule-standing.json
//   - src/core/language-rules/go.js (VerifyConnection / VerifyPeerCertificate)
//   - src/modules/dockerfile.js (Jinja/ERB template FROM expression skip)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { ruleIdentity } = require(path.join(ROOT, 'src', 'core', 'rule-identity.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTestConfig } = require(path.join(ROOT, 'src', 'core', 'config.js'));
const GoModule = require(path.join(ROOT, 'src', 'modules', 'go-lang.js'));
const DockerfileModule = require(path.join(ROOT, 'src', 'modules', 'dockerfile.js'));

const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1c-real-world-oss-2026-12-05.json');
const P21_PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1-real-world-oss-2026-12-03.json');
const P21B_PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1b-real-world-oss-2026-12-04.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const verdictDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
const p21Doc = JSON.parse(fs.readFileSync(P21_PROOF_PATH, 'utf8'));
const p21bDoc = JSON.parse(fs.readFileSync(P21B_PROOF_PATH, 'utf8'));
const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
const realWorldDoc = JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8'));
const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));

function normUrl(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function runModuleChecks(ModClass, files) {
  const dir = makeTempDir('gt-p2-1c-cp-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  const mod = new ModClass();
  const res = new TestResult(mod.name || 'control-pair');
  await mod.run(res, new GateTestConfig(dir));
  return (res.checks || []).filter((c) => !c.passed).map((c) => ({
    rule: ruleIdentity(c),
    severity: c.severity,
    file: c.file,
    line: c.line,
  }));
}

describe('P2.1c Wave 3 provenance integrity (zero holdout/prior-wave overlap)', () => {
  it('has 1:1 matching verdict and proof entries with public GitHub URLs and 40-hex SHAs', () => {
    assert.equal(verdictDoc.schemaVersion, 2);
    assert.equal(verdictDoc.source.kind, 'real-world-oss');
    assert.equal(verdictDoc.verdicts.length, proofDoc.findings.length);
    assert.ok(proofDoc.findings.length >= 200, 'expected >= 200 Wave 3 audited findings');
    assert.ok(proofDoc.repositories.length >= 100, 'expected >= 100 distinct OSS repos');

    const repoMap = new Map();
    for (const r of proofDoc.repositories) {
      assert.match(r.url, /^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      assert.match(r.sha, /^[0-9a-f]{40}$/);
      assert.equal(r.origin, 'public-oss');
      assert.ok(!/^ccantynz\/|^crclabs-hq\//i.test(normUrl(r.url)), `builder repo forbidden: ${r.url}`);
      repoMap.set(r.slug, r);
    }

    for (let i = 0; i < verdictDoc.verdicts.length; i += 1) {
      const v = verdictDoc.verdicts[i];
      const f = proofDoc.findings[i];
      assert.equal(v.fingerprint, f.fingerprint);
      assert.equal(v.rule, f.rule);
      assert.equal(v.repo, f.repo);
      assert.ok(repoMap.has(f.repo), `unknown repo slug ${f.repo}`);
      assert.ok(f.file && f.line >= 1 && f.snippet && f.reason);
    }
  });

  it('has zero overlap with holdout, real-world corpus, P2.1, and P2.1b repositories', () => {
    const forbidden = new Set([
      ...(holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)),
      ...(realWorldDoc.repos || realWorldDoc).map((r) => normUrl(r.url || r.repo || r)),
      ...(p21Doc.repositories || []).map((r) => normUrl(r.url)),
      ...(p21bDoc.repositories || []).map((r) => normUrl(r.url)),
    ]);
    for (const r of proofDoc.repositories) {
      const slug = normUrl(r.url);
      assert.ok(!forbidden.has(slug), `overlap with existing corpus/holdout: ${r.url}`);
    }
  });

  it('enforces ADR-034 §3 MAX_PER_REPO = 5 and promotes go:tls-insecure-skip-verify + dockerfile:latest-tag to proven', () => {
    const perRepoRule = new Map();
    for (const v of verdictDoc.verdicts) {
      if (v.verdict !== 'real') continue;
      const k = `${v.rule}|${v.repo}`;
      perRepoRule.set(k, (perRepoRule.get(k) || 0) + 1);
      assert.ok(perRepoRule.get(k) <= standing.MAX_PER_REPO, `per-repo TP cap exceeded for ${k}`);
    }

    const byRule = new Map(ledger.rules.map((r) => [r.ruleId, r]));
    for (const ruleId of ['go:tls-insecure-skip-verify', 'dockerfile:latest-tag']) {
      const entry = byRule.get(ruleId);
      assert.ok(entry, `missing ${ruleId} in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must earn proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound ${entry.lowerBound} < 0.95`);
      assert.ok(entry.fp / entry.n <= 0.05, `${ruleId} FP rate > 5%`);
    }
    assert.ok(ledger.counts.proven >= 9, `expected >= 9 proven rules, got ${ledger.counts.proven}`);
  });
});

describe('P2.1c Doctrine 3 control pairs: go:tls-insecure-skip-verify custom verifier exemption', () => {
  it('MUST FIRE: bare InsecureSkipVerify: true, nil verifier, comment-only verifier, and separate-function verifier', async () => {
    const hits = await runModuleChecks(GoModule, {
      'pkg/client.go': [
        'package pkg',
        'import "crypto/tls"',
        'func badBare() *tls.Config {',
        '  return &tls.Config{InsecureSkipVerify: true}',
        '}',
        'func badNilVerifier() *tls.Config {',
        '  return &tls.Config{InsecureSkipVerify: true, VerifyConnection: nil}',
        '}',
        'func badCommentOnly() *tls.Config {',
        '  // VerifyConnection will be added later',
        '  return &tls.Config{InsecureSkipVerify: true}',
        '}',
        'func hasCustomPin() *tls.Config {',
        '  return &tls.Config{VerifyPeerCertificate: checkPin}',
        '}',
        'func badSeparateFunc() *tls.Config {',
        '  cfg := &tls.Config{}',
        '  cfg.InsecureSkipVerify = true',
        '  return cfg',
        '}',
        'func badCompareNilVerifier(cfg *tls.Config) {',
        '  if cfg.VerifyConnection == nil {',
        '    cfg.InsecureSkipVerify = true',
        '  }',
        '}',
      ].join('\n'),
    });
    const tlsHits = hits.filter((h) => h.rule === 'go:tls-insecure-skip-verify');
    assert.deepEqual(tlsHits.map((h) => h.line), [4, 7, 11, 18, 23]);
    for (const h of tlsHits) assert.equal(h.severity, 'error');
  });

  it('QUIET CONTROLS: custom VerifyConnection / VerifyPeerCertificate pinning (canonical/notary, PennockTech/smtpdane)', async () => {
    const hits = await runModuleChecks(GoModule, {
      'pkg/pinned.go': [
        'package pkg',
        'import "crypto/tls"',
        'func pinnedStruct() *tls.Config {',
        '  return &tls.Config{',
        '    InsecureSkipVerify: true,',
        '    VerifyConnection: func(cs tls.ConnectionState) error { return nil },',
        '  }',
        '}',
        'func pinnedAssign() *tls.Config {',
        '  cfg := &tls.Config{}',
        '  cfg.InsecureSkipVerify = true',
        '  cfg.VerifyPeerCertificate = verifyCert',
        '  return cfg',
        '}',
      ].join('\n'),
    });
    assert.deepEqual(hits.filter((h) => h.rule === 'go:tls-insecure-skip-verify'), []);
  });
});

describe('P2.1c Doctrine 3 control pairs: dockerfile:latest-tag template expression skip', () => {
  it('MUST FIRE: untagged and :latest base images (including ARG defaulting to latest)', async () => {
    const hits = await runModuleChecks(DockerfileModule, {
      'Dockerfile.a': 'FROM alpine:latest\nUSER app\n',
      'Dockerfile.b': 'FROM golang AS builder\nUSER app\n',
      'Dockerfile.c': 'ARG TAG=latest\nFROM node:${TAG}\nUSER app\n',
    });
    const latestHits = hits.filter((h) => h.rule === 'dockerfile:latest-tag');
    assert.equal(latestHits.length, 3);
  });

  it('QUIET CONTROLS: Jinja/ERB template expressions (sclorg/s2i-ruby-container) and pinned tags/digests', async () => {
    const hits = await runModuleChecks(DockerfileModule, {
      'Dockerfile.jinja': 'FROM {{ spec.s2i_base }}\nUSER app\n',
      'Dockerfile.erb': 'FROM <%= base_image %>\nUSER app\n',
      'Dockerfile.pinned': 'FROM alpine:3.20\nUSER app\n',
      'Dockerfile.digest': 'FROM alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nUSER app\n',
    });
    assert.deepEqual(hits.filter((h) => h.rule === 'dockerfile:latest-tag'), []);
  });
});
