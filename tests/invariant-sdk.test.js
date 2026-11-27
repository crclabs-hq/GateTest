'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { verifyInvariantPack, evaluateInvariantPack } = require('../src/core/invariant-sdk');

const CLIENT_PACK = {
  name: 'acme-fintech-invariants',
  rules: [
    {
      id: 'acme:no-raw-ledger-sql',
      kind: 'forbid-call',
      callees: ['unsafeRawQuery'],
      fromModules: ['@acme/ledger-db'],
      message: 'Direct raw ledger queries bypass audit logging',
      controlPair: {
        vulnerable: { code: 'import { unsafeRawQuery as q } from "@acme/ledger-db"; q("SELECT 1");' },
        safe: { code: 'import { auditedQuery } from "@acme/ledger-db"; auditedQuery("SELECT 1");' },
      },
    },
    {
      id: 'acme:admin-route-requires-rbac',
      kind: 'require-middleware',
      pathPrefix: '/admin',
      guards: ['requireAdminRole', 'requireEnterpriseSession'],
      controlPair: {
        vulnerable: { code: 'router.post("/admin/payouts", (req, res) => res.json({ ok: true }));' },
        safe: { code: 'router.post("/admin/payouts", requireAdminRole, (req, res) => res.json({ ok: true }));' },
      },
    },
    {
      id: 'acme:tenant-isolation',
      kind: 'require-tenant-filter',
      receivers: ['prisma'],
      tenantKeys: ['tenantId'],
      controlPair: {
        vulnerable: { code: 'await prisma.invoice.findMany({ where: { status: "paid" } });' },
        safe: { code: 'await prisma.invoice.findMany({ where: { tenantId: ctx.tenantId, status: "paid" } });' },
      },
    },
    {
      id: 'acme:no-direct-crypto-in-routes',
      kind: 'forbid-import',
      fileMatch: '^routes/',
      modules: ['node:child_process', 'child_process'],
      controlPair: {
        vulnerable: { file: 'routes/export.js', code: 'const cp = require("child_process"); void cp;' },
        safe: { file: 'routes/export.js', code: 'const { queueExport } = require("../jobs/export"); void queueExport;' },
      },
    },
  ],
};

describe('Custom AST/CFG Invariant SDK (Wave 1.2)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-inv-sdk-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('verifies all client invariants via embedded positive/negative control pairs', () => {
    const v = verifyInvariantPack(CLIENT_PACK);
    assert.strictEqual(v.allVerified, true);
    assert.strictEqual(v.verified.length, 4);
    assert.deepStrictEqual(v.unproven, []);
  });

  it('enforces client invariants on a real directory and catches aliased calls, missing RBAC, missing tenantId, and forbidden imports', () => {
    fs.mkdirSync(path.join(tmp, 'routes'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'routes', 'payouts.js'), [
      'const cp = require("child_process");',
      'const { unsafeRawQuery: raw } = require("@acme/ledger-db");',
      'router.post("/admin/payouts", async (req, res) => {',
      '  const rows = await prisma.invoice.findMany({ where: { active: true } });',
      '  raw("SELECT * FROM ledger");',
      '  res.json({ rows, cp });',
      '});',
    ].join('\n'));

    fs.writeFileSync(path.join(tmp, 'routes', 'safe.js'), [
      'const { auditedQuery } = require("@acme/ledger-db");',
      'router.post("/admin/safe", requireAdminRole, async (req, res) => {',
      '  const rows = await prisma.invoice.findMany({ where: { tenantId: req.tenantId } });',
      '  auditedQuery(rows);',
      '  res.json({ rows });',
      '});',
    ].join('\n'));

    const res = evaluateInvariantPack(CLIENT_PACK, tmp);
    const ids = res.findings.map((f) => `${f.file}:${f.ruleId}`).sort();
    assert.deepStrictEqual(ids, [
      'routes/payouts.js:acme:admin-route-requires-rbac',
      'routes/payouts.js:acme:no-direct-crypto-in-routes',
      'routes/payouts.js:acme:no-raw-ledger-sql',
      'routes/payouts.js:acme:tenant-isolation',
    ]);
    assert.ok(res.findings.every((f) => f.standing === 'proven' && f.severity === 'error'));
  });

  it('downgrades any client invariant without a passing control pair to warning (never blocking)', () => {
    const unprovenPack = {
      name: 'draft-pack',
      rules: [
        {
          id: 'draft:untested-rule',
          kind: 'forbid-call',
          callees: ['legacyCall'],
          severity: 'error',
        },
      ],
    };
    fs.writeFileSync(path.join(tmp, 'app.js'), 'legacyCall();\n');
    const res = evaluateInvariantPack(unprovenPack, tmp);
    assert.strictEqual(res.verification.allVerified, false);
    assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].standing, 'unproven');
    assert.strictEqual(res.findings[0].severity, 'warning');
  });
});
