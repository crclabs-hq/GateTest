'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  estimateRemediationEffort,
  buildExecutiveDossier,
  renderDossierMarkdown,
  renderDossierHtml,
} = require('../src/core/data-room-dossier');

const SAMPLE_COMMIT = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const SAMPLE_BOM_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('data-room-dossier — positive control (blocked multi-defect target)', () => {
  it('flags BLOCKED with >= 4 deal blockers, remediation range, hop paths, and offline verification command', () => {
    const findings = [
      {
        ruleId: 'taint:sql-query',
        file: 'src/api/orders.js',
        line: 42,
        severity: 'error',
        standing: 'blocking',
        message: 'Unsanitized query parameter concatenated into SQL statement',
        suggestion: 'Replace string interpolation with parameterized SQL placeholders.',
        decision: { effect: 'block', basis: 'calibration-verified-prover' },
      },
      {
        ruleId: 'ast-auth-bypass:missing-session-check',
        file: 'src/api/admin.js',
        line: 19,
        severity: 'critical',
        standing: 'blocking',
        message: 'Admin mutation endpoint lacks authentication guard',
        suggestion: 'Enforce requireAdminSession middleware before handler execution.',
        decision: { effect: 'block', basis: 'calibration-verified-prover' },
      },
    ];
    const licenseRisks = [
      {
        package: 'raster-engine',
        version: '4.2.0',
        license: 'AGPL-3.0-only',
        classification: 'strong-copyleft',
        hopPath: ['acme-app', 'report-pdf', 'glyph-bridge', 'raster-engine'],
      },
    ];
    const reachableAdvisories = [
      {
        id: 'CVE-2026-10421',
        package: 'xml-stream-kit',
        version: '1.8.2',
        severity: 'critical',
        reachable: true,
        callPath: 'src/import/xml.js:27 -> xml-stream-kit.parseEntity',
        fixedIn: '1.9.0',
      },
    ];

    const effort = estimateRemediationEffort(findings, licenseRisks, reachableAdvisories);
    assert.ok(effort.dealBlockersCount >= 4, `expected >= 4 deal blockers, got ${effort.dealBlockersCount}`);
    assert.ok(effort.totalHoursMin > 0 && effort.totalHoursMax > effort.totalHoursMin);
    assert.equal(effort.readinessGrade, 'F');
    assert.equal(effort.breakdownByCategory.criticalAstSecurity.count, 2);
    assert.equal(effort.breakdownByCategory.copyleftLicense.count, 1);
    assert.equal(effort.breakdownByCategory.reachableCve.count, 1);

    const dossier = buildExecutiveDossier({
      repo: 'acme/payments-core',
      commitSha: SAMPLE_COMMIT,
      findings,
      licenseRisks,
      reachableAdvisories,
      aibom: {
        totalComponents: 5,
        aiPackages: 2,
        modelReferences: 1,
        mcpServers: 1,
        agentInstructions: 1,
        sha256: SAMPLE_BOM_SHA,
      },
      provenance: { keyId: 'ed25519-key-0123456789abcdef' },
    });

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.readinessGrade, 'F');
    assert.ok(dossier.dealBlockersCount >= 4);
    assert.equal(dossier.scorecard.transitiveLicenseContamination.strongCopyleftCount, 1);
    assert.deepEqual(
      dossier.scorecard.transitiveLicenseContamination.items[0].hopPath,
      ['acme-app', 'report-pdf', 'glyph-bridge', 'raster-engine'],
    );
    assert.equal(dossier.scorecard.reachableCves.count, 1);
    assert.equal(dossier.actionPlan.length, 4);
    assert.equal(dossier.actionPlan[0].priority, 'P0');
    assert.ok(dossier.provenance.verifyCommand.includes('gatetest-sovereign verify-attestation'));
    assert.ok(dossier.provenance.verifyCommand.includes(`--commit ${SAMPLE_COMMIT}`));
    assert.ok(dossier.provenance.verifyCommand.includes('--verdict BLOCKED'));

    // Determinism check: identical inputs produce identical JSON output
    const second = buildExecutiveDossier({
      repo: 'acme/payments-core',
      commitSha: SAMPLE_COMMIT,
      findings,
      licenseRisks,
      reachableAdvisories,
      aibom: {
        totalComponents: 5,
        aiPackages: 2,
        modelReferences: 1,
        mcpServers: 1,
        agentInstructions: 1,
        sha256: SAMPLE_BOM_SHA,
      },
      provenance: { keyId: 'ed25519-key-0123456789abcdef' },
    });
    assert.deepEqual(dossier, second);

    const md = renderDossierMarkdown(dossier);
    assert.match(md, /# Executive Technical Due-Diligence Dossier — BLOCKED/);
    assert.match(md, /## Executive Readiness Scorecard/);
    assert.match(md, /## Remediation Effort Breakdown/);
    assert.match(md, /## Transitive License Contamination Paths/);
    assert.match(md, /acme-app -> report-pdf -> glyph-bridge -> raster-engine/);
    assert.match(md, /## Coverage Honesty/);
    assert.match(md, /## Prioritized Action Plan/);
    assert.match(md, /## Cryptographic Provenance & Offline Verification/);
    assert.ok(md.includes(dossier.provenance.verifyCommand));
    assert.ok(md.includes(`cyclonedx-1.6:sha256:${SAMPLE_BOM_SHA}`));

    const html = renderDossierHtml(dossier);
    assert.ok(html.includes('content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'"'));
    assert.ok(html.includes('Executive Readiness Scorecard'));
    assert.ok(html.includes('Remediation Effort Breakdown'));
    assert.ok(html.includes('Transitive License Contamination Paths'));
    assert.ok(html.includes('acme-app -&gt; report-pdf -&gt; glyph-bridge -&gt; raster-engine'));
    assert.ok(html.includes('Prioritized Action Plan'));
    assert.ok(html.includes('Cryptographic Provenance'));
    assert.ok(html.includes(dossier.provenance.verifyCommand));
    assert.doesNotMatch(html, /https?:\/\//i, 'HTML dossier must remain strictly zero-egress');
  });
});

describe('data-room-dossier — negative control 1 (clean repo, all domains checked)', () => {
  it('returns PASSED, Grade A, 0 deal blockers, and 0 remediation hours', () => {
    const dossier = buildExecutiveDossier({
      repo: 'acme/clean-ledger',
      commitSha: SAMPLE_COMMIT,
      findings: [],
      licenseRisks: [],
      reachableAdvisories: [],
      aibom: {
        totalComponents: 2,
        aiPackages: 0,
        modelReferences: 0,
        mcpServers: 0,
        agentInstructions: 2,
        sha256: SAMPLE_BOM_SHA,
      },
      provenance: { keyId: 'ed25519-clean-key' },
    });

    assert.equal(dossier.verdict, 'PASSED');
    assert.equal(dossier.readinessGrade, 'A');
    assert.equal(dossier.dealBlockersCount, 0);
    assert.equal(dossier.remediation.totalHoursMin, 0);
    assert.equal(dossier.remediation.totalHoursMax, 0);
    assert.equal(dossier.scorecard.coverageHonesty.complete, true);
    assert.equal(dossier.actionPlan.length, 0);

    const md = renderDossierMarkdown(dossier);
    assert.match(md, /Overall Verdict:\*\* `PASSED`/);
    assert.match(md, /Readiness Grade:\*\* `A`/);
    assert.match(md, /0-0 hrs/);

    const html = renderDossierHtml(dossier);
    assert.ok(html.includes('Grade: A'));
    assert.ok(html.includes('>PASSED<'));
    assert.doesNotMatch(html, /https?:\/\//i);
  });
});

describe('data-room-dossier — negative control 2 (four-state honesty when domain is NOT CHECKED)', () => {
  it('never fakes PASSED or Grade A when license compliance was NOT CHECKED', () => {
    const dossier = buildExecutiveDossier({
      repo: 'acme/partial-diligence',
      commitSha: SAMPLE_COMMIT,
      findings: [],
      licenseRisks: { status: 'NOT CHECKED', reason: 'lockfile absent in archive snapshot' },
      reachableAdvisories: [],
      aibom: { totalComponents: 0, aiPackages: 0, modelReferences: 0, mcpServers: 0, agentInstructions: 0 },
    });

    assert.equal(dossier.verdict, 'NOT CHECKED');
    assert.equal(dossier.readinessGrade, 'NOT CHECKED');
    assert.notEqual(dossier.verdict, 'PASSED');
    assert.notEqual(dossier.readinessGrade, 'A');
    assert.equal(dossier.scorecard.coverageHonesty.complete, false);
    assert.equal(dossier.scorecard.transitiveLicenseContamination.status, 'NOT CHECKED');
    assert.ok(
      dossier.scorecard.coverageHonesty.notChecked.some(
        (entry) => entry.domain === 'licenseCompliance' && entry.reason.includes('lockfile absent'),
      ),
    );
    assert.ok(dossier.provenance.verifyCommand.includes('--verdict NOT_CHECKED'));

    const md = renderDossierMarkdown(dossier);
    assert.match(md, /Overall Verdict:\*\* `NOT CHECKED`/);
    assert.doesNotMatch(md, /Overall Verdict:\*\* `PASSED`/);
    assert.doesNotMatch(md, /Readiness Grade:\*\* `A`/);
    assert.ok(md.includes('licenseCompliance') && md.includes('lockfile absent'));

    const html = renderDossierHtml(dossier);
    assert.ok(html.includes('NOT CHECKED'));
    assert.ok(html.includes('Grade: NOT CHECKED'));
    assert.doesNotMatch(html, /class="badge v-passed"/);
    assert.doesNotMatch(html, /kpi-val">PASSED</);
    assert.doesNotMatch(html, /Grade:\s*A</);
  });

  it('distinguishes secrets, RLS hardening, advisory-only findings, and unreachable CVEs cleanly', () => {
    const effort = estimateRemediationEffort(
      [
        { ruleId: 'ast-secrets:hardcoded-key', file: 'src/config.js', line: 5, severity: 'high', message: 'Hardcoded secret' },
        { ruleId: 'tenant:missing-rls-filter', file: 'src/db.js', line: 12, severity: 'high', message: 'Missing tenant filter' },
        { ruleId: 'style:minor-advisory', file: 'src/util.js', line: 3, severity: 'low', message: 'Minor advisory' },
      ],
      [{ package: 'tiny-mit', version: '1.0.0', license: 'MIT', hopPath: ['app', 'tiny-mit'] }],
      [{ id: 'CVE-2026-99999', package: 'unused-dep', version: '0.1.0', severity: 'critical', reachable: false, vexStatus: 'not_affected' }],
    );
    assert.equal(effort.breakdownByCategory.secretsHygiene.dealBlockers, 1);
    assert.equal(effort.breakdownByCategory.rlsHardening.dealBlockers, 1);
    assert.equal(effort.breakdownByCategory.advisoryFindings.count, 1);
    assert.equal(effort.breakdownByCategory.copyleftLicense.count, 0);
    assert.equal(effort.breakdownByCategory.reachableCve.count, 0);
    assert.equal(effort.dealBlockersCount, 2);
    assert.equal(effort.readinessGrade, 'D');
  });
});

describe('data-room-dossier — security control (strict CSP & 100% XSS escaping)', () => {
  it('escapes untrusted XSS payloads in repo, file, rule, license, and advisory fields with zero external URLs', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const dossier = buildExecutiveDossier({
      repo: `evil/${xss}`,
      commitSha: SAMPLE_COMMIT,
      findings: [{
        ruleId: `taint:${xss}`,
        file: `src/${xss}/handler.js`,
        line: 8,
        severity: 'error',
        standing: 'blocking',
        message: `Untrusted payload ${xss}`,
        suggestion: `Escape ${xss}`,
      }],
      licenseRisks: [{
        package: `pkg-${xss}`,
        version: '1.0.0',
        license: `AGPL-3.0-${xss}`,
        hopPath: ['app', `mid-${xss}`, `leaf-${xss}`],
      }],
      reachableAdvisories: [{
        id: `CVE-${xss}`,
        package: `adv-${xss}`,
        version: '2.0.0',
        severity: 'high',
        reachable: true,
        callPath: `src/${xss}.js:3`,
      }],
      notChecked: [{ domain: `custom-${xss}`, reason: `skipped ${xss}` }],
    });

    const html = renderDossierHtml(dossier);
    assert.ok(
      html.includes('content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'"'),
      'strict CSP meta tag must be present',
    );
    assert.equal(html.includes('<script>'), false, 'raw <script> must never appear in HTML');
    assert.equal(html.includes('<img '), false, 'raw <img> must never appear in HTML');
    assert.equal(html.includes('onerror=alert(2)>'), false, 'raw event handler tag must never appear unescaped');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;'));
    assert.doesNotMatch(html, /<(?:script|img|iframe|object|link)\b/i);
    assert.doesNotMatch(html, /https?:\/\//i, 'self-contained HTML must contain zero external URLs');
  });
});
