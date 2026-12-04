'use strict';

// =============================================================================
// Doctrine 3 Control Pairs for high-precision deterministic security, IaC, CI,
// and license rules (P2.1 / GT-F.322). Every rule below runs its real module on
// a real firing line (positive control) and the hardened idiom beside it
// (quiet control), carrying its machine-counted `// control-pair: <ruleId>`.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { ruleIdentity } = require('../src/core/rule-identity');
const { TestResult } = require('../src/core/runner');
const { analyzeLicenseGraph } = require('../src/core/license-graph');
const DockerfileModule = require('../src/modules/dockerfile');
const CiSecurityModule = require('../src/modules/ci-security');
const TlsSecurityModule = require('../src/modules/tls-security');
const PythonModule = require('../src/modules/python');

function plant(files) {
  const dir = makeTempDir('gt-p2-1-cp-');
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

describe('Dockerfile deterministic security control pairs', () => {
  // control-pair: dockerfile:no-user
  it('dockerfile:no-user fires when no USER is declared and stays quiet with USER appuser', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "index.js"]\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nCMD ["node", "index.js"]\n',
    });
    assert.ok(bad.has('dockerfile:no-user'), `expected dockerfile:no-user, got ${[...bad]}`);
    assert.ok(!good.has('dockerfile:no-user'));
  });

  // control-pair: dockerfile:root-user
  it('dockerfile:root-user fires on USER root and stays quiet on USER app', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nUSER root\nCMD ["node", "index.js"]\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nUSER app\nCMD ["node", "index.js"]\n',
    });
    assert.ok(bad.has('dockerfile:root-user'));
    assert.ok(!good.has('dockerfile:root-user'));
  });

  // Unit test only (no standing control-pair marker yet: n=0 judged findings; keeps precision ratchet strict)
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

  // control-pair: dockerfile:latest-tag
  it('dockerfile:latest-tag fires on FROM node:latest and stays quiet on FROM node:22.11.0-alpine', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:latest\nUSER node\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22.11.0-alpine\nUSER node\n',
    });
    assert.ok(bad.has('dockerfile:latest-tag'));
    assert.ok(!good.has('dockerfile:latest-tag'));
  });

  // control-pair: dockerfile:apt-recommends
  it('dockerfile:apt-recommends fires without --no-install-recommends and stays quiet with it', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*\nUSER nobody\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*\nUSER nobody\n',
    });
    assert.ok(bad.has('dockerfile:apt-recommends'));
    assert.ok(!good.has('dockerfile:apt-recommends'));
  });

  // control-pair: dockerfile:apt-no-cleanup
  it('dockerfile:apt-no-cleanup fires without rm -rf /var/lib/apt/lists/* and stays quiet with cleanup', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends curl\nUSER nobody\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*\nUSER nobody\n',
    });
    assert.ok(bad.has('dockerfile:apt-no-cleanup'));
    assert.ok(!good.has('dockerfile:apt-no-cleanup'));
  });

  // control-pair: dockerfile:apt-split
  it('dockerfile:apt-split fires on multiple separate RUN apt-get update calls and stays quiet on a single chained layer', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends curl\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*\nUSER nobody\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM debian:12-slim\nRUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*\nUSER nobody\n',
    });
    assert.ok(bad.has('dockerfile:apt-split'));
    assert.ok(!good.has('dockerfile:apt-split'));
  });

  // control-pair: dockerfile:pip-cache
  it('dockerfile:pip-cache fires without --no-cache-dir and stays quiet with it', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM python:3.12-slim\nRUN pip install flask\nUSER nobody\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM python:3.12-slim\nRUN pip install --no-cache-dir flask\nUSER nobody\n',
    });
    assert.ok(bad.has('dockerfile:pip-cache'));
    assert.ok(!good.has('dockerfile:pip-cache'));
  });

  // control-pair: dockerfile:npm-dev-in-image
  it('dockerfile:npm-dev-in-image fires on bare npm install and stays quiet on npm ci --omit=dev', async () => {
    const bad = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nRUN npm install\nUSER node\n',
    });
    const good = await firedRules(DockerfileModule, {
      Dockerfile: 'FROM node:22-alpine\nRUN npm ci --omit=dev\nUSER node\n',
    });
    assert.ok(bad.has('dockerfile:npm-dev-in-image'));
    assert.ok(!good.has('dockerfile:npm-dev-in-image'));
  });
});

describe('CI workflow security control pairs', () => {
  const PINNED_SHA = '11bd71901bbe5b1630ceea73d27597364c9af683';

  // control-pair: ci-security:tag-pin
  it('ci-security:tag-pin fires on mutable @v4 tag and stays quiet on full 40-char SHA pin', async () => {
    const bad = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': 'name: CI\non: push\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n',
    });
    const good = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': `name: CI\non: push\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${PINNED_SHA}\n`,
    });
    assert.ok(bad.has('ci-security:tag-pin'));
    assert.ok(!good.has('ci-security:tag-pin'));
  });

  // control-pair: ci-security:branch-pin
  it('ci-security:branch-pin fires on mutable @main branch and stays quiet on full 40-char SHA pin', async () => {
    const bad = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': 'name: CI\non: push\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: acme/tool@main\n',
    });
    const good = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': `name: CI\non: push\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: acme/tool@${PINNED_SHA}\n`,
    });
    assert.ok(bad.has('ci-security:branch-pin'));
    assert.ok(!good.has('ci-security:branch-pin'));
  });

  // control-pair: ci-security:shell-injection
  it('ci-security:shell-injection fires on untrusted github.event interpolation in run: and stays quiet via env:', async () => {
    const bad = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': `name: CI\non: issues\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${PINNED_SHA}\n      - run: echo "\${{ github.event.issue.title }}"\n`,
    });
    const good = await firedRules(CiSecurityModule, {
      '.github/workflows/ci.yml': `name: CI\non: issues\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${PINNED_SHA}\n      - env:\n          TITLE: \${{ github.event.issue.title }}\n        run: printf '%s\\n' "$TITLE"\n`,
    });
    assert.ok(bad.has('ci-security:shell-injection'));
    assert.ok(!good.has('ci-security:shell-injection'));
  });
});

describe('Python TLS, Pickle & License Graph control pairs', () => {
  // control-pair: tls-security:py-unverified-context
  it('tls-security:py-unverified-context fires on ssl._create_unverified_context() and stays quiet on ssl.create_default_context()', async () => {
    const bad = await firedRules(TlsSecurityModule, {
      'app/client.py': 'import ssl\nctx = ssl._create_unverified_context()\n',
    });
    const good = await firedRules(TlsSecurityModule, {
      'app/client.py': 'import ssl\nctx = ssl.create_default_context()\n',
    });
    assert.ok(bad.has('tls-security:py-unverified-context'));
    assert.ok(!good.has('tls-security:py-unverified-context'));
  });

  // control-pair: python:pickle-load
  it('python:pickle-load fires on pickle.loads(data) and stays quiet on json.loads(data)', async () => {
    const bad = await firedRules(PythonModule, {
      'app/loader.py': 'import pickle\ndef parse(raw):\n    return pickle.loads(raw)\n',
    });
    const good = await firedRules(PythonModule, {
      'app/loader.py': 'import json\ndef parse(raw):\n    return json.loads(raw)\n',
    });
    assert.ok(bad.has('python:pickle-load'));
    assert.ok(!good.has('python:pickle-load'));
  });

  // control-pair: transitive-strong-copyleft
  it('transitive-strong-copyleft fires on GPL-3.0-only transitive dependency under MIT root and stays quiet on MIT dependency', () => {
    const badDir = plant({
      'package.json': JSON.stringify({ name: 'acme-app', version: '1.0.0', license: 'MIT', dependencies: { 'gpl-lib': '1.0.0' } }),
      'package-lock.json': JSON.stringify({
        name: 'acme-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'acme-app', version: '1.0.0', license: 'MIT', dependencies: { 'gpl-lib': '1.0.0' } },
          'node_modules/gpl-lib': { version: '1.0.0', license: 'GPL-3.0-only' },
        },
      }),
    });
    const goodDir = plant({
      'package.json': JSON.stringify({ name: 'acme-app', version: '1.0.0', license: 'MIT', dependencies: { 'mit-lib': '1.0.0' } }),
      'package-lock.json': JSON.stringify({
        name: 'acme-app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'acme-app', version: '1.0.0', license: 'MIT', dependencies: { 'mit-lib': '1.0.0' } },
          'node_modules/mit-lib': { version: '1.0.0', license: 'MIT' },
        },
      }),
    });
    const badGraph = analyzeLicenseGraph(badDir, { appName: 'acme-app' });
    const goodGraph = analyzeLicenseGraph(goodDir, { appName: 'acme-app' });
    assert.ok((badGraph.reportable || []).some((p) => p.license && p.license.category === 'strong-copyleft'));
    assert.equal((goodGraph.reportable || []).filter((p) => p.license && p.license.category === 'strong-copyleft').length, 0);
  });
});
