'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  renderReport, renderPlainEnglishMarkdown, renderAuditorMarkdown,
  renderHtmlReport, renderSarifReport, validateSarif210, escapeHtml,
} = require('../src/core/report-renderer');
const { runSovereignGate } = require('../src/core/sovereign-gate');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { validatePackDirectory } = require('../packs/_sdk/pack-contract');

const DEMO_DIR = path.resolve(__dirname, '..', 'demos', 'sovereign-100k');
const DEMO_INVARIANTS = path.join(DEMO_DIR, 'invariants.js');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-report-renderer-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('report-renderer — clean PASSED control', () => {
  it('renders SAFE plain-English view, 0 blocking findings, and valid SARIF 2.1.0', () => {
    const cleanReport = {
      verdict: 'PASSED',
      summary: { filesScanned: 4, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
      findings: [],
      notChecked: [],
      aibomSummary: { aiPackages: 1, modelReferences: 0, mcpServers: 0, agentInstructions: 1, totalComponents: 2 },
      attestation: null,
      artifacts: {},
    };
    const plainMd = renderPlainEnglishMarkdown(cleanReport);
    assert.match(plainMd, /\bSAFE\b/);
    assert.match(plainMd, /Blocking Issues:\*\* 0/);
    assert.match(plainMd, /0 paths skipped or unreadable/);

    const sarif = renderSarifReport(cleanReport);
    const check = validateSarif210(sarif);
    assert.equal(check.ok, true, check.errors.join('; '));
    assert.equal(sarif.version, '2.1.0');
    assert.deepEqual(sarif.runs[0].results, []);

    const jsonOut = JSON.parse(renderReport(cleanReport, { format: 'json', audience: 'plain-english' }));
    assert.equal(jsonOut.badge, 'SAFE');
    assert.equal(jsonOut.summary.blockingCount, 0);
  });
});

describe('report-renderer — real BLOCKED multi-language report on demos/sovereign-100k', () => {
  it('renders ONE canonical runSovereignGate() report cleanly in md, html, json, and sarif', () => {
    const kp = generateAttestationKeypair();
    const sha = '1234567890abcdef1234567890abcdef12345678';
    const report = runSovereignGate({
      dir: DEMO_DIR, invariantsPath: DEMO_INVARIANTS, keyPem: kp.privateKeyPem,
      repo: 'acme/sovereign-100k', commitSha: sha, branch: 'main',
    });
    assert.equal(report.verdict, 'BLOCKED');
    // Only ledger-proven rules (taint:sql-query) and verified customer invariants block;
    // unproven built-in provers (wp-php:wpdb-sqli) remain advisory.
    assert.ok(report.blockingFindings.length >= 2);
    assert.ok(report.blockingFindings.some((f) => f.ruleId === 'taint:sql-query' && f.decision.basis === 'ledger-proven'));
    assert.ok(report.blockingFindings.some((f) => f.decision.basis === 'custom-invariant-verified'));
    assert.ok(report.blockingFindings.every((f) => f.decision.basis === 'ledger-proven' || f.decision.basis === 'custom-invariant-verified'));

    const plainMd = renderReport(report, { format: 'md', audience: 'plain-english' });
    assert.match(plainMd, /# Verification Summary — BLOCKED/);
    assert.doesNotMatch(plainMd, /\bSAFE\b/);
    assert.match(plainMd, /Business Impact:/);
    assert.match(plainMd, /How to Fix:/);

    const auditorMd = renderAuditorMarkdown(report);
    assert.match(auditorMd, /api\/users\.js:\d+/);
    assert.match(auditorMd, /wordpress\/acme-plugin\.php:\d+/);
    assert.match(auditorMd, /taint:sql-query/);
    assert.match(auditorMd, /wp-php:wpdb-sqli/);
    assert.match(auditorMd, /tenant:require-tenant-id-filter/);
    assert.match(auditorMd, /unproven-downgraded/);
    assert.match(auditorMd, /custom-invariant-verified/);
    assert.match(auditorMd, /CycloneDX 1\.6 BOM Components:/);
    assert.match(auditorMd, /CycloneDX 1\.6 BOM SHA-256:\*\* `[a-f0-9]{64}`/);
    assert.ok(auditorMd.includes(kp.keyId), 'expected Ed25519 keyId in auditor markdown');
    assert.match(auditorMd, new RegExp(`gatetest-sovereign verify-attestation --file .+ --trust-bundle trust-bundle\\.json --commit ${sha} --verdict BLOCKED`));

    const dualMd = renderReport(report, { format: 'md', audience: 'dual' });
    assert.ok(dualMd.includes('<details>') && dualMd.includes(kp.keyId));

    const html = renderReport(report, { format: 'html', audience: 'dual' });
    assert.ok(html.includes('content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'"'));
    assert.ok(html.includes('<details>') && html.includes('</details>'));
    assert.ok(html.includes(kp.keyId));
    assert.doesNotMatch(html, /https?:\/\//i, 'self-contained HTML must contain zero external http(s) links');

    const parsedJson = JSON.parse(renderReport(report, { format: 'json', audience: 'dual' }));
    assert.equal(parsedJson.verdict, 'BLOCKED');
    assert.equal(parsedJson.badge, 'BLOCKED');
    assert.equal(parsedJson.attestation.keyId, kp.keyId);
    assert.match(parsedJson.aibom.sha256, /^[a-f0-9]{64}$/);

    const sarif = JSON.parse(renderReport(report, { format: 'sarif' }));
    const v = validateSarif210(sarif);
    assert.equal(v.ok, true, v.errors.join('; '));
    assert.ok(sarif.runs[0].results.length >= 3);
  });
});

describe('report-renderer — NOT CHECKED honesty & HTML XSS negative controls', () => {
  it('never prints SAFE when notChecked is non-empty and surfaces every unchecked path', () => {
    const partialReport = {
      verdict: 'PASSED',
      summary: { filesScanned: 2, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: 2 },
      findings: [],
      notChecked: [
        { path: 'src/oversized-bundle.js', reason: 'exceeds 1048576 byte scan cap' },
        { path: 'links/escape.js', reason: 'symlink escapes target directory root' },
      ],
      aibomSummary: null,
      attestation: null,
      artifacts: {},
    };
    const plainMd = renderPlainEnglishMarkdown(partialReport);
    assert.doesNotMatch(plainMd, /\bSAFE\b/, 'incomplete scan must NEVER print SAFE');
    assert.match(plainMd, /NOT CHECKED/);
    assert.ok(plainMd.includes('src/oversized-bundle.js') && plainMd.includes('links/escape.js'));

    const html = renderHtmlReport(partialReport);
    assert.doesNotMatch(html, />\s*SAFE\s*</);
    assert.ok(html.includes('NOT CHECKED') && html.includes('src/oversized-bundle.js') && html.includes('links/escape.js'));
  });

  it('escapes malicious script payloads in file paths and messages with zero external links', () => {
    const xssPayload = '<script>alert(1)</script>';
    const xssReport = {
      verdict: 'BLOCKED',
      summary: { filesScanned: 1, totalFindings: 1, blockingCount: 1, advisoryCount: 0, notCheckedCount: 1 },
      findings: [{
        ruleId: 'taint:sql-query', prover: 'cfg-taint',
        file: `src/${xssPayload}/app.js`, line: 7,
        message: `Untrusted input ${xssPayload} reaches db.query`,
        suggestion: `Sanitize ${xssPayload} before query`,
        standing: 'blocking', severity: 'error',
        decision: { effect: 'block', basis: 'calibration-verified-prover' },
      }],
      notChecked: [{ path: `bad/${xssPayload}.js`, reason: `failed ${xssPayload}` }],
      aibomSummary: { totalComponents: 0 },
      attestation: null,
      artifacts: {},
    };
    assert.equal(escapeHtml(xssPayload), '&lt;script&gt;alert(1)&lt;/script&gt;');
    const html = renderHtmlReport(xssReport);
    assert.equal(html.includes('<script>'), false, 'raw <script> tag must never appear in HTML output');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.doesNotMatch(html, /<(?:script|link)\b/i);
    assert.doesNotMatch(html, /https?:\/\//i);
  });
});

describe('validateSarif210 — strict OASIS SARIF 2.1.0 negative controls', () => {
  const validBase = () => ({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest Sovereign', rules: [{ id: 'taint:sql-query', defaultConfiguration: { level: 'error' } }] } },
      results: [{
        ruleId: 'taint:sql-query', level: 'error', message: { text: 'Untrusted input reaches SQL sink' },
        locations: [{ physicalLocation: { artifactLocation: { uri: 'api/users.js' }, region: { startLine: 12 } } }],
      }],
    }],
  });

  it('accepts valid SARIF 2.1.0 and rejects bad version, startLine < 1, invalid level, bad uri, and missing runs', () => {
    assert.equal(validateSarif210(validBase()).ok, true);

    const badVer = validBase(); badVer.version = '2.0.0';
    assert.equal(validateSarif210(badVer).ok, false);

    const badLine = validBase(); badLine.runs[0].results[0].locations[0].physicalLocation.region.startLine = 0;
    assert.equal(validateSarif210(badLine).ok, false);

    const badLevel = validBase(); badLevel.runs[0].results[0].level = 'critical';
    assert.equal(validateSarif210(badLevel).ok, false);

    const badUri = validBase(); badUri.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri = '../etc/passwd';
    assert.equal(validateSarif210(badUri).ok, false);

    const missingRuns = validBase(); delete missingRuns.runs;
    assert.equal(validateSarif210(missingRuns).ok, false);
  });

  it('rejects unsupported format or audience in renderReport', () => {
    assert.throws(() => renderReport({}, { format: 'pdf' }), RangeError);
    assert.throws(() => renderReport({}, { format: 'md', audience: 'exec' }), RangeError);
  });
});

describe('pack-contract compatibility', () => {
  it('allows a revenue pack to import ../../src/core/report-renderer', () => withTempDir((repo) => {
    const packDir = path.join(repo, 'packs', 'audit-demo');
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify({
      id: 'audit-demo', version: '1.0.0', name: 'Audit Demo Pack', entry: 'index.js',
      zeroEgress: true, standingThreshold: 0.95, requiredCoreParsers: ['js-ts'],
      reportTemplates: ['md', 'html', 'json', 'sarif'],
      rules: [{ id: 'demo-advisory', defaultVerdict: 'ADVISORY', standing: 'experimental' }],
    }, null, 2));
    fs.writeFileSync(path.join(packDir, 'index.js'), [
      "'use strict';",
      "const { renderReport } = require('../../src/core/report-renderer');",
      "module.exports = { id: 'audit-demo', run: (rep) => renderReport(rep, { format: 'md' }) };",
      '',
    ].join('\n'));
    const audit = validatePackDirectory(packDir);
    assert.equal(audit.ok, true, audit.violations.join('\n'));
  }));
});
