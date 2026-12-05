'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');
const AuthBypassDetector = require('../src/modules/auth-bypass');
const NPlusOneModule = require('../src/modules/n-plus-one');
const { parseBashScript } = require('../src/core/ast-bash');
const { codeOnly, exprIsSafe } = require('../src/modules/n-plus-one/loop-values');
const {
  DEFAULT_MAX_MODULE_FILE_BYTES,
  safeReadTextFile,
  resolveProjectRoot,
} = require('../src/core/module-file-guard');
const { ScanLimits } = require('../src/core/scan-limits');

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, ...meta });
    },
  };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const writeOversize = (rel, bytes = DEFAULT_MAX_MODULE_FILE_BYTES + 1024) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
    fs.truncateSync(full, bytes);
    return full;
  };
  return Promise.resolve()
    .then(() => fn({ dir, write, writeOversize }))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function withCwd(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

describe('module-file-guard shared helpers', () => {
  it('resolves projectRoot safely from null/empty/valid configs', () => {
    assert.equal(resolveProjectRoot(null), process.cwd());
    assert.equal(resolveProjectRoot(undefined), process.cwd());
    assert.equal(resolveProjectRoot({}), process.cwd());
    assert.equal(resolveProjectRoot({ projectRoot: '/tmp/proj' }), '/tmp/proj');
  });

  it('rejects oversize files via statSync before reading and handles read errors', () => withTempDir('gt-mfg-', ({ dir, write, writeOversize }) => {
    const okFile = write('ok.txt', 'hello');
    const okRes = safeReadTextFile(okFile);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.content, 'hello');
    assert.equal(okRes.size, 5);

    const bigFile = writeOversize('big.js');
    const bigRes = safeReadTextFile(bigFile);
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.reason, 'oversize');
    assert.ok(bigRes.size > DEFAULT_MAX_MODULE_FILE_BYTES);
    assert.equal(bigRes.maxBytes, DEFAULT_MAX_MODULE_FILE_BYTES);

    const missingRes = safeReadTextFile(path.join(dir, 'nope.js'));
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.reason, 'read-error');
    assert.ok(typeof missingRes.error === 'string' && missingRes.error.length > 0);

    const dirRes = safeReadTextFile(dir);
    assert.equal(dirRes.ok, false);
    assert.equal(dirRes.reason, 'read-error');
  }));
});

describe('bashSafety crash hardening (#31541)', () => {
  it('POSITIVE: non-object package.json (null, [], "str") does not throw', async () => {
    for (const raw of ['null', '[]', '"str"', '{"scripts": []}', '{"scripts": null}']) {
      await withTempDir('gt-bash-pkg-', async ({ dir, write }) => {
        write('package.json', raw);
        const result = makeResult();
        await new BashSafetyModule().run(result, { projectRoot: dir });
        assert.ok(result.checks.some((c) => c.name === 'bash-safety-clean' && c.passed), raw);
      });
    }
  });

  it('POSITIVE: 200-level nested $("$($(...))") in .sh does not throw RangeError', async () => {
    const nested = `${'$("'.repeat(200)}echo ok${'")'.repeat(200)}`;
    const ast = parseBashScript(`#!/bin/bash\nset -e\nX=${nested}\n`);
    assert.equal(ast.kind, 'Program');

    await withTempDir('gt-bash-nest-', async ({ dir, write }) => {
      write('deep.sh', `#!/bin/bash\nset -e\nX=${nested}\n`);
      const result = makeResult();
      await new BashSafetyModule().run(result, { projectRoot: dir });
      assert.ok(result.checks.length > 0);
    });
  });

  it('POSITIVE: run([], null) and run(result, null) do not throw', () => withTempDir('gt-bash-null-', async ({ dir }) => {
    await withCwd(dir, async () => {
      await assert.doesNotReject(() => new BashSafetyModule().run([], null));
      const result = makeResult();
      await assert.doesNotReject(() => new BashSafetyModule().run(result, null));
      assert.ok(result.checks.some((c) => c.name === 'bash-safety-clean'));
    });
  }));

  it('POSITIVE: oversize .sh (>5 MiB) emits bash-safety:not-checked with reason and never claims clean', () => withTempDir('gt-bash-big-', async ({ dir, writeOversize }) => {
    writeOversize('huge.sh');
    const mod = new BashSafetyModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });
    const nc = result.checks.find((c) => c.name.startsWith('bash-safety:not-checked'));
    assert.ok(nc, `expected bash-safety:not-checked, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(nc.passed, false);
    assert.equal(nc.severity, 'info');
    assert.equal(nc.notChecked, true);
    assert.equal(nc.reason, 'oversize');
    assert.match(nc.message, /exceeds/i);
    assert.ok(!result.checks.some((c) => c.name === 'bash-safety-clean'));
  }));

  it('POSITIVE: oversize package.json (>5 MiB) emits bash-safety:not-checked even under default ScanLimits', () => withTempDir('gt-bash-bigpkg-', async ({ dir, writeOversize }) => {
    writeOversize('package.json');
    const result = makeResult();
    await new BashSafetyModule().run(result, { projectRoot: dir });
    const nc = result.checks.find((c) => c.name === 'bash-safety:not-checked:package.json');
    assert.ok(nc, `expected bash-safety:not-checked:package.json, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(nc.passed, false);
    assert.equal(nc.severity, 'info');
    assert.equal(nc.notChecked, true);
    assert.equal(nc.reason, 'oversize');
    assert.ok(!result.checks.some((c) => c.name === 'bash-safety-clean'));
  }));

  it('NEGATIVE CONTROL: real bashSafety defects (set +e and || true) still fire cleanly', () => withTempDir('gt-bash-ctrl-', async ({ dir, write }) => {
    write('deploy.sh', '#!/bin/bash\nset +e\nnode deploy.js || true\n');
    const result = makeResult();
    await new BashSafetyModule().run(result, { projectRoot: dir });
    assert.ok(result.checks.some((c) => c.name.startsWith('bash-safety:set-e-disabled:') && !c.passed));
    assert.ok(result.checks.some((c) => c.name.startsWith('bash-safety:pipe-true:') && !c.passed));
  }));
});

describe('authBypass crash hardening (#31638)', () => {
  it('POSITIVE: run(result, null) and run([], null) do not throw', () => withTempDir('gt-auth-null-', async ({ dir }) => {
    await withCwd(dir, async () => {
      await assert.doesNotReject(() => new AuthBypassDetector().run([], null));
      const result = makeResult();
      await assert.doesNotReject(() => new AuthBypassDetector().run(result, null));
      assert.ok(result.checks.some((c) => c.name === 'auth-bypass:no-routes'));
    });
  }));

  it('POSITIVE: oversize .js (>5 MiB) emits auth-bypass:not-checked with reason and never silently passes', () => withTempDir('gt-auth-big-', async ({ dir, writeOversize }) => {
    writeOversize('routes/admin.js');
    const mod = new AuthBypassDetector();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });
    const nc = result.checks.find((c) => c.name.startsWith('auth-bypass:not-checked'));
    assert.ok(nc, `expected auth-bypass:not-checked, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(nc.passed, false);
    assert.equal(nc.severity, 'info');
    assert.equal(nc.notChecked, true);
    assert.equal(nc.reason, 'oversize');
    assert.match(nc.message, /exceeds/i);
    assert.ok(!result.checks.some((c) => c.name === 'auth-bypass:no-routes'));
    assert.ok(!result.checks.some((c) => c.name === 'auth-bypass:all-protected'));
  }));

  it('NEGATIVE CONTROL: real authBypass defect still fires cleanly', () => withTempDir('gt-auth-ctrl-', async ({ dir, write }) => {
    write('routes/users.js', [
      'const express = require("express");',
      'const router = express.Router();',
      'router.delete("/api/users/:id", async (req, res) => {',
      '  await db.users.delete({ id: req.params.id });',
      '  res.json({ deleted: true });',
      '});',
      'module.exports = router;',
    ].join('\n'));
    const result = makeResult();
    await new AuthBypassDetector().run(result, { projectRoot: dir });
    const hit = result.checks.find((c) => c.name === 'auth-bypass:routes/users.js' && !c.passed);
    assert.ok(hit, `expected auth-bypass finding, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(hit.severity, 'error');
  }));
});

describe('nPlusOne crash hardening (#31532)', () => {
  it('POSITIVE: run(result, null) and run([], null) do not throw', () => withTempDir('gt-npo-null-', async ({ dir }) => {
    await withCwd(dir, async () => {
      await assert.doesNotReject(() => new NPlusOneModule().run([], null));
      const result = makeResult();
      await assert.doesNotReject(() => new NPlusOneModule().run(result, null));
      assert.ok(result.checks.some((c) => c.name === 'n-plus-one:no-files'));
    });
  }));

  it('POSITIVE: oversize .js (>5 MiB) emits n-plus-one:not-checked with reason', () => withTempDir('gt-npo-big-', async ({ dir, writeOversize }) => {
    writeOversize('dist-like/bundle.js');
    const mod = new NPlusOneModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });
    const nc = result.checks.find((c) => c.name.startsWith('n-plus-one:not-checked'));
    assert.ok(nc, `expected n-plus-one:not-checked, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(nc.passed, false);
    assert.equal(nc.severity, 'info');
    assert.equal(nc.notChecked, true);
    assert.equal(nc.reason, 'oversize');
    assert.match(nc.message, /exceeds/i);
    const summary = result.checks.find((c) => c.name === 'n-plus-one:summary');
    assert.ok(summary && summary.notChecked === true);
  }));

  it('POSITIVE: 200-level nested `${`${...}`}` template does not throw RangeError and fails closed', async () => {
    const deepTpl = `${'`${'.repeat(200)}id${'}`'.repeat(200)}`;
    const out = codeOnly(deepTpl);
    assert.equal(typeof out, 'string');
    assert.equal(exprIsSafe(deepTpl, new Set(), null), false);

    await withTempDir('gt-npo-nest-', async ({ dir, write }) => {
      write('src/deep.js', [
        'async function load(items) {',
        '  let i = 0;',
        '  while (i < items.length) {',
        `    const q = ${deepTpl};`,
        '    await db.query(q);',
        '    i += 1;',
        '  }',
        '}',
      ].join('\n'));
      const result = makeResult();
      await assert.doesNotReject(() => new NPlusOneModule().run(result, { projectRoot: dir }));
      assert.ok(result.checks.some((c) => c.name.startsWith('n-plus-one:query-in-loop:')));
    });
  });

  it('NEGATIVE CONTROL: real nPlusOne defect still fires cleanly', () => withTempDir('gt-npo-ctrl-', async ({ dir, write }) => {
    write('src/orders.js', [
      'async function loadOrders(users) {',
      '  for (const user of users) {',
      '    await db.query("SELECT * FROM orders WHERE user_id = $1", [user.id]);',
      '  }',
      '}',
    ].join('\n'));
    const result = makeResult();
    await new NPlusOneModule().run(result, { projectRoot: dir });
    const hit = result.checks.find((c) => c.name.startsWith('n-plus-one:query-in-loop:') && !c.passed);
    assert.ok(hit, `expected n-plus-one finding, got: ${result.checks.map((c) => c.name).join(', ')}`);
    assert.equal(hit.severity, 'error');
  }));
});
