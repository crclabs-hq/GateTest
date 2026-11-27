'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SSRFModule = require('../src/modules/ssrf');
const FakeFixDetectorModule = require('../src/modules/fake-fix-detector');
const CiSecurityModule = require('../src/modules/ci-security');
const AuthBypassModule = require('../src/modules/auth-bypass');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-p2tail-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, severity: meta.severity || (passed ? 'info' : 'error'), ...meta });
    },
  };
}

describe('P2-2 — empty-scope checks mark notApplicable: true', () => {
  it('ssrf:no-files, ci-security:no-files, auth-bypass:no-routes, and fake-fix:no-diff set notApplicable: true', async () => {
    fs.writeFileSync(path.join(tmp, 'README.md'), '# empty\n');

    const ssrfRes = makeResult();
    await new SSRFModule().run(ssrfRes, { projectRoot: tmp });
    assert.strictEqual(ssrfRes.checks.find((c) => c.name === 'ssrf:no-files')?.notApplicable, true);

    const ciRes = makeResult();
    await new CiSecurityModule().run(ciRes, { projectRoot: tmp });
    assert.strictEqual(ciRes.checks.find((c) => c.name === 'ci-security:no-files')?.notApplicable, true);

    const authRes = makeResult();
    await new AuthBypassModule().run(authRes, { projectRoot: tmp });
    assert.strictEqual(authRes.checks.find((c) => c.name === 'auth-bypass:no-routes')?.notApplicable, true);

    const ffRes = makeResult();
    await new FakeFixDetectorModule().run(ffRes, { projectRoot: tmp, getModuleConfig: () => ({ diff: '' }) });
    assert.strictEqual(ffRes.checks.find((c) => c.name === 'fake-fix:no-diff')?.notApplicable, true);
  });
});

describe('P2-3 — SSRF destructuring rename, new URL(tainted), and fake-fix costLedger cleanup', () => {
  it('ssrf taints renamed destructuring binding { url: target } and catches fetch(new URL(target)) (control: original key not tainted)', async () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/proxy.js'), [
      'export async function badRename(req) {',
      '  const { url: target } = req.body;',
      '  return fetch(target);',
      '}',
      'export async function badNewUrl(req) {',
      '  const target = req.query.dest;',
      '  return fetch(new URL(target));',
      '}',
      'export async function controlSafe(req) {',
      '  const url = "https://api.example.com/health";',
      '  const { url: ignored } = req.body;',
      '  void ignored;',
      '  return fetch(url);',
      '}',
    ].join('\n') + '\n');

    const res = makeResult();
    await new SSRFModule().run(res, { projectRoot: tmp });
    const lines = res.checks.filter((c) => !c.passed).map((c) => c.line);
    assert.deepStrictEqual(lines, [3, 7]);
  });

  it('fake-fix-detector bounds costLedger and cleans up auto-generated scanIds while preserving explicit scanId reports', async () => {
    const explicitId = 'explicit-scan-id-test';
    FakeFixDetectorModule.resetCostReport(explicitId);
    const res = makeResult();
    await new FakeFixDetectorModule().run(res, {
      projectRoot: tmp,
      getModuleConfig: () => ({ scanId: explicitId, diff: '' }),
    });
    assert.strictEqual(FakeFixDetectorModule.getCostReport(explicitId).tier, 'full');
    FakeFixDetectorModule.resetCostReport(explicitId);
    assert.strictEqual(FakeFixDetectorModule.getCostReport(explicitId).tier, 'unknown');
  });
});
