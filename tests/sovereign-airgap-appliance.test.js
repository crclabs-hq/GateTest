'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  enforceAirgapPolicy,
  auditApplianceManifests,
  evaluateSovereignSla,
} = require('../src/core/sovereign-appliance');

const APPLIANCE_DIR = path.join(__dirname, '..', 'infra', 'appliance');

describe('Sovereign Air-Gap Policy & Deployment Hardening (Wave 1.3)', () => {
  it('committed sovereign docker-compose and systemd manifests pass all hardening invariants', () => {
    const composeYaml = fs.readFileSync(path.join(APPLIANCE_DIR, 'docker-compose.sovereign.yml'), 'utf8');
    const systemdUnit = fs.readFileSync(path.join(APPLIANCE_DIR, 'gatetest-appliance.service'), 'utf8');
    const res = auditApplianceManifests({ composeYaml, systemdUnit });
    assert.deepStrictEqual(res.findings, []);
    assert.strictEqual(res.ok, true);
  });

  it('control: removing air-gap network, dropping cap_drop, running as root, or hardcoding a password FAILS audit', () => {
    const insecureCompose = [
      'services:',
      '  gatetest-worker:',
      '    user: "root"',
      '    environment:',
      '      POSTGRES_PASSWORD: "supersecretpassword123"',
    ].join('\n');
    const res = auditApplianceManifests({ composeYaml: insecureCompose });
    assert.strictEqual(res.ok, false);
    const rules = new Set(res.findings.map((f) => f.rule));
    assert.ok(rules.has('airgap-network'));
    assert.ok(rules.has('read-only-rootfs'));
    assert.ok(rules.has('drop-all-caps'));
    assert.ok(rules.has('non-root-user'));
    assert.ok(rules.has('enforce-standing-env'));
    assert.ok(rules.has('no-hardcoded-secrets'));
  });

  it('enforceAirgapPolicy rejects outbound proxies and standing opt-out while allowing loopback proxies', () => {
    const bad = enforceAirgapPolicy({
      HTTPS_PROXY: 'http://exfil.attacker.example:8080',
      GATETEST_ENFORCE_STANDING: '0',
    });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.violations.length, 2);
    assert.strictEqual(bad.effectiveEnv.HTTPS_PROXY, undefined);
    assert.strictEqual(bad.effectiveEnv.GATETEST_AIRGAP, '1');
    assert.strictEqual(bad.effectiveEnv.GATETEST_ENFORCE_STANDING, '1');

    const ok = enforceAirgapPolicy({
      HTTPS_PROXY: 'http://127.0.0.1:8888',
      GATETEST_NO_TELEMETRY: '1',
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.effectiveEnv.GATETEST_OFFLINE, '1');
  });

  it('evaluateSovereignSla rejects unproven blocking findings and passes compliant enforced air-gap runs', () => {
    const bad = evaluateSovereignSla({
      standing: { enforced: true },
      results: [{ module: 'custom', checks: [{ name: 'custom:noisy', passed: false, severity: 'error', standing: 'unproven' }] }],
    }, { airgap: true });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.status, 'non-compliant');

    const good = evaluateSovereignSla({
      standing: { enforced: true },
      results: [{ module: 'security', checks: [{ name: 'security:sqli', passed: false, severity: 'error', standing: 'proven' }] }],
    }, { airgap: true });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.status, 'compliant');
  });
});
