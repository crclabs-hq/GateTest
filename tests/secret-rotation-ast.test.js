'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecretRotationModule = require('../src/modules/secret-rotation');

async function scan(files, ageDays = 120) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secrot-ast-'));
  try {
    const past = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      fs.utimesSync(full, past, past);
    }
    const mod = new SecretRotationModule();
    const checks = [];
    await mod.run({ addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) }, { projectRoot: root });
    return checks.filter((c) => c.passed === false && c.name.startsWith('secret-rotation:'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('SecretRotationModule — AST constant-string folding & regex exclusion control pairs', () => {
  it('FIRES on split/concatenated, template-folded, array-joined, and modern vendor credentials', async () => {
    const ghTail = 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
    const npmTail = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const hits = await scan({
      'src/config.js': [
        `const GH = "ghp_" + "${ghTail}";`,
        `const PREFIX = "npm_"; const NPM = \`\${PREFIX}${npmTail}\`;`,
        'const STRIPE = ["whsec_", "1234567890abcdef1234567890abcdef"].join("");',
      ].join('\n'),
    });
    const kinds = hits.map((h) => h.kind).sort();
    assert.deepStrictEqual(kinds, ['github-pat', 'npm-token', 'stripe-webhook']);
  });

  it('QUIET on regex literal detector definitions and dynamic runtime expressions', async () => {
    const hits = await scan({
      'src/detector.js': [
        'const PEM_RE = /-----BEGIN PRIVATE KEY-----/g;',
        'const GH_RE = /ghp_[A-Za-z0-9]{36}/g;',
        'const dyn = "ghp_" + process.env.TOKEN_BODY;',
      ].join('\n'),
    });
    assert.strictEqual(hits.length, 0, `unexpected findings: ${JSON.stringify(hits)}`);
  });
});
