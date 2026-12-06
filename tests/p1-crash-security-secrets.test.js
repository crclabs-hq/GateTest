'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecurityModule = require('../src/modules/security');
const SecretsModule = require('../src/modules/secrets');
const { analyzeJsTaint } = require('../src/core/cfg-taint');
const { analyzeJsCryptoKeys } = require('../src/core/ast-crypto-keys');
const { findAstReconstructedSecrets } = require('../src/core/ast-secrets');
const { historyHits } = require('../src/core/secret-history');
const { DEFAULT_MAX_MODULE_FILE_BYTES } = require('../src/core/module-file-guard');
const { ScanLimits } = require('../src/core/scan-limits');

const makeResult = () => {
  const checks = [];
  return { checks, addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } };
};

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const writeOversize = (rel, bytes = DEFAULT_MAX_MODULE_FILE_BYTES + 1024) => {
    const full = write(rel, '');
    fs.truncateSync(full, bytes);
    return full;
  };
  return Promise.resolve().then(() => fn({ dir, write, writeOversize })).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function withCwd(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try { return await fn(); } finally { process.chdir(prev); }
}

describe('security module crash hardening (#31388)', () => {
  it('POSITIVE: handles null/undefined config, missing projectRoot, and URL-only scans without throwing', () => withTempDir('gt-sec-null-', async ({ dir, write }) => {
    write('index.js', 'export const ok = 1;\n');
    await withCwd(dir, async () => {
      const rNull = makeResult();
      await new SecurityModule().run(rNull, null);
      assert.ok(rNull.checks.length > 0);
      await new SecurityModule().run(null, null);
    });
    const rEmpty = makeResult();
    await new SecurityModule().run(rEmpty, {});
    assert.ok(rEmpty.checks.some((c) => c.notChecked === true));

    const rUrl = makeResult();
    await new SecurityModule().run(rUrl, { targetUrl: 'https://example.com' });
    assert.ok(rUrl.checks.some((c) => c.notChecked === true));
    assert.ok(!rUrl.checks.some((c) => c.name === 'security:source-scan'));
  }));

  it('POSITIVE: handles directories named Dockerfile/.env/.npmrc/.gitignore and broken symlinks with honest notChecked', () => withTempDir('gt-sec-dir-', async ({ dir, write }) => {
    write('.git/HEAD', 'ref: refs/heads/main\n');
    for (const d of ['Dockerfile', '.env', '.npmrc', '.gitignore']) fs.mkdirSync(path.join(dir, d));
    fs.symlinkSync(path.join(dir, 'nonexistent-target.js'), path.join(dir, 'broken.js'));
    write('clean.js', 'const greeting = "hello";\nmodule.exports = greeting;\n');

    const result = makeResult();
    await new SecurityModule().run(result, { projectRoot: dir });
    for (const d of ['Dockerfile', '.env', '.npmrc', '.gitignore']) {
      assert.ok(result.checks.some((c) => c.name === `security:not-checked:${d}` && c.notChecked === true), d);
    }
    const srcScan = result.checks.find((c) => c.name === 'security:source-scan');
    assert.ok(srcScan && srcScan.notChecked === true);
  }));

  it('POSITIVE: rejects >5 MB oversize files pre-read and propagates notChecked to summary checks', () => withTempDir('gt-sec-big-', async ({ dir, write, writeOversize }) => {
    writeOversize('huge.js');
    writeOversize('Dockerfile');
    write('ok.js', 'const x = 1;\nmodule.exports = x;\n');

    const mod = new SecurityModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });

    const nc = result.checks.find((c) => c.name === 'security:not-checked:huge.js');
    assert.ok(nc && nc.notChecked === true && nc.reason === 'oversize');
    const dfNc = result.checks.find((c) => c.name === 'security:not-checked:Dockerfile');
    assert.ok(dfNc && dfNc.notChecked === true && dfNc.reason === 'oversize');
    assert.ok(result.checks.find((c) => c.name === 'security:sql-injection-scan')?.notChecked === true);
    assert.ok(result.checks.find((c) => c.name === 'security:secrets-scan')?.notChecked === true);
  }));

  it('POSITIVE: caps aggregate memory at 16 MB in _checkDisclosure and records reason=memory-cap', () => withTempDir('gt-sec-mem-', async ({ dir, write }) => {
    const chunk = 'const line = "abcdefghij";\n'.repeat(140000); // ~3.8 MB (< 5 MB per-file cap)
    for (let i = 0; i < 6; i += 1) write(`part${i}.js`, chunk);
    const mod = new SecurityModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    mod._notCheckedFiles = new Set();
    mod._openCaches();
    const result = makeResult();
    try { mod._checkDisclosure(dir, result); } finally { mod._closeCaches(); }
    assert.ok(result.checks.some((c) => c.notChecked === true && c.reason === 'memory-cap'));
  }));

  it('POSITIVE: non-string depPkg.license, _checkDependencies catch, and $regex metacharacters are handled safely', () => withTempDir('gt-sec-edge-', async ({ dir, write }) => {
    write('package.json', JSON.stringify({ name: 'app', dependencies: { 'obj-gpl': '1.0.0', 'num-lic': '1.0.0', 'arr-lic': '1.0.0' } }));
    write('node_modules/obj-gpl/package.json', JSON.stringify({ name: 'obj-gpl', license: { type: 'GPL-3.0' } }));
    write('node_modules/num-lic/package.json', JSON.stringify({ name: 'num-lic', license: 42 }));
    write('node_modules/arr-lic/package.json', JSON.stringify({ name: 'arr-lic', license: ['MIT'] }));
    write('guards.js', [
      'const path = require("path"); const { basename: $bn } = path; const fs = require("fs");',
      'function readSafe(req) { return fs.readFileSync($bn(req.query.f)); }',
      'function setSafe(obj, req) { const $deny = ["__proto__", "constructor"]; if ($deny.includes(req.body.k)) return; obj[req.body.k] = req.body.v; }',
      'module.exports = { readSafe, setSafe };',
    ].join('\n'));

    const mod = new SecurityModule();
    mod._exec = () => ({ exitCode: 1, stdout: 'not-valid-json' });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });
    assert.ok(result.checks.some((c) => c.name === 'security:license:obj-gpl' && c.passed === false));
    assert.ok(result.checks.find((c) => c.name === 'security:npm-audit')?.notChecked === true);
    assert.ok(!result.checks.some((c) => c.name.startsWith('security:not-checked:')));
  }));

  it('POSITIVE: 500+ level nested ASTs in cfg-taint and ast-crypto-keys never throw RangeError', () => {
    for (const src of [
      `const x = ${Array(600).fill('a').join(' +\n')};\n`,
      `${'{\n'.repeat(600)}const y = req.query.id;\n${'}\n'.repeat(600)}`,
      `const x = ${Array(3500).fill('a').join(' +\n')};\n`,
      `function f() { const x = ${Array(3500).fill('a').join(' +\n')}; }\n`,
      `const x = a${'\n.b'.repeat(15000)};\n`,
    ]) {
      const r = analyzeJsTaint(src, 'deep.js');
      assert.equal(r.status, 'analyzed');
      assert.equal(r.summary.depthExceeded, true);
      assert.ok(r.notChecked.length > 0);
    }
    for (const n of [600, 2500]) {
      const c = analyzeJsCryptoKeys(`const jwt = require("jsonwebtoken");\nconst s = ${Array(n).fill('"a"').join(' +\n')};\njwt.sign({ a: 1 }, s);\n`, 'deep-crypto.js');
      assert.equal(c.ok, false);
      assert.equal(c.reason, 'depth_exceeded');
    }
  });

  it('NEGATIVE/PRESERVATION CONTROL: real SQLi and reflected XSS fire alongside oversize file, and clean repo passes without notChecked', async () => {
    await withTempDir('gt-sec-ctrl-', async ({ dir, write, writeOversize }) => {
      writeOversize('oversize.js');
      write('vuln.js', 'function h(req, res, db) { db.query("SELECT * FROM u WHERE id = " + req.query.id); res.send("<h1>" + req.query.name + "</h1>"); }\nmodule.exports = h;\n');
      const mod = new SecurityModule();
      mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
      const result = makeResult();
      await mod.run(result, { projectRoot: dir });
      assert.ok(result.checks.some((c) => c.name === 'security:not-checked:oversize.js' && c.notChecked === true));
      assert.ok(result.checks.some((c) => c.name.startsWith('security:sql-injection:vuln.js:') && c.passed === false));
      assert.ok(result.checks.some((c) => c.name.startsWith('security:reflected-xss:vuln.js:') && c.passed === false));
    });
    await withTempDir('gt-sec-clean-', async ({ dir, write }) => {
      write('clean.js', 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
      const result = makeResult();
      await new SecurityModule().run(result, { projectRoot: dir });
      assert.ok(result.checks.find((c) => c.name === 'security:source-scan')?.passed === true && !result.checks.find((c) => c.name === 'security:source-scan')?.notChecked);
      assert.ok(result.checks.find((c) => c.name === 'security:sql-injection-scan')?.passed === true && !result.checks.find((c) => c.name === 'security:sql-injection-scan')?.notChecked);
    });
  });
});

describe('secrets module crash hardening (#31487)', () => {
  it('POSITIVE: handles null/undefined config, missing projectRoot, and URL-only scans without throwing', () => withTempDir('gt-secr-null-', async ({ dir, write }) => {
    write('app.js', 'const ok = 1;\nmodule.exports = ok;\n');
    await withCwd(dir, async () => {
      const rNull = makeResult();
      await new SecretsModule().run(rNull, null);
      assert.ok(rNull.checks.some((c) => c.name === 'secrets-scan' && c.passed === true));
      await new SecretsModule().run(null, null);
    });
    for (const cfg of [{}, { targetUrl: 'https://example.com' }]) {
      const res = makeResult();
      await new SecretsModule().run(res, cfg);
      assert.ok(res.checks.some((c) => c.notChecked === true));
    }
  }));

  it('POSITIVE: handles directory named .env/.gitignore, broken symlink, and >5 MB file with honest notChecked propagation', () => withTempDir('gt-secr-hostile-', async ({ dir, write, writeOversize }) => {
    fs.mkdirSync(path.join(dir, '.env'));
    fs.mkdirSync(path.join(dir, '.gitignore'));
    fs.symlinkSync(path.join(dir, 'missing.js'), path.join(dir, 'dangling.js'));
    writeOversize('giant.js');
    write('clean.js', 'const hello = "world";\nmodule.exports = hello;\n');

    const mod = new SecretsModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const result = makeResult();
    await mod.run(result, { projectRoot: dir });
    assert.ok(result.checks.some((c) => c.name === 'secrets:not-checked:giant.js' && c.notChecked === true && c.reason === 'oversize'));
    assert.ok(result.checks.some((c) => c.name === 'secrets:not-checked:.env' && c.notChecked === true));
    assert.ok(result.checks.some((c) => c.name === 'secrets:not-checked:.gitignore' && c.notChecked === true));
    assert.ok(result.checks.find((c) => c.name === 'secrets-scan')?.notChecked === true);
  }));

  it('POSITIVE: ast-secrets iterative walkAst handles 500-level JS source and 5000-level synthetic AST without RangeError', () => {
    const patterns = [{ type: 'AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ }];
    assert.deepEqual(findAstReconstructedSecrets('deep.js', `const x = ${Array(600).fill('"a"').join(' +\n')};\n`, { vendorPatterns: patterns }), []);

    let deepNode = { type: 'Literal', value: 'x', loc: { start: { line: 1 } } };
    for (let i = 0; i < 5000; i += 1) {
      deepNode = { type: 'BinaryExpression', operator: '+', left: deepNode, right: { type: 'Literal', value: 'y' }, loc: { start: { line: 1 } } };
    }
    const fakeIndex = { parse: () => ({ ok: true, dialect: 'estree', ast: { type: 'Program', body: [{ type: 'ExpressionStatement', expression: deepNode }] } }) };
    assert.deepEqual(findAstReconstructedSecrets('synth.js', 'const a = "x" + "y";', { parseIndex: fakeIndex, vendorPatterns: patterns }), []);
  });

  it('POSITIVE: secret-history handles 150k-line sparse buffer and >125k keys without stack overflow, remapping line numbers accurately', () => {
    const mod = new SecretsModule();
    const fakeStripe = ['sk', 'live', '51H7x9K2mN8pQ4rT6vW9yZ2bC5dE8fG1h'].join('_');
    const sparse = new Map([[100000, '// secrets-ok'], [150000, `const key = "${fakeStripe}";`]]);
    const hits1 = historyHits(mod, os.tmpdir(), [{ sha: 'abcdef1234567890', removedIn: '1234567890abcdef', path: 'src/pay.js', lines: sparse }], makeResult());
    assert.ok(hits1.length >= 1 && hits1[0].line === 150000);

    const manyLines = new Map();
    for (let i = 1; i <= 130000; i += 1) manyLines.set(i, `const v${i} = ${i};`);
    assert.deepEqual(historyHits(mod, os.tmpdir(), [{ sha: 'abcdef1234567890', removedIn: '1234567890abcdef', path: 'src/many.js', lines: manyLines }], makeResult()), []);
  });

  it('NEGATIVE/PRESERVATION CONTROL: real secret fires alongside oversize file and .env directory, and clean repo passes without notChecked', async () => {
    const fakeStripe = ['sk', 'live', '51H7x9K2mN8pQ4rT6vW9yZ2bC5dE8fG1h'].join('_');
    await withTempDir('gt-secr-ctrl-', async ({ dir, write, writeOversize }) => {
      writeOversize('huge.js');
      fs.mkdirSync(path.join(dir, '.env'));
      write('config.js', `export const STRIPE = "${fakeStripe}";\n`);
      const mod = new SecretsModule();
      mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
      const result = makeResult();
      await mod.run(result, { projectRoot: dir });
      assert.ok(result.checks.some((c) => c.name === 'secrets:not-checked:huge.js' && c.notChecked === true));
      assert.ok(result.checks.some((c) => c.name === 'secrets:config.js' && c.passed === false && c.severity === 'error'));
    });
    await withTempDir('gt-secr-clean-', async ({ dir, write }) => {
      write('.gitignore', '.env\n*.pem\n*.key\n');
      write('app.js', 'const greeting = "hello world";\nmodule.exports = greeting;\n');
      const result = makeResult();
      await new SecretsModule().run(result, { projectRoot: dir });
      const cleanSummary = result.checks.find((c) => c.name === 'secrets-scan');
      assert.ok(cleanSummary && cleanSummary.passed === true && !cleanSummary.notChecked);
    });
  });
});
