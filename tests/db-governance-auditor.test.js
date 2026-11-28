'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DB_GOVERNANCE_PREDICATE_TYPE, auditDbGovernance, toSarif, renderMarkdown, signDbGovernanceReport, verifyDbGovernanceEnvelope } = require('../src/core/db-governance-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-db-audit.js');
const roots = [];
function plant(files) {
  const dir = makeTempDir('gt-db-gov-');
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const HARDENED_PRISMA = [
  'datasource db {', '  provider = "postgresql"', '  url = env("DATABASE_URL")', '}',
  'model Tenant {', '  id String @id', '  createdAt DateTime @default(now())', '}',
  'model User {', '  id String @id', '  passwordHash String', '  secretDigest String', '  apiKeyHash String', '  encryptedSsn String', '  /// @encrypted', '  taxId String', '  createdAt DateTime @default(now())', '}',
  'model Invoice {', '  id String @id', '  tenantId String', '  createdAt DateTime @default(now())', '}',
  'model AuditLog {', '  id String @id', '  tenantId String', '  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Restrict)', '  createdAt DateTime @default(now())', '}',
].join('\n');

const INLINE_DB_URI = ['postgresql', '://admin:local_fixture_pw@db.example.invalid:5432/app'].join('');
const VULNERABLE_PRISMA = [
  'datasource db {', '  provider = "postgresql"', `  url = "${INLINE_DB_URI}"`, '}',
  'model Organization {', '  id String @id', '  createdAt DateTime @default(now())', '}',
  'model User {', '  id String @id', '  password String', '  ssn String', '  createdAt DateTime @default(now())', '}',
  'model Project {', '  id String @id', '  name String', '  createdAt DateTime @default(now())', '}',
  'model AuditLog {', '  id String @id', '  orgId String', '  org Organization @relation(fields: [orgId], references: [id], onDelete: Cascade)', '  createdAt DateTime @default(now())', '}',
].join('\n');

describe('db-governance-auditor control pairs (Prisma & JSON)', () => {
  it('passes hardened multi-tenant Prisma schema with deterministic SHA-256 digest', () => {
    const dir = plant({ 'prisma/schema.prisma': HARDENED_PRISMA });
    const a = auditDbGovernance({ dir });
    const b = auditDbGovernance({ dir });
    assert.equal(a.verdict, 'PASSED');
    assert.equal(a.exitCode, 0);
    assert.deepEqual(a.findings, []);
    assert.equal(a.modelsAudited, 4);
    assert.equal(a.schemaDigestSha256, b.schemaDigestSha256);
    assert.match(a.schemaDigestSha256, /^[0-9a-f]{64}$/);
  });

  it('blocks vulnerable Prisma schema on all 4 blocking rules with registered namespaces', () => {
    const r = auditDbGovernance({ dir: plant({ 'prisma/schema.prisma': VULNERABLE_PRISMA }) });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(r.exitCode, 1);
    const ids = new Set(r.findings.map((f) => f.ruleId));
    assert.ok(ids.has('data-integrity:plaintext-credential-or-pii-column'));
    assert.ok(ids.has('data-integrity:audit-log-cascade-delete'));
    assert.ok(ids.has('sql-migrations:missing-tenant-scoping-column'));
    assert.ok(ids.has('sql-migrations:plaintext-datasource-url'));
    for (const f of r.findings) assert.match(f.ruleId, /^(?:data-integrity|sql-migrations):/);
  });

  it('emits ADVISORY (exit 0) when only createdAt audit timestamp is missing', () => {
    const r = auditDbGovernance({ dir: plant({ 'schema.prisma': 'model Setting {\n  id String @id\n  key String\n}\n' }) });
    assert.equal(r.verdict, 'ADVISORY');
    assert.equal(r.exitCode, 0);
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].ruleId, 'data-integrity:missing-audit-timestamps');
  });

  it('audits JSON/Drizzle schema manifests (quiet on hardened, blocks vulnerable)', () => {
    const safeJson = JSON.stringify({
      multiTenant: true,
      models: [
        { name: 'Customer', fields: [{ name: 'orgId', type: 'uuid' }, { name: 'apiKey', type: 'text', hashed: true }, { name: 'ssn', type: 'text', encrypted: true }, { name: 'created_at', type: 'timestamp' }] },
        { name: 'ComplianceEvent', fields: [{ name: 'orgId', type: 'uuid', onDelete: 'Restrict' }, { name: 'created_at', type: 'timestamp' }] },
      ],
    });
    const badJson = JSON.stringify({
      multiTenant: true,
      models: [
        { name: 'Order', fields: [{ name: 'cvv', type: 'text' }, { name: 'createdAt', type: 'timestamp' }] },
        { name: 'ComplianceEvent', fields: [{ name: 'workspaceId', type: 'uuid', onDelete: 'Cascade' }, { name: 'createdAt', type: 'timestamp' }] },
      ],
    });
    assert.equal(auditDbGovernance({ dir: plant({ 'db-schema.json': safeJson }) }).verdict, 'PASSED');
    const bad = auditDbGovernance({ dir: plant({ 'billing.schema.json': badJson }) });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.ok(bad.findings.some((f) => f.ruleId === 'data-integrity:plaintext-credential-or-pii-column' && f.field === 'cvv'));
    assert.ok(bad.findings.some((f) => f.ruleId === 'sql-migrations:missing-tenant-scoping-column' && f.model === 'Order'));
    assert.ok(bad.findings.some((f) => f.ruleId === 'data-integrity:audit-log-cascade-delete' && f.model === 'ComplianceEvent'));
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlink, malformed JSON)', () => {
    assert.equal(auditDbGovernance({ dir: plant({}) }).verdict, 'NOT CHECKED');
    const symDir = plant({ 'outside.txt': HARDENED_PRISMA });
    fs.symlinkSync(path.join(symDir, 'outside.txt'), path.join(symDir, 'schema.prisma'));
    const symRes = auditDbGovernance({ dir: symDir });
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.equal(symRes.exitCode, 2);
    assert.ok(symRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    assert.equal(auditDbGovernance({ dir: plant({ 'db-schema.json': '{not-json' }) }).verdict, 'NOT CHECKED');
  });

  it('emits SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 with tamper & wrong-key rejection', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const report = auditDbGovernance({ dir: plant({ 'schema.prisma': VULNERABLE_PRISMA }) });
    const sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, report.findings.length);
    assert.match(renderMarkdown(report), /# Database Governance Audit: BLOCKED/);
    const env = signDbGovernanceReport(report, kp.privateKey);
    const ok = verifyDbGovernanceEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.statement.predicateType, DB_GOVERNANCE_PREDICATE_TYPE);
    assert.equal(verifyDbGovernanceEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('BLOCKED', 'PASSED')).toString('base64') };
    assert.equal(verifyDbGovernanceEnvelope(tampered, kp.publicKey).verified, false);
  });

  it('CLI enforces exit codes 0 / 1 / 2 and signs + verifies envelopes + SARIF', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const dir = plant({ 'prisma/schema.prisma': HARDENED_PRISMA, 'bad.prisma': VULNERABLE_PRISMA, 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey });
    assert.equal(runCli(['--help']).status, 0);
    assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(dir, 'audit.json');
    const sarifPath = path.join(dir, 'audit.sarif.json');
    assert.equal(runCli(['--file', path.join(dir, 'prisma/schema.prisma'), '--sign-key', path.join(dir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(dir, 'pub.pem'), '--json']).status, 0);
    const tamperedPath = path.join(dir, 'tampered.json');
    fs.writeFileSync(tamperedPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', tamperedPath, '--pubkey', path.join(dir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(dir, 'bad.prisma')]).status, 1);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
