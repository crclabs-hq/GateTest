'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { verifyDataRoom } = require('../src/core/dataroom-packager');
const {
  computeBurndown,
  severityCountsFromReport,
  encodeModuleSummary,
  storedModulesOf,
  extractSeverityFromModuleSummary,
  burndownFromHistoryRows,
  loadPresaleBurndown,
  resolvePresaleSigningKey,
  buildPresaleExport,
  BURNDOWN_FILE,
} = require('../src/core/presale-audit');
const { euReadinessFromStoredModules } = require('../src/core/eu-readiness-stored');
const historyStore = require('../website/app/lib/scan-history-store');
const { buildTrendFromHistory } = require('../website/app/lib/weekly-digest');
const { siteModelFromRow } = require('../website/app/lib/grade-page-site');
const { BUDGET_SKIP_REASON } = require('../website/app/lib/gate-verdict');
const { TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../website/app/lib/tenant-rls');
const ledger = require('./helpers/schema-ledger');

const RESCANS = [
  { scannedAt: '2026-12-03T10:00:00Z', critical: 4, high: 9 },
  { scannedAt: '2026-12-05T10:00:00Z', critical: 1, high: 3 },
  { scannedAt: '2026-12-08T10:00:00Z', critical: 0, high: 0 },
];
const SBOM = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'acorn', version: '8.14.0' }] };

describe('presale burn-down', () => {
  it('three rescans trend to zero (oldest first, whatever the input order)', () => {
    const b = computeBurndown([RESCANS[2], RESCANS[0], RESCANS[1]]);
    assert.equal(b.status, 'CHECKED');
    assert.deepEqual(b.rescans.map((r) => r.total), [13, 4, 0]);
    assert.deepEqual(b.rescans.map((r) => r.delta), [null, -9, -4]);
    assert.equal(b.trend, 'down');
    assert.equal(b.cleared, true);
  });
  it('control: a regression is reported as up and not cleared', () => {
    const b = computeBurndown([RESCANS[1], { scannedAt: '2026-12-09T00:00:00Z', critical: 2, high: 5 }]);
    assert.equal(b.trend, 'up');
    assert.equal(b.cleared, false);
  });
  it('a row with no severity counts is NOT CHECKED, never zero', () => {
    const b = computeBurndown([{ scannedAt: '2026-12-01T00:00:00Z' }, RESCANS[0]]);
    assert.equal(b.rescans[0].status, 'NOT CHECKED');
    assert.equal(b.rescans[0].critical, null);
    assert.equal(b.checkedCount, 1);
    assert.equal(b.trend, 'baseline');
    assert.equal(computeBurndown([{ scannedAt: '2026-12-01T00:00:00Z' }]).status, 'NOT CHECKED');
    assert.equal(computeBurndown([]).status, 'NOT CHECKED');
  });
  it('control: clean rescan 1 followed by NOT CHECKED rescan 2 MUST NOT report cleared: true', () => {
    const cleanThenUnknown = computeBurndown([
      { scannedAt: '2026-12-08T10:00:00Z', critical: 0, high: 0 },
      { scannedAt: '2026-12-09T10:00:00Z', critical: null, high: null },
    ]);
    assert.equal(cleanThenUnknown.status, 'CHECKED');
    assert.equal(cleanThenUnknown.rescans[1].status, 'NOT CHECKED');
    assert.equal(cleanThenUnknown.cleared, false);

    const cleanThenClean = computeBurndown([
      { scannedAt: '2026-12-08T10:00:00Z', critical: 0, high: 0 },
      { scannedAt: '2026-12-09T10:00:00Z', critical: 0, high: 0 },
    ]);
    assert.equal(cleanThenClean.cleared, true);
  });
  it('severityCountsFromReport tallies findings and refuses a report without them', () => {
    assert.deepEqual(severityCountsFromReport({ findings: [{ severity: 'critical' }, { severity: 'HIGH' }, { severity: 'low' }] }), { critical: 1, high: 1 });
    assert.deepEqual(severityCountsFromReport({}), { critical: null, high: null });
  });
});

describe('presale data-room export', () => {
  const keys = generateAttestationKeypair();
  const base = () => ({ report: { findings: [] }, sbom: SBOM, history: RESCANS, generatedAt: '2026-12-08T10:00:00.000Z',
    privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem });

  it('bundles report, SBOM and burn-down; the bundle verifies, signed', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    const r = buildPresaleExport({ ...base(), outDir });
    assert.equal(r.ok, true, JSON.stringify(r.verification));
    assert.equal(r.verification.signature.verified, true);
    const burn = JSON.parse(fs.readFileSync(path.join(outDir, BURNDOWN_FILE), 'utf8'));
    assert.deepEqual(burn.rescans.map((x) => x.total), [13, 4, 0]);
    assert.ok(fs.existsSync(path.join(outDir, 'license-sbom.cdx.json')));
  });
  it('control: a tampered burn-down fails verification', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    assert.equal(buildPresaleExport({ ...base(), outDir }).ok, true);
    fs.writeFileSync(path.join(outDir, BURNDOWN_FILE), '{"forged":true}\n');
    const v = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem });
    assert.equal(v.verdict, 'BLOCKED');
    assert.deepEqual(v.tamperedFiles, ['presale-burndown.json']);
  });
  it('control: no signing key is NOT CHECKED, nothing written', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    const r = buildPresaleExport({ ...base(), privateKeyPem: undefined, outDir });
    assert.equal(r.verdict, 'NOT CHECKED');
    assert.equal(r.ok, false);
    assert.equal(fs.existsSync(outDir), false);
  });
  it('env-wired signing key produces a signed bundle verified offline; missing/malformed env key is NOT CHECKED', () => {
    const outDirOk = path.join(makeTempDir('gt-presale-env-ok-'), 'room');
    const singleLinePem = keys.privateKeyPem.replace(/\n/g, '\\n');
    const env = { GATETEST_DATAROOM_SIGNING_KEY: singleLinePem };
    const resolved = resolvePresaleSigningKey(env);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.source, 'GATETEST_DATAROOM_SIGNING_KEY');
    const r = buildPresaleExport({ report: { findings: [] }, sbom: SBOM, history: RESCANS, generatedAt: '2026-12-08T10:00:00.000Z', env, outDir: outDirOk });
    assert.equal(r.ok, true, JSON.stringify(r.verification));
    assert.equal(r.verification.signature.verified, true);
    const offline = verifyDataRoom(outDirOk, { publicKeyPem: resolved.publicKeyPem });
    assert.equal(offline.signature.verified, true);
    assert.deepEqual(offline.tamperedFiles, []);

    const outDirMissing = path.join(makeTempDir('gt-presale-env-miss-'), 'room');
    const missing = buildPresaleExport({ report: { findings: [] }, sbom: SBOM, history: RESCANS, env: {}, outDir: outDirMissing });
    assert.equal(missing.ok, false);
    assert.equal(missing.verdict, 'NOT CHECKED');
    assert.equal(fs.existsSync(outDirMissing), false);

    const outDirBad = path.join(makeTempDir('gt-presale-env-bad-'), 'room');
    const bad = buildPresaleExport({ report: { findings: [] }, sbom: SBOM, history: RESCANS, env: { GATETEST_DATAROOM_SIGNING_KEY: 'not-a-pem' }, outDir: outDirBad });
    assert.equal(bad.ok, false);
    assert.equal(bad.verdict, 'NOT CHECKED');
    assert.equal(fs.existsSync(outDirBad), false);
  });
});

describe('GT-C.24 resolvePresaleSigningKey validation controls', () => {
  const keys = generateAttestationKeypair();
  const otherKeys = generateAttestationKeypair();

  it('resolves canonical and fallback env vars and derives matching SPKI public key', () => {
    for (const envName of ['GATETEST_DATAROOM_SIGNING_KEY', 'DATAROOM_SIGNING_KEY', 'ATTESTATION_PRIVATE_KEY', 'ATTESTATION_SIGNING_KEY']) {
      const r = resolvePresaleSigningKey({ [envName]: keys.privateKeyPem });
      assert.equal(r.ok, true, envName);
      assert.equal(r.source, envName);
      assert.equal(r.keyId, keys.keyId);
      assert.match(r.publicKeyPem, /BEGIN PUBLIC KEY/);
    }
    const withPub = resolvePresaleSigningKey({ GATETEST_DATAROOM_SIGNING_KEY: keys.privateKeyPem, GATETEST_DATAROOM_PUBLIC_KEY: keys.publicKeyPem });
    assert.equal(withPub.ok, true);
    assert.equal(withPub.keyId, keys.keyId);
  });

  it('control: rejects missing, malformed, non-Ed25519, or mismatched public key without echoing key material', () => {
    assert.equal(resolvePresaleSigningKey({}).ok, false);
    const sentinel = 'SECRET_BAD_PEM_TOKEN_999';
    const bad = resolvePresaleSigningKey({ GATETEST_DATAROOM_SIGNING_KEY: sentinel });
    assert.equal(bad.ok, false);
    assert.ok(!bad.reason.includes(sentinel), 'error message must never echo secret input');

    const { privateKey: rsaPem } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const rsaRes = resolvePresaleSigningKey({ GATETEST_DATAROOM_SIGNING_KEY: rsaPem });
    assert.equal(rsaRes.ok, false);
    assert.match(rsaRes.reason, /Ed25519/);

    const mismatch = resolvePresaleSigningKey({ GATETEST_DATAROOM_SIGNING_KEY: keys.privateKeyPem, GATETEST_DATAROOM_PUBLIC_KEY: otherKeys.publicKeyPem });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.reason, /does not match/);

    // Cross-family isolation: Key A in GATETEST_DATAROOM_SIGNING_KEY must not collide with Key B in ATTESTATION_PUBLIC_KEY.
    const crossFamily = resolvePresaleSigningKey({
      GATETEST_DATAROOM_SIGNING_KEY: keys.privateKeyPem,
      ATTESTATION_PUBLIC_KEY: otherKeys.publicKeyPem,
    });
    assert.equal(crossFamily.ok, true);
    assert.equal(crossFamily.source, 'GATETEST_DATAROOM_SIGNING_KEY');
    assert.equal(crossFamily.keyId, keys.keyId);
  });
});

describe('GT-C.24 severity persistence in module_summary & reader compatibility', () => {
  beforeEach(() => ledger.at(16));
  afterEach(() => ledger.reset());

  it('severityCountsFromReport fails closed on unparsed, partial, truncated, fallback-engine, or unknown-severity reports', () => {
    const NONE = { critical: null, high: null };
    assert.deepEqual(severityCountsFromReport({ critical: 2, high: 3 }), { critical: 2, high: 3 });
    assert.deepEqual(severityCountsFromReport({ severity: { critical: 0, high: 0 } }), { critical: 0, high: 0 });
    assert.deepEqual(severityCountsFromReport({ summary: { critical: 1, high: 4 } }), { critical: 1, high: 4 });
    // Positive control: complete clean CLI scan -> { critical: 0, high: 0 }
    assert.deepEqual(severityCountsFromReport({
      engine: 'cli', totalIssues: 0, unparsedFiles: 0, findings: [],
      modules: [{ name: 'sec', status: 'passed', issues: 0 }],
    }), { critical: 0, high: 0 });
    // Incomplete / honesty failure controls
    const cleanBase = { engine: 'cli', totalIssues: 0, totalModules: 1, unparsedFiles: 0, findings: [], modules: [{ name: 'sec', status: 'passed', issues: 0 }] };
    assert.deepEqual(severityCountsFromReport(cleanBase), { critical: 0, high: 0 });
    for (const [label, patch] of [
      ['unparsedFiles number', { unparsedFiles: 1 }],
      ['unparsedFiles array', { unparsedFiles: ['broken.js'] }],
      ['readCoverage.unread', { readCoverage: { unread: 2 } }],
      ['engineMeta.gateStatus PARTIAL', { engineMeta: { gateStatus: 'PARTIAL' } }],
      ['engineMeta.gateStatus NOT_CHECKED', { engineMeta: { gateStatus: 'NOT_CHECKED' } }],
      ['gateStatus PARTIAL', { gateStatus: 'PARTIAL' }],
      ['engine runTier', { engine: 'runTier' }],
      ['engine unavailable', { engine: 'unavailable' }],
      ['findings < totalIssues', { findings: [{ severity: 'low' }], totalIssues: 2 }],
      ['empty findings w/ totalIssues', { findings: [], totalIssues: 5 }],
      ['findingSummary.total > findings.length', { findings: [{ severity: 'low' }], findingSummary: { total: 501 } }],
      ['engineMeta.diffScope', { engineMeta: { diffScope: { scope: 'diff', filesNotChecked: 40 } } }],
      ['report.diffScope', { diffScope: { base: 'main', changed: ['a.js'] } }],
      ['engineMeta.budget.deferredCount', { engineMeta: { budget: { deferredCount: 2 } } }],
      ['report.budget.deferredCount', { budget: { deferredCount: 1 } }],
      ['report.budgetDeferredCount', { budgetDeferredCount: 1 }],
      ['engineMeta.deferred', { engineMeta: { deferred: ['mutation'] } }],
      ['engineMeta.workspaceTruncated', { engineMeta: { workspaceTruncated: true } }],
      ['engineMeta.coverage.truncated', { engineMeta: { coverage: { truncated: true } } }],
      ['report.coverage.truncated', { coverage: { truncated: true } }],
      ['engineMeta.resultTruncated bool', { engineMeta: { resultTruncated: true } }],
      ['engineMeta.resultTruncated object', { engineMeta: { resultTruncated: { detailsCut: 50, findingsCut: 300, metaDropped: ['coverage'], reason: 'cap' } } }],
      ['engineMeta.crashed.count', { engineMeta: { crashed: { count: 1 } } }],
      ['engineMeta.error', { engineMeta: { error: 'boom' } }],
      ['report.error', { error: 'clone failed' }],
      ['status failed', { status: 'failed' }],
      ['engineMeta.interrupted bool', { engineMeta: { interrupted: true } }],
      ['engineMeta.interrupted object', { engineMeta: { interrupted: { signal: 'SIGTERM', running: ['security'], notStarted: ['lint'] } } }],
      ['report.gateStatus PARTIAL not shadowed by em.gateStatus PASSED', { gateStatus: 'PARTIAL', engineMeta: { gateStatus: 'PASSED' } }],
      ['engineMeta.modulesNotChecked', { engineMeta: { modulesNotChecked: ['secrets'] } }],
      ['engineMeta.modulesRequested', { engineMeta: { modulesRequested: ['security'] } }],
      ['partial.status PARTIAL', { partial: { status: 'PARTIAL' } }],
      ['changedAllRead false', { changedAllRead: false }],
      ['changedSetUnknown', { changedAllRead: null, changedSetUnknown: true }],
      ['zero modules array', { modules: [] }],
      ['totalModules 0', { totalModules: 0 }],
    ]) {
      assert.deepEqual(severityCountsFromReport({ ...cleanBase, ...patch }), NONE, label);
    }
    for (const badSev of ['', 'error', 'blocking', 'fatal', 'held', undefined]) {
      assert.deepEqual(severityCountsFromReport({ findings: [{ severity: badSev }] }), NONE, `severity=${String(badSev)}`);
    }
    assert.deepEqual(severityCountsFromReport({ critical: -1, high: 2 }), NONE);
    // Zero-module encodeModuleSummary and malformed/empty-module burndown rows MUST fail closed to NOT CHECKED
    assert.equal(Array.isArray(encodeModuleSummary([], { critical: 0, high: 0 })), true);
    for (const ms of [
      { modules: [{ name: 'sec', status: 'passed', issues: 0 }, { name: 'deps', status: 'skipped', issues: 0, skipped: BUDGET_SKIP_REASON }], _severity: { critical: 0, high: 0 } },
      { modules: [], _severity: { critical: 0, high: 0 } },
      { modules: 'corrupt', _severity: { critical: 0, high: 0 } },
    ]) {
      const b = burndownFromHistoryRows([{ scanned_at: '2026-12-08T10:00:00Z', module_summary: ms }]);
      assert.equal(b.status, 'NOT CHECKED');
      assert.equal(b.cleared, false);
    }
  });

  it('encodeModuleSummary persists _severity when checked and omits it when absent (never fabricates 0)', () => {
    const mods = [{ name: 'sec', status: 'failed', issues: 3 }, { name: 'lint', status: 'passed', issues: 0 }];
    const withSev = encodeModuleSummary(mods, { critical: 1, high: 2 });
    assert.deepEqual(withSev._severity, { critical: 1, high: 2 });
    assert.deepEqual(storedModulesOf(withSev), mods);
    assert.deepEqual(extractSeverityFromModuleSummary(withSev), { critical: 1, high: 2 });

    const withoutSev = encodeModuleSummary(mods, { critical: null, high: null });
    assert.equal(Array.isArray(withoutSev), true);
    assert.equal('_severity' in withoutSev, false);
    assert.deepEqual(extractSeverityFromModuleSummary(withoutSev), { critical: null, high: null });
    assert.deepEqual(extractSeverityFromModuleSummary({ lint: { status: 'passed', issues: 0 }, _severity: { critical: 0, high: 1 } }), { critical: 0, high: 1 });
  });

  it('existing module_summary readers ignore _severity with zero regressions', () => {
    const mods = [{ name: 'sec', status: 'failed', issues: 3 }, { name: 'lint', status: 'passed', issues: 0 }];
    const wrapped = encodeModuleSummary(mods, { critical: 1, high: 2 });
    assert.deepEqual(historyStore.countModuleStatuses(wrapped), { passed: 1, failed: 1, skipped: 0, unknown: 0 });
    assert.equal(historyStore.completenessOfStoredModules(wrapped).state, 'complete');

    const now = new Date().toISOString();
    const trend = buildTrendFromHistory([{ scanned_at: now, total_issues: 3, total_modules: 2, module_summary: wrapped }]);
    assert.equal(trend.topModule, 'sec');
    assert.notEqual(trend.lastGrade, null);
    assert.equal(trend.completeness.state, 'complete');

    const cutWrapped = encodeModuleSummary([...mods, { name: 'deps', status: 'skipped', issues: 0, skipped: BUDGET_SKIP_REASON }], { critical: 1, high: 2 });
    const cutTrend = buildTrendFromHistory([{ scanned_at: now, total_issues: 3, total_modules: 3, module_summary: cutWrapped }]);
    assert.equal(cutTrend.lastGrade, null);
    assert.equal(cutTrend.cutScansInWindow, 1);

    const site = siteModelFromRow('example.com', { total_issues: 3, total_modules: 2, module_summary: wrapped, scanned_at: now });
    assert.equal(site.modulesChecked, 2);
    assert.equal(site.modulesTotal, 2);
    assert.ok(site.grade !== null);

    const eu = euReadinessFromStoredModules(storedModulesOf(wrapped));
    const euPlain = euReadinessFromStoredModules(mods);
    assert.ok(eu && eu.scorecards && eu.scorecards['eu-ai-act'] && eu.scorecards['eu-cra']);
    assert.deepEqual(eu.scorecards, euPlain.scorecards);
  });

  it('saveScanResult, recordCompletedScan & getPresaleBurndownForRepo wire _severity and fail closed on bad tenant', async () => {
    const storedRows = [];
    const sql = (strings, ...values) => ({ text: strings.reduce((a, p, i) => a + p + (i < values.length ? `$${i + 1}` : ''), ''), values });
    sql.transaction = async (fn) => {
      const qs = fn(sql);
      return qs.map((q) => {
        if (q.text.includes('INSERT INTO scan_history')) {
          storedRows.push({
            id: storedRows.length + 1,
            scanned_at: new Date(Date.UTC(2026, 11, 1 + storedRows.length)).toISOString(),
            module_summary: JSON.parse(q.values[5]),
            tenant_id: q.values[8],
          });
          return [{ id: storedRows.length }];
        }
        if (q.text.includes('FROM scan_history')) {
          const tenant = q.values[1];
          return storedRows.filter((r) => r.tenant_id === tenant).reverse();
        }
        return [];
      });
    };

    const repoUrl = 'https://github.com/founder/target';
    await historyStore.saveScanResult({ sql, repoUrl, tier: 'full', totalIssues: 7, totalModules: 2, modules: [{ name: 'sec', status: 'failed', issues: 7 }], critical: 2, high: 5, tenantId: 'founder@acme.test' });
    await historyStore.recordCompletedScan({ sql, repoUrl, tier: 'full', scanResult: { totalIssues: 0, totalModules: 2, duration: 400, modules: [{ name: 'sec', status: 'passed', issues: 0 }], findings: [] }, tenantId: 'founder@acme.test' });

    const burn = await historyStore.getPresaleBurndownForRepo(sql, repoUrl, 'FOUNDER@ACME.TEST', null);
    assert.equal(burn.status, 'CHECKED');
    assert.equal(burn.trend, 'down');
    assert.equal(burn.cleared, true);
    assert.deepEqual(burn.rescans.map((r) => r.total), [7, 0]);

    // Subsequent partial/truncated/CLI-error scan MUST omit _severity and flip cleared -> false!
    await historyStore.saveScanResult({ sql, repoUrl, tier: 'full', totalIssues: 5, totalModules: 2, modules: [{ name: 'sec', status: 'failed', issues: 5 }], report: { findings: [] }, tenantId: 'founder@acme.test' });
    await historyStore.recordCompletedScan({ sql, repoUrl, tier: 'full', scanResult: { totalIssues: 0, totalModules: 2, duration: 200, modules: [{ name: 'sec', status: 'passed', issues: 0 }, { name: 'deps', status: 'skipped', issues: 0, skipped: BUDGET_SKIP_REASON }], findings: [] }, tenantId: 'founder@acme.test' });
    assert.equal(Array.isArray(storedRows[storedRows.length - 1].module_summary), true);
    assert.equal(Array.isArray(storedRows[storedRows.length - 2].module_summary), true);
    const afterPartial = await historyStore.getPresaleBurndownForRepo(sql, repoUrl, 'founder@acme.test');
    assert.equal(afterPartial.cleared, false);
    assert.equal(afterPartial.rescans[afterPartial.rescans.length - 1].status, 'NOT CHECKED');

    const other = await historyStore.getPresaleBurndownForRepo(sql, repoUrl, 'other@rival.test');
    assert.equal(other.status, 'NOT CHECKED');
    assert.deepEqual(other.rescans, []);

    const missingLoader = await loadPresaleBurndown({});
    assert.equal(missingLoader.status, 'NOT CHECKED');
    assert.equal(burndownFromHistoryRows([{ scanned_at: '2026-12-01T00:00:00Z', module_summary: [{ name: 'sec', status: 'passed', issues: 0 }] }]).status, 'NOT CHECKED');

    const rawCalls = [];
    const rawSql = async () => { rawCalls.push(1); return []; };
    for (const bad of ['', '   ', null, undefined]) {
      await assert.rejects(() => historyStore.getPresaleBurndownForRepo(rawSql, repoUrl, bad), (e) => e instanceof TenantScopeError && e.code === TENANT_SCOPE_REQUIRED);
    }
    assert.equal(rawCalls.length, 0);
  });
});
