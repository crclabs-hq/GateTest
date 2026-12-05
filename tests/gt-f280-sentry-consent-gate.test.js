'use strict';
// Control-pair tests for [GT-F.280] (KI 225): fail-closed Sentry consent gate + Acorn AST config auditor.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { DEFAULT_REQUIRED_VERSION, evaluateTelemetryConsent, buildSentryReplayOptions, auditSentryConfigSource, auditRepoSentryConfigs } = require('../src/core/sentry-consent-gate');
const NOW = Date.parse('2026-12-05T00:00:00Z'), FUTURE = Date.parse('2027-06-01T00:00:00Z'), PAST = Date.parse('2026-01-01T00:00:00Z'), RECENT = Date.parse('2026-12-01T00:00:00Z'), REPO_ROOT = path.resolve(__dirname, '..');

describe('[GT-F.280] fail-closed telemetry consent evaluation', () => {
  it('denies missing, null, malformed, withdrawn, expired, and stale-version consent', () => {
    const V = DEFAULT_REQUIRED_VERSION;
    const deniedCases = [
      [undefined, 'MISSING_OR_MALFORMED_CONSENT'], [null, 'MISSING_OR_MALFORMED_CONSENT'], ['granted', 'MISSING_OR_MALFORMED_CONSENT'], [[], 'MISSING_OR_MALFORMED_CONSENT'],
      [{ sessionReplay: true, consentVersion: '0.9', expiresAt: FUTURE }, 'CONSENT_VERSION_MISMATCH'], [{ sessionReplay: true, consentVersion: V, withdrawn: true }, 'CONSENT_WITHDRAWN'],
      [{ sessionReplay: true, consentVersion: V, withdrawnAt: NOW }, 'CONSENT_WITHDRAWN'], [{ sessionReplay: true, consentVersion: V, status: 'denied' }, 'CONSENT_STATUS_DENIED'],
      [{ sessionReplay: true, consentVersion: V, expiresAt: PAST }, 'CONSENT_EXPIRED'], [{ sessionReplay: true, consentVersion: V, expiresAt: 'not-a-date' }, 'MALFORMED_EXPIRY'],
      [{ sessionReplay: 'true', consentVersion: V, expiresAt: FUTURE }, 'NO_EXPLICIT_OPT_IN'], [{ sessionReplay: false, consentVersion: V, expiresAt: FUTURE }, 'NO_EXPLICIT_OPT_IN'],
    ];
    for (const [record, expectedReason] of deniedCases) {
      const d = evaluateTelemetryConsent(record, { nowMs: NOW });
      assert.deepEqual([d.status, d.replayEnabled, d.sendDefaultPii, d.reason], ['DENIED', false, false, expectedReason]);
      const o = buildSentryReplayOptions(record, { nowMs: NOW, replaysSessionSampleRate: 0.5, replaysOnErrorSampleRate: 1 });
      assert.deepEqual([o.replaysSessionSampleRate, o.replaysOnErrorSampleRate, o.sendDefaultPii, o.maskAllText, o.blockAllMedia], [0, 0, false, true, true]);
    }
  });

  it('enforces maxAgeMs and requireExpiry fail-closed, including missing grantedAt and malformed maxAgeMs', () => {
    const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
    const base = { sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION };
    assert.deepEqual([evaluateTelemetryConsent({ ...base, grantedAt: PAST }, { nowMs: NOW, maxAgeMs }).status, evaluateTelemetryConsent({ ...base, grantedAt: PAST }, { nowMs: NOW, maxAgeMs }).reason], ['DENIED', 'CONSENT_EXPIRED']);
    const missingTs = evaluateTelemetryConsent(base, { nowMs: NOW, maxAgeMs });
    assert.deepEqual([missingTs.status, missingTs.reason], ['DENIED', 'MISSING_TIMESTAMP']);
    const badTs = evaluateTelemetryConsent({ ...base, grantedAt: 'not-a-timestamp' }, { nowMs: NOW, maxAgeMs });
    assert.deepEqual([badTs.status, badTs.reason], ['DENIED', 'MALFORMED_TIMESTAMP']);
    for (const bad of [0, -1000, Number.NaN, Number.POSITIVE_INFINITY, '30d']) {
      const r = evaluateTelemetryConsent({ ...base, grantedAt: RECENT }, { nowMs: NOW, maxAgeMs: bad });
      assert.deepEqual([r.status, r.reason], ['DENIED', 'MALFORMED_POLICY']);
    }
    const fresh = evaluateTelemetryConsent({ ...base, grantedAt: RECENT }, { nowMs: NOW, maxAgeMs });
    assert.deepEqual([fresh.status, fresh.replayEnabled], ['GRANTED', true]);
    const missingExp = evaluateTelemetryConsent(base, { nowMs: NOW, requireExpiry: true });
    assert.deepEqual([missingExp.status, missingExp.reason], ['DENIED', 'MISSING_EXPIRY']);
  });

  it('enables masked replay on explicit valid opt-in while keeping sendDefaultPii false unless policy-allowed', () => {
    const valid = { sessionReplay: true, sendDefaultPii: true, consentVersion: '2.0', expiresAt: FUTURE };
    const def = buildSentryReplayOptions(valid, { requiredVersion: '2.0', nowMs: NOW, replaysSessionSampleRate: 0.25, replaysOnErrorSampleRate: 0.8, maskAllText: false, blockAllMedia: false });
    assert.deepEqual([def.consentStatus, def.replayEnabled, def.replaysSessionSampleRate, def.replaysOnErrorSampleRate, def.sendDefaultPii, def.maskAllText, def.blockAllMedia], ['GRANTED', true, 0.25, 0.8, false, true, true]);
    const pii = buildSentryReplayOptions(valid, { requiredVersion: '2.0', nowMs: NOW, allowPiiOptIn: true });
    assert.deepEqual([pii.consentStatus, pii.sendDefaultPii, pii.maskAllText, pii.blockAllMedia], ['GRANTED', true, true, true]);
  });
});

describe('[GT-F.280] static AST Sentry config auditor control pairs', () => {
  it('NEGATIVE CONTROL: passes default-off, commented, negated-false, and positive-consent-gated configs', () => {
    const cleanFixtures = [
      'Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: 0, replaysOnErrorSampleRate: 0 });',
      'Sentry.init({ sendDefaultPii: !true, replaysSessionSampleRate: 0, replaysOnErrorSampleRate: 0 });',
      '// sendDefaultPii: true\n/* replaysSessionSampleRate: 0.5 replayIntegration() */\nSentry.init({ sendDefaultPii: false });',
      'if (hasConsent("replay")) { Sentry.init({ replaysSessionSampleRate: 0.1, integrations: [Sentry.replayIntegration()] }); }',
      'if (isConsentGranted("replay")) { Sentry.init({ replaysSessionSampleRate: 0.1, integrations: [Sentry.replayIntegration()] }); }',
      'const c = evaluateTelemetryConsent(rec); Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: c.replayEnabled ? 0.1 : 0 });',
      'const c = evaluateTelemetryConsent(rec); if (c.status === "GRANTED") { Sentry.init({ replaysSessionSampleRate: 0.1 }); }',
      'const c = evaluateTelemetryConsent(rec); if (c.allowed === true) { Sentry.init({ replaysSessionSampleRate: 0.1 }); }',
      'const opts = buildSentryReplayOptions(rec, { replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 }); Sentry.init({ sendDefaultPii: opts.sendDefaultPii, replaysSessionSampleRate: opts.replaysSessionSampleRate, replaysOnErrorSampleRate: opts.replaysOnErrorSampleRate });',
      'Sentry.init({ sendDefaultPii: false, integrations: hasConsent("replay") ? [Sentry.replayIntegration()] : [] });',
      'function setup() { if (!hasConsent("replay")) return; Sentry.init({ replaysSessionSampleRate: 0.1, integrations: [Sentry.replayIntegration()] }); }',
      'const rate = 0; const pii = false; Sentry.init({ sendDefaultPii: pii, replaysSessionSampleRate: rate });',
      'function setupStrict() { const c = evaluateTelemetryConsent(rec); if (c.replayEnabled !== true) return; Sentry.init({ replaysSessionSampleRate: 0.1 }); }',
    ];
    for (const src of cleanFixtures) {
      const res = auditSentryConfigSource('website/instrumentation-client.ts', src);
      assert.deepEqual([res.status, res.verdict, res.checked, res.unparsed, res.findings], ['PASSED', 'PASSED', true, false, []], `expected PASSED for: ${src}`);
    }
  });

  it('POSITIVE CONTROL: blocks direct, negated, disjunctive, else-branch, truthy-object, and indirect constant bypasses', () => {
    const PII = 'security:sentry-unconditional-send-default-pii', RATE = 'security:sentry-unconditional-replay-sample-rate', INT = 'security:sentry-unconditional-replay-integration';
    const blockedFixtures = [
      ['Sentry.init({ sendDefaultPii: true });', PII], ['Sentry.init({ "sendDefaultPii": true });', PII], ['Sentry.init({ sendDefaultPii: !0 });', PII],
      ['const pii = true; Sentry.init({ sendDefaultPii: pii });', PII], ['const pii = !0; Sentry.init({ sendDefaultPii: pii });', PII],
      ['const rate = 0.5; Sentry.init({ replaysSessionSampleRate: rate });', RATE], ['Sentry.init({ replaysSessionSampleRate: 0.1 });', RATE],
      ['Sentry.init({ replaysOnErrorSampleRate: 1.0 });', RATE], ['Sentry.init({ replaysSessionSampleRate: isProd ? 0.1 : 0 });', RATE],
      ['Sentry.init({ replaysSessionSampleRate: hasConsent("replay") ? 0.1 : 0.05 });', RATE], ['Sentry.init({ integrations: [Sentry.replayIntegration()] });', INT],
      ['import { init, replayIntegration } from "@sentry/nextjs"; init({ sendDefaultPii: true, integrations: [replayIntegration()] });', PII],
      ['const ok = hasConsent("replay"); Sentry.init({ sendDefaultPii: true });', PII], ['const ok = hasConsent("replay"); Sentry.init({ integrations: [Sentry.replayIntegration()] });', INT],
      ['if (!hasConsent("replay")) { Sentry.init({ replaysSessionSampleRate: 0.5 }); }', RATE], ['if (!hasConsent("replay")) { Sentry.init({ integrations: [Sentry.replayIntegration()] }); }', INT],
      ['Sentry.init({ replaysSessionSampleRate: !hasConsent("replay") ? 0.5 : 0 });', RATE], ['const denied = !hasConsent("replay"); if (denied) { Sentry.init({ sendDefaultPii: true }); }', PII],
      ['const denied = !hasConsent("replay"); Sentry.init({ replaysSessionSampleRate: denied ? 0.5 : 0 });', RATE], ['const denied = !hasConsent("pii"); Sentry.init({ sendDefaultPii: denied });', PII],
      ['if (hasConsent("replay") || true) { Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE], ['if (hasConsent("replay") || isProd) { Sentry.init({ integrations: [Sentry.replayIntegration()] }); }', INT],
      ['Sentry.init({ replaysSessionSampleRate: (hasConsent("replay") || true) ? 0.1 : 0 });', RATE], ['Sentry.init({ integrations: hasConsent("replay") ? [] : [Sentry.replayIntegration()] });', INT],
      ['Sentry.init({ replaysSessionSampleRate: hasConsent("replay") ? 0 : 0.1 });', RATE], ['const c = evaluateTelemetryConsent(rec); if (c) { Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE],
      ['const opts = buildSentryReplayOptions(rec); if (opts) { Sentry.init({ sendDefaultPii: true }); }', PII], ['if (evaluateTelemetryConsent(rec)) { Sentry.init({ integrations: [Sentry.replayIntegration()] }); }', INT],
      ['const c = evaluateTelemetryConsent(rec); if (c.status === "DENIED") { Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE], ['const c = evaluateTelemetryConsent(rec); if (c.status) { Sentry.init({ sendDefaultPii: true }); }', PII],
      ['const c = evaluateTelemetryConsent(rec); if (c.replayEnabled !== false) { Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE], ['function f() { const c = evaluateTelemetryConsent(rec); if (c.replayEnabled === false) return; Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE], ['Sentry.init({ replaysSessionSampleRate: consent.replayEnabled === false ? 0 : 0.5 });', RATE],
      ['const c = evaluateTelemetryConsent(rec); if (c.replayEnabled != false) { Sentry.init({ integrations: [Sentry.replayIntegration()] }); }', INT], ['const c = evaluateTelemetryConsent(rec); if (c.replayEnabled == true) { Sentry.init({ sendDefaultPii: true }); }', PII], ['const c = evaluateTelemetryConsent(rec); if (c.status == "GRANTED") { Sentry.init({ replaysSessionSampleRate: 0.1 }); }', RATE],
    ];
    for (const [src, expectedRule] of blockedFixtures) {
      const res = auditSentryConfigSource('website/instrumentation-client.ts', src);
      assert.deepEqual([res.status, res.verdict, res.checked, res.unparsed], ['BLOCKED', 'BLOCKED', true, false], `expected BLOCKED for: ${src}`);
      assert.ok(res.findings.some((f) => f.rule === expectedRule), `expected ${expectedRule} for: ${src}`);
    }
  });

  it('THREE-STATE HONESTY: reports NOT CHECKED on unterminated comments/strings, syntax errors, and non-string input', () => {
    const brokenCases = [
      ['broken.ts', 'Sentry.init({ sendDefaultPii: false'], ['syntax.ts', 'Sentry.init({ sendDefaultPii = true });'],
      ['comment.ts', '/* unterminated comment\nSentry.init({ sendDefaultPii: true });'], ['string.ts', 'const s = "unterminated string;\nSentry.init({ sendDefaultPii: true });'],
      ['null.ts', null], ['undef.ts', undefined],
    ];
    for (const [file, src] of brokenCases) {
      const res = auditSentryConfigSource(file, src);
      assert.deepEqual([res.status, res.verdict, res.checked, res.unparsed, res.findings], ['NOT CHECKED', 'NOT CHECKED', false, true, []], `expected NOT CHECKED for ${file}`);
    }
  });
});

describe('[GT-F.280] real-repo read-only Sentry config audit and filesystem safety', () => {
  it('audits real website Sentry configs in this repository as PASSED with zero unparsed files', () => {
    const report = auditRepoSentryConfigs(REPO_ROOT);
    assert.deepEqual([report.status, report.verdict, report.unparsedFiles, report.blockingTotal], ['PASSED', 'PASSED', 0, 0]);
    assert.ok(report.checkedFiles >= 4); const audited = report.files.map((f) => f.file);
    for (const name of ['instrumentation-client.ts', 'sentry.server.config.ts', 'sentry.edge.config.ts', 'instrumentation.ts']) assert.ok(audited.includes(path.join('website', name)));
  });

  it('discovers configs at repo root, src/, and website/ and handles missing/unreadable files without throwing', () => {
    const missing = auditRepoSentryConfigs(path.join(os.tmpdir(), `gt-f280-missing-${Date.now()}`));
    assert.deepEqual([missing.status, missing.checked], ['NOT CHECKED', false]);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f280-'));
    const unreadable = path.join(tmp, 'sentry.edge.config.ts');
    try {
      assert.deepEqual([auditRepoSentryConfigs(tmp).status, auditRepoSentryConfigs(tmp).reason], ['NOT CHECKED', 'NO_SENTRY_CONFIG_FILES']);
      fs.writeFileSync(path.join(tmp, 'sentry.client.config.ts'), 'Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: 0 });\n');
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'instrumentation-client.ts'), 'Sentry.init({ sendDefaultPii: true, replaysSessionSampleRate: 0.2 });\n');
      const planted = auditRepoSentryConfigs(tmp);
      assert.deepEqual([planted.status, planted.blockingTotal], ['BLOCKED', 2]);
      assert.ok(planted.files.some((f) => f.file === 'sentry.client.config.ts' && f.status === 'PASSED'));
      assert.ok(planted.files.some((f) => f.file === path.join('src', 'instrumentation-client.ts') && f.status === 'BLOCKED'));
      fs.writeFileSync(path.join(tmp, 'src', 'instrumentation-client.ts'), 'Sentry.init({ sendDefaultPii: false });\n');
      fs.symlinkSync(path.join(tmp, 'sentry.client.config.ts'), path.join(tmp, 'sentry.server.config.ts'));
      fs.writeFileSync(unreadable, 'Sentry.init({ sendDefaultPii: false });\n'); fs.chmodSync(unreadable, 0o000);
      const ioSafe = auditRepoSentryConfigs(tmp);
      assert.deepEqual([ioSafe.status, ioSafe.unparsedFiles >= 1], ['NOT CHECKED', true]);
    } finally {
      try { fs.chmodSync(unreadable, 0o600); } catch (err) { assert.ok(err); }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('marks symlinked website/ directory as NOT CHECKED rather than PASSED', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f280-sym-')), ext = path.join(tmp, 'ext');
    try {
      fs.mkdirSync(ext); fs.writeFileSync(path.join(tmp, 'sentry.client.config.ts'), 'Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: 0 });\n');
      fs.symlinkSync(ext, path.join(tmp, 'website'), 'dir'); const r = auditRepoSentryConfigs(tmp);
      assert.deepEqual([r.status, r.unparsedFiles >= 1, r.files.some((f) => f.file === 'website' && f.status === 'NOT CHECKED' && f.reason === 'UNSAFE_OR_UNREADABLE_DIRECTORY')], ['NOT CHECKED', true, true]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
