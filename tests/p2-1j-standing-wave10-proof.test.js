'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DockerfileModule = require('../src/modules/dockerfile');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.resolve(__dirname, '..');

async function scanDfChecks(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1j-'));
  try {
    fs.writeFileSync(path.join(dir, 'Dockerfile'), content, 'utf8');
    const res = new TestResult('dockerfile');
    await new DockerfileModule().run(res, new GateTestConfig(dir));
    return (res.checks || [])
      .filter((c) => !c.passed)
      .map((c) => ({ ruleId: ruleIdentity(c), line: c.line }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function scanDf(content) {
  return (await scanDfChecks(content)).map((c) => c.ruleId);
}

describe('P2.1j Wave 10 — dockerfile:apt-recommends APT::Install-Recommends control pairs (Doctrine #3)', () => {
  it('stays quiet when APT::Install-Recommends is disabled via COPY heredoc, RUN apt.conf, or -o flag', async () => {
    const viaCopy = [
      'FROM debian:bookworm-slim',
      'COPY <<EOF /etc/apt/apt.conf.d/01norecommend',
      'APT::Install-Recommends "false";',
      'EOF',
      'RUN apt-get update && apt-get install -y curl',
    ].join('\n');
    const viaRun = [
      'FROM debian:bookworm-slim',
      'RUN echo \'APT::Install-Recommends "0";\' > /etc/apt/apt.conf.d/99no-recommends',
      'RUN apt-get update && apt-get install -y git',
    ].join('\n');
    const viaFlag = [
      'FROM debian:bookworm-slim',
      'RUN apt-get update && apt-get -o APT::Install-Recommends=false install -y jq',
    ].join('\n');
    assert.ok(!(await scanDf(viaCopy)).includes('dockerfile:apt-recommends'));
    assert.ok(!(await scanDf(viaRun)).includes('dockerfile:apt-recommends'));
    assert.ok(!(await scanDf(viaFlag)).includes('dockerfile:apt-recommends'));
  });

  it('CONTROL: still fires on apt-get install without --no-install-recommends or stage apt.conf override', async () => {
    const bad = [
      'FROM debian:bookworm-slim AS builder',
      'COPY <<EOF /etc/apt/apt.conf',
      'APT::Install-Recommends "false";',
      'EOF',
      'FROM debian:bookworm-slim',
      'RUN apt-get update && apt-get install -y curl',
    ].join('\n');
    assert.ok((await scanDf(bad)).includes('dockerfile:apt-recommends'), 'subsequent stage without apt.conf must still fire');
  });

  it('CONTROL: one-shot -o APT::Install-Recommends=false stays scoped to that single RUN and does not silence subsequent RUNs', async () => {
    const oneShotThenPlain = [
      'FROM debian:bookworm-slim',
      'RUN apt-get update && apt-get -o APT::Install-Recommends=false install -y jq',
      'RUN apt-get install -y curl',
    ].join('\n');
    const aptChecks = (await scanDfChecks(oneShotThenPlain))
      .filter((c) => c.ruleId === 'dockerfile:apt-recommends');
    assert.deepEqual(
      aptChecks,
      [{ ruleId: 'dockerfile:apt-recommends', line: 3 }],
      `one-shot -o flag must not leak stage-wide; line 3 must fire dockerfile:apt-recommends (got ${JSON.stringify(aptChecks)})`,
    );

    const persistentConf = [
      'FROM debian:bookworm-slim',
      'RUN echo \'APT::Install-Recommends "false";\' > /etc/apt/apt.conf.d/99no-recommends',
      'RUN apt-get install -y curl',
    ].join('\n');
    const persistentChecks = (await scanDfChecks(persistentConf))
      .filter((c) => c.ruleId === 'dockerfile:apt-recommends');
    assert.deepEqual(
      persistentChecks,
      [],
      `persistent /etc/apt/apt.conf.d/ config must suppress subsequent RUNs in the same stage (got ${JSON.stringify(persistentChecks)})`,
    );
  });
});

describe('P2.1j Wave 10 — real-world OSS standing proof', () => {
  it('promotes dockerfile:apt-recommends with disjoint public Docker OSS repos', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave10.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1j-real-world-oss-2026-12-05.json'), 'utf8'));
    const standing = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8'));
    const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'));

    assert.deepEqual(standing, mirror, 'lib/rule-standing.json mirror must match website/app/data/rule-standing.json');

    const norm = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    const excluded = new Set();
    for (const rel of ['reliability-corpus/holdout/list.json', 'reliability-corpus/real-world.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repos || doc)) excluded.add(norm(r.url || r.repo || r.fullName || r));
    }
    for (const rel of ['docs/proofs/p2-1-real-world-oss-2026-12-03.json', 'docs/proofs/p2-1b-real-world-oss-2026-12-04.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repositories || [])) excluded.add(norm(r.url || r.repo || r.fullName));
    }

    assert.ok(proofDoc.repositories.length >= 100, 'Wave 10 must span >=100 fresh public Docker OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 10 repo overlaps prior corpus: ${slug}`);
      assert.ok(!slug.startsWith('ccantynz/') && !slug.startsWith('crclabs-hq/'), `builder-owned repo forbidden: ${slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${slug}`);
    }

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      if (v.verdict === 'false-positive') continue;
      const k = `${v.rule}|${v.repo}`;
      perRuleRepo.set(k, (perRuleRepo.get(k) || 0) + 1);
    }
    for (const [k, n] of perRuleRepo) {
      assert.ok(n <= 5, `MAX_PER_REPO violated for ${k}: ${n}`);
    }

    const entry = standing.rules.find((r) => r.ruleId === 'dockerfile:apt-recommends');
    assert.ok(entry, 'dockerfile:apt-recommends must appear in rule-standing.json');
    assert.equal(entry.standing, 'proven', 'dockerfile:apt-recommends must reach proven standing');
    assert.ok(entry.lowerBound >= 0.95, `lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
  });
});
