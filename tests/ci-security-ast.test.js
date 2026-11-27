'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CiSecurityModule = require('../src/modules/ci-security');

async function scan(root) {
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, details = {}) {
      checks.push({ name, passed, ...details });
    },
  };
  await new CiSecurityModule().run(result, { projectRoot: root });
  return result;
}

function writeWf(root, name, lines) {
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
}

describe('AST CI Workflow YAML Parser & Security Prover', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci-ast-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('pwn-request: detects actions/checkout PR head ref beyond 12 lines of with: inputs & comments', async () => {
    writeWf(tmp, 'pwn-deep.yml', [
      'name: pwn-deep',
      'on: pull_request_target',
      'permissions: { contents: read }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@692973e3d937129bcbf40652eb9f2f61becf3332',
      '        with:',
      '          fetch-depth: 0',
      '          submodules: recursive',
      '          lfs: false',
      '          clean: true',
      '          persist-credentials: false',
      '          show-progress: false',
      '          set-safe-directory: true',
      '          # comment 1',
      '          # comment 2',
      '          # comment 3',
      '          # comment 4',
      '          # comment 5',
      '          # comment 6',
      '          ref: ${{ github.event.pull_request.head.sha }}',
    ]);
    const bad = await scan(tmp);
    assert.ok(bad.checks.some((c) => c.name.startsWith('ci-security:pwn-request:')));

    // Control: base ref after 14 lines of with: options stays plain pr-target warning
    writeWf(tmp, 'pwn-deep.yml', [
      'name: pwn-deep',
      'on: pull_request_target',
      'permissions: { contents: read }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@692973e3d937129bcbf40652eb9f2f61becf3332',
      '        with:',
      '          fetch-depth: 0',
      '          submodules: recursive',
      '          lfs: false',
      '          clean: true',
      '          persist-credentials: false',
      '          show-progress: false',
      '          set-safe-directory: true',
      '          ref: ${{ github.event.pull_request.base.sha }}',
    ]);
    const safe = await scan(tmp);
    assert.strictEqual(safe.checks.find((c) => c.name.startsWith('ci-security:pwn-request:')), undefined);
    assert.ok(safe.checks.some((c) => c.name.startsWith('ci-security:pr-target:')));
  });

  it('flow-style permissions: catches inline { id-token: write } on pwn-request and honors { actions: read } on workflow_run', async () => {
    // Vulnerable: inline flow permissions grants id-token: write on pwn-request
    writeWf(tmp, 'oidc-flow.yml', [
      'name: oidc-flow',
      'on: pull_request_target',
      'permissions: { contents: read, id-token: write }',
      'jobs:',
      '  deploy:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@692973e3d937129bcbf40652eb9f2f61becf3332',
      '        with: { ref: "${{ github.head_ref }}" }',
    ]);
    const bad = await scan(tmp);
    assert.ok(bad.checks.some((c) => c.name.startsWith('ci-security:oidc-in-untrusted-context:')));
    assert.ok(bad.checks.some((c) => c.name.startsWith('ci-security:pwn-request:')));

    // Control: workflow_run with inline flow permissions { actions: read } must NOT warn missing actions:read
    fs.unlinkSync(path.join(tmp, '.github', 'workflows', 'oidc-flow.yml'));
    writeWf(tmp, 'wr-flow.yml', [
      'name: wr-flow',
      'on:',
      '  workflow_run:',
      '    workflows: [CI]',
      '    types: [completed]',
      'permissions: { contents: read, actions: read }',
      'jobs:',
      '  inspect:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ok',
    ]);
    const ok = await scan(tmp);
    assert.strictEqual(ok.checks.find((c) => c.name.startsWith('ci-security:workflow-run-missing-actions-read:')), undefined);
  });

  it('soft-fail gate: catches continue-on-error: true even after a >15-line run: block invoking gatetest', async () => {
    const padding = Array.from({ length: 18 }, (_, i) => `          echo "prep step ${i}"`);
    writeWf(tmp, 'softfail-long.yml', [
      'name: softfail-long',
      'on: push',
      'permissions: { contents: read }',
      'jobs:',
      '  gate:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Run security gate',
      '        run: |',
      ...padding,
      '          npx gatetest --suite quick',
      '        continue-on-error: true',
    ]);
    const bad = await scan(tmp);
    assert.ok(bad.checks.some((c) => c.name.startsWith('ci-security:soft-fail-gate:')));

    // Control: continue-on-error: true on a separate non-gate upload step stays quiet
    writeWf(tmp, 'softfail-long.yml', [
      'name: softfail-long',
      'on: push',
      'permissions: { contents: read }',
      'jobs:',
      '  gate:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Run security gate',
      '        run: npx gatetest --suite quick',
      '      - name: Upload summary',
      '        run: echo done',
      '        continue-on-error: true',
    ]);
    const ok = await scan(tmp);
    assert.strictEqual(ok.checks.find((c) => c.name.startsWith('ci-security:soft-fail-gate:')), undefined);
  });
});
