'use strict';

// EU CRA evidence pack (GT-D.14 part A): CycloneDX 1.5 SBOM from package-lock,
// signed with the one report signer, verified by verifyReport, honest about
// what it does not cover.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { buildCycloneDx, hashFromIntegrity } = require('../src/core/sbom-cyclonedx');
const { buildCraPack, CraReporter } = require('../src/reporters/cra-reporter');
const { verifyReport } = require('../src/core/report-provenance');
const { EventEmitter } = require('events');

const KEY = 'k'.repeat(32);
const SHA512 = `sha512-${Buffer.from('a'.repeat(64)).toString('base64')}`;

function fixture(files) {
  const dir = makeTempDir('gt-cra-');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const lockV3 = JSON.stringify({
  name: 'demo', lockfileVersion: 3,
  packages: {
    '': { name: 'demo', version: '1.0.0' },
    'node_modules/left-pad': { version: '1.3.0', integrity: SHA512 },
    'node_modules/@scope/pkg': { version: '2.0.0', dev: true },
    'node_modules/a/node_modules/left-pad': { version: '1.3.0', integrity: SHA512 },
  },
});

function runReporter(dir, env) {
  const runner = new EventEmitter();
  const prev = process.env.GATETEST_REPORT_SIGNING_KEY;
  if (env) process.env.GATETEST_REPORT_SIGNING_KEY = env; else delete process.env.GATETEST_REPORT_SIGNING_KEY;
  try {
    const r = new CraReporter(runner, { projectRoot: dir, _silent: true, get: (k) => (k === 'reporting.outputDir' ? 'out' : undefined) });
    runner.emit('suite:end', { timestamp: '2026-10-30T00:00:00.000Z', gateStatus: 'PASSED', results: [{ module: 'x', status: 'passed', checks: [] }] });
    return JSON.parse(fs.readFileSync(r.lastPaths.json, 'utf8'));
  } finally { if (prev === undefined) delete process.env.GATETEST_REPORT_SIGNING_KEY; else process.env.GATETEST_REPORT_SIGNING_KEY = prev; }
}

test('package-lock v3 yields a valid CycloneDX 1.6 document with purls, hashes, and dependency graph', () => {
  const r = buildCycloneDx(fixture({ 'package-lock.json': lockV3 }));
  assert.equal(r.status, 'generated');
  assert.equal(r.bom.bomFormat, 'CycloneDX');
  assert.equal(r.bom.specVersion, '1.6');
  assert.match(r.bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(r.bom.version, 1);
  assert.ok(Array.isArray(r.bom.dependencies) && r.bom.dependencies.length >= 1);
  const purls = r.bom.components.map((c) => c.purl);
  assert.deepEqual(purls, ['pkg:npm/%40scope/pkg@2.0.0', 'pkg:npm/left-pad@1.3.0']); // deduped, root skipped
  const lp = r.bom.components.find((c) => c.name === 'left-pad');
  assert.equal(lp.hashes[0].alg, 'SHA-512');
  assert.equal(lp.hashes[0].content, Buffer.from('a'.repeat(64)).toString('hex'));
  assert.equal(r.bom.components.find((c) => c.name === '@scope/pkg').scope, 'optional');
  for (const c of r.bom.components) assert.ok(c.type && c.name && c.version && c['bom-ref']);
});

test('lockfileVersion 1 nested dependencies are covered; unknown integrity gives no hash', () => {
  const lock = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', integrity: 'md5-zzz' } } } } });
  const r = buildCycloneDx(fixture({ 'package-lock.json': lock }));
  assert.deepEqual(r.bom.components.map((c) => c.purl), ['pkg:npm/a@1.0.0', 'pkg:npm/b@2.0.0']);
  assert.equal(r.bom.components[1].hashes, undefined);
  assert.equal(hashFromIntegrity('md5-zzz'), null);
});

test('the signed pack verifies with verifyReport and the CLI verify-report', () => {
  const dir = fixture({ 'package-lock.json': lockV3 });
  const pack = runReporter(dir, KEY);
  assert.equal(pack.gatetest.kind, 'cra-evidence');
  assert.equal(verifyReport(pack, KEY).ok, true);
  const out = path.join(dir, 'out', 'gatetest-cra-latest.json');
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), 'verify-report', out, '--key', KEY], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^VERIFIED/);
});

test('control: a tampered SBOM, tampered provenance or wrong key fails verification', () => {
  const pack = runReporter(fixture({ 'package-lock.json': lockV3 }), KEY);
  const sbomEdit = JSON.parse(JSON.stringify(pack));
  sbomEdit.sbom.document.components.pop();
  assert.equal(verifyReport(sbomEdit, KEY).ok, false);
  const provEdit = JSON.parse(JSON.stringify(pack));
  provEdit.provenance.artifacts.packClaims.sbom = '0'.repeat(64);
  assert.equal(verifyReport(provEdit, KEY).ok, false);
  assert.equal(verifyReport(pack, 'z'.repeat(32)).ok, false);
});

test('control: an unsigned pack says so and does not verify', () => {
  const pack = runReporter(fixture({ 'package-lock.json': lockV3 }), null);
  assert.ok(pack.signature.unsigned);
  assert.equal(verifyReport(pack, KEY).ok, false);
});

test('control: only Pipfile.lock (unsupported) is NOT CHECKED, never an empty clean SBOM', () => {
  const dir = fixture({ 'Pipfile.lock': '{"_meta":{},"default":{}}' });
  const r = buildCycloneDx(dir);
  assert.equal(r.status, 'not-checked');
  assert.equal(r.bom, null);
  assert.deepEqual(r.notChecked.map((n) => n.file), ['Pipfile.lock']);
  const pack = buildCraPack(dir);
  assert.equal(pack.sbom.status, 'not-checked');
  assert.equal(pack.sbom.document, null);
  assert.ok(pack.sbom.reason);
});

test('a project with both names the unsupported lockfile and states what is not assessed', () => {
  const pack = buildCraPack(fixture({ 'package-lock.json': lockV3, 'Pipfile.lock': '{}' }));
  assert.equal(pack.sbom.status, 'generated');
  assert.deepEqual(pack.notChecked.map((n) => n.file), ['Pipfile.lock']);
  const text = pack.notAssessed.join(' ');
  assert.match(text, /NOT certified/);
  assert.match(text, /Vulnerability-handling process/);
});

test('control: an unreadable package-lock is not-checked with the reason', () => {
  const r = buildCycloneDx(fixture({ 'package-lock.json': '{nope' }));
  assert.equal(r.status, 'not-checked');
  assert.match(r.reason, /unreadable/);
});

test('GT-D.14 vulnerability-handling log: absent fields yield honest not_checked with zero fabricated dates', () => {
  const dir = fixture({ 'package-lock.json': lockV3 });
  const pack = buildCraPack(dir);
  assert.equal(pack.vulnerabilityHandlingLog.status, 'not_checked');
  assert.equal(pack.vulnerabilityHandlingLog.disclosureContact.status, 'not_checked');
  assert.equal(pack.vulnerabilityHandlingLog.disclosureContact.contact, null);
  assert.deepEqual(pack.vulnerabilityHandlingLog.records, []);
  assert.ok(pack.vulnerabilityHandlingLog.missingFields.includes('disclosureContact'));
  assert.ok(pack.vulnerabilityHandlingLog.missingFields.includes('records'));
  assert.match(pack.vulnerabilityHandlingLog.wordingNotice, /evidence only/i);
  assert.doesNotMatch(pack.vulnerabilityHandlingLog.wordingNotice, /\bcompliant\b/i);
});

test('GT-D.14 vulnerability-handling log: complete 24h/72h ENISA trail, disclosure contact, and patch record sign and verify', () => {
  const { renderCraVulnerabilityHandlingMarkdown } = require('../src/core/compliance-evidence');
  const dir = fixture({
    'package-lock.json': lockV3,
    'SECURITY.md': '# Security Policy\nContact: security@acme.example\n',
  });
  fs.mkdirSync(path.join(dir, '.gatetest'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gatetest', 'cra-vuln-log.json'), JSON.stringify({
    records: [{
      id: 'VULN-2026-01',
      detectedAt: '2026-10-01T10:00:00Z',
      earlyWarning24hAt: '2026-10-01T20:00:00Z',
      notification72hAt: '2026-10-03T12:00:00Z',
      patchVersion: '2.1.1',
      remediationSummary: 'Patched token parser and published advisory.',
    }],
  }));
  const pack = runReporter(dir, KEY);
  assert.equal(verifyReport(pack, KEY).ok, true);
  const log = pack.vulnerabilityHandlingLog;
  assert.equal(log.status, 'recorded');
  assert.equal(log.disclosureContact.contact, 'security@acme.example');
  assert.equal(log.disclosureContact.source, 'SECURITY.md');
  assert.equal(log.records[0].enisaNotificationTrail.earlyWarning24hStatus, 'recorded_within_sla');
  assert.equal(log.records[0].enisaNotificationTrail.notification72hStatus, 'recorded_within_sla');
  assert.equal(log.records[0].remediation.status, 'recorded');
  const md = renderCraVulnerabilityHandlingMarkdown(log);
  assert.match(md, /VULN-2026-01/);
  assert.match(md, /recorded_within_sla/);

  // Partial control: missing 72h notification and patch -> honest partial + not_checked, zero fabricated dates
  const partialPack = buildCraPack(dir, {
    vulnerabilityLog: {
      records: [{ id: 'VULN-2026-02', detectedAt: '2026-10-01T10:00:00Z' }],
    },
  });
  assert.equal(partialPack.vulnerabilityHandlingLog.status, 'partial');
  assert.equal(partialPack.vulnerabilityHandlingLog.records[0].enisaNotificationTrail.earlyWarning24hAtUtc, null);
  assert.equal(partialPack.vulnerabilityHandlingLog.records[0].enisaNotificationTrail.earlyWarning24hStatus, 'not_checked');
  assert.equal(partialPack.vulnerabilityHandlingLog.records[0].enisaNotificationTrail.notification72hStatus, 'not_checked');
  assert.equal(partialPack.vulnerabilityHandlingLog.records[0].remediation.status, 'not_checked');
});
