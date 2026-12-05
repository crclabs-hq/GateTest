'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { analyzeJsTlsBypasses } = require('../src/core/ast-tls-bypass');
const TlsSecurityModule = require('../src/modules/tls-security');

function runMod(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ast-tls-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const mod = new TlsSecurityModule();
    const checks = [];
    return mod.run({ addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) }, { projectRoot: root })
      .then(() => checks.filter((c) => c.passed === false && c.name.startsWith('tls-security:')))
      .finally(() => fs.rmSync(root, { recursive: true, force: true }));
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

describe('AST TLS bypass prover — control pairs for multi-line & indirection bypasses', () => {
  it('FIRES on shorthand property, const indirection, and member assignment (JS + TS)', async () => {
    const hits = await runMod({
      'src/indirection.js': [
        'const rejectUnauthorized = false;',
        'const agent = new https.Agent({ rejectUnauthorized });',
        'const verify = !true;',
        'const gotOpts = { strictSSL: verify };',
        'const cfg = {};',
        'cfg.insecure = true;',
      ].join('\n'),
    });
    const ids = hits.map((h) => h.name.split(':')[1]).sort();
    assert.deepStrictEqual(ids, ['js-insecure-flag', 'js-reject-unauthorized', 'js-strict-ssl']);
  });

  it('FIRES on aliased process.env, destructured env, computed key, numeric 0, and Object.assign', async () => {
    const hits = await runMod({
      'src/env-alias.js': [
        'const { env } = process;',
        'const KEY = "NODE_TLS_" + "REJECT_UNAUTHORIZED";',
        'const ZERO = "0";',
        'env[KEY] = ZERO;',
        'Object.assign(process.env, { NODE_TLS_REJECT_UNAUTHORIZED: 0 });',
      ].join('\n'),
    });
    const envHits = hits.filter((h) => h.name.startsWith('tls-security:js-env-bypass:'));
    assert.deepStrictEqual(envHits.map((h) => h.line), [4, 5]);
  });

  it('QUIET on safe const values, reassigned to true, and TypeScript type/interface declarations', async () => {
    const hits = await runMod({
      'src/types-and-safe.ts': [
        'export interface LegacyTlsSpec {',
        '  rejectUnauthorized: false;',
        '  strictSSL: false;',
        '  insecure: true;',
        '}',
        'export type UnsafeShape = { rejectUnauthorized: false };',
        'const rejectUnauthorized = true;',
        'const agent = new https.Agent({ rejectUnauthorized });',
        'const { env } = process;',
        'env.NODE_TLS_REJECT_UNAUTHORIZED = "1";',
      ].join('\n'),
    });
    assert.strictEqual(hits.length, 0, `unexpected findings: ${JSON.stringify(hits)}`);
  });

  it('QUIET when variable is reassigned to unknown runtime expression before use', () => {
    const res = analyzeJsTlsBypasses([
      'let rejectUnauthorized = false;',
      'rejectUnauthorized = readConfig();',
      'new https.Agent({ rejectUnauthorized });',
    ].join('\n'), 'src/dynamic.js');
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.findings, []);
  });
});
