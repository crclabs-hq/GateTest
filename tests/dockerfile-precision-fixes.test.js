'use strict';

// Real-world OSS precision fixes for DockerfileModule (discovered in Wave 3/4 OSS audit):
//   1. dockerfile:root-user: only flag when the FINAL runtime stage ends as root
//      (builder stages and temporary USER root -> USER app privilege drops stay quiet).
//   2. dockerfile:apt-no-cleanup: exempt BuildKit `--mount=type=cache,target=/var/lib/apt/lists`
//      and `rm -fr /var/lib/apt/lists/*` / `rm -r -f /var/lib/apt/lists/*`.
//   3. dockerfile:pip-cache: exempt BuildKit `--mount=type=cache,target=/root/.cache/pip`
//      and `ENV PIP_NO_CACHE_DIR=1`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const DockerfileModule = require('../src/modules/dockerfile');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

async function failedRules(dockerfileBody) {
  const dir = makeTempDir('gt-df-prec-');
  fs.writeFileSync(path.join(dir, 'Dockerfile'), dockerfileBody, 'utf8');
  const res = new TestResult('dockerfile');
  await new DockerfileModule().run(res, new GateTestConfig(dir));
  return (res.checks || []).filter((c) => !c.passed).map((c) => ({ rule: ruleIdentity(c), line: c.line }));
}

describe('dockerfile:root-user — runtime stage & privilege-drop control pairs', () => {
  it('MUST FIRE: single-stage or final-stage container ending on USER root / USER 0', async () => {
    const r1 = await failedRules('FROM node:22-alpine\nUSER root\nCMD ["node", "app.js"]\n');
    assert.deepEqual(r1.filter((h) => h.rule === 'dockerfile:root-user'), [{ rule: 'dockerfile:root-user', line: 2 }]);

    const r2 = await failedRules('FROM node:22-alpine AS build\nUSER app\nFROM node:22-alpine\nUSER 0\nCMD ["node", "app.js"]\n');
    assert.deepEqual(r2.filter((h) => h.rule === 'dockerfile:root-user'), [{ rule: 'dockerfile:root-user', line: 4 }]);
  });

  it('QUIET CONTROLS: temporary USER root -> USER nonroot drop and intermediate builder stage', async () => {
    const dropped = await failedRules([
      'FROM jenkins/jenkins:2.479-lts',
      'USER root',
      'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*',
      'USER jenkins',
    ].join('\n'));
    assert.deepEqual(dropped.filter((h) => h.rule === 'dockerfile:root-user'), []);

    const builder = await failedRules([
      'FROM golang:1.23 AS builder',
      'USER root',
      'RUN go build -o /app .',
      'FROM gcr.io/distroless/static:nonroot',
      'COPY --from=builder /app /app',
    ].join('\n'));
    assert.deepEqual(builder.filter((h) => h.rule === 'dockerfile:root-user'), []);
  });
});

describe('dockerfile:apt-no-cleanup & pip-cache — BuildKit cache mount control pairs', () => {
  it('MUST FIRE: plain apt-get install and pip install without cleanup/cache-mount', async () => {
    const hits = await failedRules([
      'FROM python:3.12-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends gcc',
      'RUN pip install requests',
      'USER 1000',
    ].join('\n'));
    const rules = new Set(hits.map((h) => h.rule));
    assert.ok(rules.has('dockerfile:apt-no-cleanup'));
    assert.ok(rules.has('dockerfile:pip-cache'));
  });

  it('QUIET CONTROLS: BuildKit cache mounts, rm -fr flag order, and ENV PIP_NO_CACHE_DIR=1', async () => {
    const buildkit = await failedRules([
      'FROM python:3.12-slim',
      'RUN --mount=type=cache,target=/var/lib/apt/lists,sharing=locked apt-get update && apt-get install -y --no-install-recommends gcc',
      'RUN --mount=type=cache,target=/root/.cache/pip pip install requests',
      'USER 1000',
    ].join('\n'));
    assert.deepEqual(buildkit.filter((h) => h.rule === 'dockerfile:apt-no-cleanup' || h.rule === 'dockerfile:pip-cache'), []);

    const envAndFr = await failedRules([
      'FROM python:3.12-slim',
      'ENV PIP_NO_CACHE_DIR=1',
      'RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -fr /var/lib/apt/lists/*',
      'RUN pip3 install requests',
      'USER 1000',
    ].join('\n'));
    assert.deepEqual(envAndFr.filter((h) => h.rule === 'dockerfile:apt-no-cleanup' || h.rule === 'dockerfile:pip-cache'), []);
  });

  it('MUST FIRE: unrelated BuildKit cache mount does NOT silence apt-no-cleanup or pip-cache', async () => {
    const wrongMount = await failedRules([
      'FROM python:3.12-slim',
      'RUN --mount=type=cache,target=/tmp/build-cache apt-get update && apt-get install -y --no-install-recommends curl',
      'RUN --mount=type=cache,target=/tmp/other pip install requests',
      'USER 1000',
    ].join('\n'));
    const rules = new Set(wrongMount.map((h) => h.rule));
    assert.ok(rules.has('dockerfile:apt-no-cleanup'));
    assert.ok(rules.has('dockerfile:pip-cache'));
  });
});
