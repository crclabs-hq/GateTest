'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DockerfileModule = require('../src/modules/dockerfile');
const { splitShellSegments } = require('../src/core/dockerfile-hygiene');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.join(__dirname, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const PROMOTED = ['dockerfile:apt-no-cleanup', 'dockerfile:npm-dev-in-image', 'dockerfile:pip-cache'];
const normSlug = (s) => String(s || '').trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');

async function scanDockerfile(content, extraFiles = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w30-'));
  try {
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), content);
    for (const [rel, body] of Object.entries(extraFiles)) {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    await new DockerfileModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    return checks.filter((c) => c.passed === false).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1ad Wave 30 — Container & CI standing expansion + Dockerfile FP fixes', () => {
  it('promotes dockerfile:apt-no-cleanup, dockerfile:pip-cache, and dockerfile:npm-dev-in-image to proven with synced ledgers', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls, and pinned 40-hex SHAs', () => {
    const verdictsDoc = readJson('reliability-corpus/verdicts/p2-1ad-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs/proofs/p2-1ad-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    for (const r of proofDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid repo ${r.slug}`);
  });

  it('dockerfile:apt-no-cleanup & dockerfile:apt-split honor BuildKit cache mounts, multi-path rm, -f, copied cleanup scripts, and per-stage updates', async () => {
    const safe = await scanDockerfile('FROM debian:12-slim AS b\nRUN apt-get update && apt-get install -y gcc\nFROM debian:12-slim\nCOPY clean.sh /usr/local/bin/clean.sh\nRUN --mount=type=cache,target=/var/lib/apt/lists apt-get update && apt-get install -y --no-install-recommends curl\nRUN apt-get install -y --no-install-recommends git && rm -rf /tmp/* /var/lib/apt/lists/*\nRUN dpkg -i /tmp/p.deb || apt-get install -f -y\nRUN apt-get install -y jq && clean.sh\nCOPY --from=b /app /app\nUSER app\n', { 'clean.sh': '#!/bin/sh\nrm -rf /var/lib/apt/lists/*\n' });
    assert.equal(safe.includes('dockerfile:apt-no-cleanup'), false);
    assert.equal(safe.includes('dockerfile:apt-split'), false);
    const bad = await scanDockerfile('FROM debian:12-slim\nCOPY noop.sh /usr/local/bin/noop.sh\nRUN apt-get update\nRUN apt-get update && apt-get install -y curl && noop.sh\nUSER app\n', { 'noop.sh': '#!/bin/sh\necho done\n' });
    assert.equal(bad.includes('dockerfile:apt-no-cleanup'), true);
    assert.equal(bad.includes('dockerfile:apt-split'), true);
  });

  it('dockerfile:pip-cache honors cache mounts, PIP_NO_CACHE_DIR=1, --no-cache, pip cache purge, uv --no-cache, and discarded builders', async () => {
    const s1 = await scanDockerfile('FROM python:3.12-slim AS b\nRUN pip install wheel\nFROM python:3.12-slim\nENV PIP_NO_CACHE_DIR=1\nRUN pip install requests\nRUN --mount=type=cache,target=/root/.cache/pip pip3 install flask\nCOPY --from=b /app /app\nUSER app\n');
    const s2 = await scanDockerfile('FROM python:3.12-slim\nRUN pip install --no-cache fastapi && uv pip install --no-cache uvicorn && pip install click && pip cache purge\nUSER app\n');
    const bad = await scanDockerfile('FROM python:3.12-slim\nRUN pip install requests\nUSER app\n');
    assert.equal(s1.includes('dockerfile:pip-cache'), false);
    assert.equal(s2.includes('dockerfile:pip-cache'), false);
    assert.equal(bad.includes('dockerfile:pip-cache'), true);
  });

  it('dockerfile:npm-dev-in-image honors discarded builders, global installs, NODE_ENV=production, npm prune, and explicit runtime pkgs while flagging bare/dev installs', async () => {
    const s1 = await scanDockerfile('FROM node:20-alpine AS b\nRUN npm install && npm run build\nFROM node:20-alpine\nRUN npm install -g pnpm && npm install --location=global pm2 && npm install express\nRUN npm install && npm prune --omit=dev\nCOPY --from=b /app/dist /app/dist\nUSER app\n');
    const s2 = await scanDockerfile('FROM node:20-alpine\nENV NODE_ENV=production\nRUN npm install\nUSER app\n');
    const bad1 = await scanDockerfile('FROM node:20-alpine AS base\nRUN npm install\nFROM base AS final\nUSER app\n');
    const bad2 = await scanDockerfile('FROM node:20-alpine\nRUN npm install -D ts-node\nUSER app\n');
    assert.equal(s1.includes('dockerfile:npm-dev-in-image'), false);
    assert.equal(s2.includes('dockerfile:npm-dev-in-image'), false);
    assert.equal(bad1.includes('dockerfile:npm-dev-in-image'), true);
    assert.equal(bad2.includes('dockerfile:npm-dev-in-image'), true);
  });

  it('tracks ENV/ARG incrementally in instruction order and inherits parent-stage ENVs across FROM', async () => {
    // Late ENV AFTER RUN must still fire
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install\nENV NODE_ENV=production\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM python:3.12-slim\nRUN pip install requests\nENV PIP_NO_CACHE_DIR=1\nUSER app\n')).includes('dockerfile:pip-cache'), true);
    assert.equal((await scanDockerfile('FROM python:3.12-slim\nRUN uv pip install uvicorn\nENV UV_NO_CACHE=1\nUSER app\n')).includes('dockerfile:pip-cache'), true);
    // Parent-stage ENV overridden back to non-prod before RUN must fire
    assert.equal((await scanDockerfile('FROM node:20-alpine AS b\nENV NODE_ENV=production\nFROM b\nENV NODE_ENV=development\nRUN npm install\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    // Ordered ENV BEFORE RUN (same stage or inherited from parent stage) stays quiet
    assert.equal((await scanDockerfile('FROM node:20-alpine AS b\nENV NODE_ENV=production\nFROM b\nRUN npm install\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), false);
    assert.equal((await scanDockerfile('FROM python:3.12-slim AS b\nENV PIP_NO_CACHE_DIR=1\nENV UV_NO_CACHE=1\nFROM b\nRUN pip install requests\nRUN uv pip install uvicorn\nUSER app\n')).includes('dockerfile:pip-cache'), false);
  });

  it('never keys copied scripts by bare dirs, enforces COPY-before-RUN order, and matches shell command tokens', async () => {
    const cleanScript = { 'cleanup.sh': '#!/bin/sh\nrm -rf /var/lib/apt/lists/* /root/.cache/pip\n' };
    // Bare dir targets (`.` and `/usr/local/bin/`) must NOT suppress unrelated RUNs
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh .\nRUN apt-get install -y python3.12\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    assert.equal((await scanDockerfile('FROM python:3.12-slim\nCOPY cleanup.sh .\nRUN pip install .\nUSER app\n', cleanScript)).includes('dockerfile:pip-cache'), true);
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh /usr/local/bin/\nRUN apt-get install -y curl && /usr/local/bin/other\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    // COPY AFTER RUN must NOT suppress earlier RUN
    assert.equal((await scanDockerfile('FROM debian:12-slim\nRUN apt-get install -y curl && /usr/local/bin/cleanup.sh\nCOPY cleanup.sh /usr/local/bin/\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    // Substring, comment, and non-execution (`echo`) mentions must NOT suppress
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh /usr/local/bin/\nRUN apt-get install -y curl && echo cleanup.sh\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh /usr/local/bin/\nRUN apt-get install -y curl && not-cleanup.sh\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh /usr/local/bin/\nRUN apt-get install -y curl # cleanup.sh\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), true);
    // Valid COPY-before-RUN invocations via dir targets stay quiet
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh /usr/local/bin/\nRUN apt-get install -y curl && /usr/local/bin/cleanup.sh\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), false);
    assert.equal((await scanDockerfile('FROM debian:12-slim\nCOPY cleanup.sh .\nRUN apt-get install -y curl && ./cleanup.sh\nRUN apt-get install -y jq && sh cleanup.sh\nUSER app\n', cleanScript)).includes('dockerfile:apt-no-cleanup'), false);
  });

  it('enforces cleanup order inside npm RUN and strips redirections/pipes before package arg check', async () => {
    // Cleanup BEFORE npm install must still fire
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN rm -rf node_modules && npm install\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm prune --omit=dev && npm install\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install && npm prune --omit=dev && npm install\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    // Shell redirections and pipes must NOT be mistaken for package names
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install > /dev/null\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install > /dev/null 2>&1\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install >> log.txt\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install | tee install.log\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), true);
    // Valid ordered cleanup and explicit runtime pkg with redirection stay quiet
    assert.equal((await scanDockerfile('FROM node:20-alpine\nRUN npm install && rm -rf node_modules\nRUN npm install express > /dev/null 2>&1\nUSER app\n')).includes('dockerfile:npm-dev-in-image'), false);
  });

  it('splitShellSegments uses canonical shell masking for quotes, comments, escapes, and command substitutions', () => {
    assert.deepEqual(
      splitShellSegments('echo "a && b; c | d # kept" && rm -rf /var/lib/apt/lists/ # trailing comment'),
      ['echo "a && b; c | d # kept"', 'rm -rf /var/lib/apt/lists/'],
    );
    assert.deepEqual(
      splitShellSegments('FOO="$(a && b)" && find /var/lib/apt/lists -exec rm {} \\; |& tee log'),
      ['FOO="$(a && b)"', 'find /var/lib/apt/lists -exec rm {} \\;', 'tee log'],
    );
    assert.deepEqual(
      splitShellSegments("apt-get install -y 'pkg;foo' # rm -rf /var/lib/apt/lists/*\nrm -rf /var/lib/apt/lists/*"),
      ["apt-get install -y 'pkg;foo'", 'rm -rf /var/lib/apt/lists/*'],
    );
  });

  it('preserves PR #11197 parity: case-insensitive type=CACHE mounts, /tmp/pip-cache target, and direct _checkRun vars/flags fallback', async () => {
    const aptUpper = await scanDockerfile('FROM debian:12-slim\nRUN --mount=type=CACHE,target=/var/lib/apt/lists apt-get update && apt-get install -y curl\nUSER app\n');
    const pipUpper = await scanDockerfile('FROM python:3.12-slim\nRUN --mount=type=CACHE,target=/root/.cache/pip pip install requests\nUSER app\n');
    const pipTmp = await scanDockerfile('FROM python:3.12-slim\nRUN --mount=type=cache,target=/tmp/pip-cache pip install requests\nUSER app\n');
    const unrelated = await scanDockerfile('FROM python:3.12-slim\nRUN --mount=type=CACHE,target=/tmp/other-cache pip install requests\nUSER app\n');
    assert.equal(aptUpper.includes('dockerfile:apt-no-cleanup'), false);
    assert.equal(pipUpper.includes('dockerfile:pip-cache'), false);
    assert.equal(pipTmp.includes('dockerfile:pip-cache'), false);
    assert.equal(unrelated.includes('dockerfile:pip-cache'), true);

    const mod = new DockerfileModule();
    const quietChecks = [];
    mod._checkRun('pip install requests', 'Dockerfile', 2, [], { addCheck(name, passed, d = {}) { quietChecks.push({ name, passed, ...d }); } }, { PIP_NO_CACHE_DIR: '1' }, [null]);
    assert.equal(quietChecks.filter((c) => !c.passed).map((c) => ruleIdentity(c)).includes('dockerfile:pip-cache'), false);
    const loudChecks = [];
    mod._checkRun('pip install requests', 'Dockerfile', 2, [], { addCheck(name, passed, d = {}) { loudChecks.push({ name, passed, ...d }); } }, {}, [null]);
    assert.equal(loudChecks.filter((c) => !c.passed).map((c) => ruleIdentity(c)).includes('dockerfile:pip-cache'), true);
  });
});
