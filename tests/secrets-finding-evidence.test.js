'use strict';

// The stored finding names the pattern and a redacted shape (first four
// characters and length) so the owner can triage; the value never appears.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');

// Assembled at run time: the planted key is never a literal in this file.
const AWS = ['AKIA', 'Z7VXQ2MN', '4PL9RTWB'].join('');
const DB_PASSWORD = 'Zx9fQ2mLp7vTn4Rw';

async function secretFinding(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secret-ev-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), source);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.find((c) => !c.passed && c.name === 'secrets:src/a.js');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('Database URL whose credential slot is a variable reference', () => {
  for (const ref of ['${dbpw}', '$dbpw', '{{ dbpw }}', '%(dbpw)s', '<dbpw>', '${process.env.DB_PW}']) {
    it(`QUIET: postgres://u:${ref}@h`, async () => {
      assert.equal(await secretFinding(`const a = "postgres://u:${ref}@h.internal/app";\n`), undefined);
    });
  }
  it('FIRES: bare process.env.X text inside the string is a literal', async () => {
    assert.ok(await secretFinding('const a = "postgres://u:process.env.DB_PW@h.internal/app";\n'));
  });
  it('QUIET: the sazvy line', async () => {
    assert.equal(await secretFinding('echo "DATABASE_URL=postgresql://sazvy:${dbpw}@127.0.0.1:5432/sazvy"\n'), undefined);
  });
  it('FIRES: a literal password', async () => {
    assert.ok(await secretFinding('const a = "postgres://u:S3cr3tPass@h.internal/app";\n'));
  });
  it('FIRES: a literal glued to a reference', async () => {
    assert.ok(await secretFinding('const a = "postgres://u:S3cr3t${x}@h.internal/app";\n'));
  });
});

describe('secrets finding evidence', () => {
  it('names the pattern, first 4 characters and length', async () => {
    const f = await secretFinding(`const k = "${AWS}";\n`);
    assert.ok(f, 'control: the planted key fires');
    assert.match(f.evidence, /AWS Access Key ID at line 1: AKIA… \(20 chars\)/);
    assert.match(f.message, /AWS Access Key ID/);
  });

  it('the full secret appears nowhere in the finding JSON', async () => {
    const f = await secretFinding(`const k = "${AWS}";\nconst db = "postgres://admin:${DB_PASSWORD}@db.internal/app";\n`);
    assert.ok(f && f.details.length === 2, 'control: both planted secrets fire');
    const json = JSON.stringify(f);
    assert.ok(!json.includes(AWS), 'AWS key leaked into the finding');
    assert.ok(!json.includes(DB_PASSWORD), 'password leaked into the finding');
  });

  it('an env fallback literal is not echoed either', async () => {
    const f = await secretFinding('const p = process.env.ADMIN_PASSWORD ?? "layova-admin-9X";\n');
    assert.ok(f, 'control: the fallback fires');
    assert.ok(!JSON.stringify(f).includes('layova-admin-9X'));
  });
});

describe('connectionStringIsInert — the one definition shared with security:secret', () => {
  const { connectionStringIsInert } = require('../src/core/secret-value-shape');
  it('QUIET: postgresql://u:${dbpw}@h', () => assert.equal(connectionStringIsInert('postgresql://u:${dbpw}@h'), true));
  it('FIRES: postgresql://u:S3cr3tPass@h', () => assert.equal(connectionStringIsInert('postgresql://u:S3cr3tPass@h'), false));
});

describe('security:secret preview', () => {
  const SecurityModule = require('../src/modules/security');
  it('carries 4 characters and the length, and the JSON report never holds the key', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sec-prev-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/a.js'), `const k = "${AWS}";\n`);
      const checks = [];
      await new SecurityModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
      const f = checks.find((c) => !c.passed && c.name.startsWith('security:secret:'));
      assert.ok(f, 'control: the planted key fires');
      assert.match(f.preview, /^AKIA\u2026 \(20 chars\)$/);
      assert.ok(!JSON.stringify(checks).includes(AWS), 'the key leaked into the report JSON');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
