'use strict';

/**
 * Sovereign Air-Gapped Appliance Enforcement & Deployment Hardening Verifier.
 *
 * Enforces zero-egress air-gap posture (`GATETEST_AIRGAP=1`,
 * `GATETEST_NO_TELEMETRY=1`, `GATETEST_OFFLINE=1`), strict rule-standing
 * enforcement (`GATETEST_ENFORCE_STANDING=1` — zero unproven rules may block),
 * and audits Docker Compose + systemd deployment manifests so single-tenant
 * client appliances never drift into root containers, open outbound egress, or
 * hardcoded secrets.
 */

const SOVEREIGN_PROFILE = Object.freeze({
  airgap: true,
  offline: true,
  noTelemetry: true,
  enforceStanding: true,
  trustMode: 'untrusted',
  maxFalsePositiveRate: 0.05,
  attestationRequired: true,
});

const PROXY_ENV_KEYS = Object.freeze([
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy',
]);

const LOOPBACK_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/**
 * Validate runtime environment for air-gapped sovereign operation and return
 * hardened effective environment variables.
 * @param {Record<string, string|undefined>} [env]
 */
function enforceAirgapPolicy(env = process.env) {
  const violations = [];
  const effectiveEnv = {
    ...env,
    GATETEST_AIRGAP: '1',
    GATETEST_OFFLINE: '1',
    GATETEST_NO_TELEMETRY: '1',
    GATETEST_ENFORCE_STANDING: '1',
  };

  if (env.GATETEST_ENFORCE_STANDING === '0') {
    violations.push('GATETEST_ENFORCE_STANDING=0 is forbidden in sovereign mode (unproven rules must never block)');
  }
  if (env.GATETEST_NO_TELEMETRY === '0') {
    violations.push('GATETEST_NO_TELEMETRY=0 is forbidden in sovereign air-gap mode');
  }
  for (const key of PROXY_ENV_KEYS) {
    const val = env[key];
    if (val && !LOOPBACK_URL_RE.test(String(val).trim())) {
      violations.push(`Non-loopback outbound proxy env var ${key} is forbidden in air-gap mode`);
      delete effectiveEnv[key];
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    effectiveEnv,
    profile: SOVEREIGN_PROFILE,
  };
}

/**
 * Audit a Docker Compose appliance manifest and/or systemd unit file for
 * non-negotiable sovereign container hardening invariants.
 * @param {{ composeYaml?: string, systemdUnit?: string }} manifests
 */
function auditApplianceManifests(manifests = {}) {
  const findings = [];
  const compose = typeof manifests.composeYaml === 'string' ? manifests.composeYaml : '';
  const systemd = typeof manifests.systemdUnit === 'string' ? manifests.systemdUnit : '';

  if (compose) {
    if (!/\binternal\s*:\s*true\b/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'airgap-network', message: 'Compose manifest must declare an `internal: true` air-gapped network for scan workers' });
    }
    if (!/\bread_only\s*:\s*true\b/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'read-only-rootfs', message: 'Scan worker service must run with `read_only: true` root filesystem' });
    }
    if (!/\bcap_drop\s*:[\s\S]{0,60}-\s*ALL\b/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'drop-all-caps', message: 'Scan worker service must drop all Linux capabilities (`cap_drop: [ALL]`)' });
    }
    if (!/no-new-privileges\s*:\s*true/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'no-new-privileges', message: 'Scan worker service must set `security_opt: [no-new-privileges:true]`' });
    }
    if (/\buser\s*:\s*["']?(?:0|root)(?::(?:0|root))?["']?\s*(?:#.*)?$/m.test(compose) || !/\buser\s*:\s*["']?[1-9]\d*(?::\d+)?["']?/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'non-root-user', message: 'Scan worker service must explicitly run as a non-root UID (e.g. `user: "1001:1001"`)' });
    }
    if (!/GATETEST_AIRGAP\s*[:=]\s*["']?1["']?/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'airgap-env', message: 'Compose manifest must set `GATETEST_AIRGAP=1`' });
    }
    if (!/GATETEST_NO_TELEMETRY\s*[:=]\s*["']?1["']?/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'no-telemetry-env', message: 'Compose manifest must set `GATETEST_NO_TELEMETRY=1`' });
    }
    if (!/GATETEST_ENFORCE_STANDING\s*[:=]\s*["']?1["']?/.test(compose)) {
      findings.push({ target: 'docker-compose', rule: 'enforce-standing-env', message: 'Compose manifest must set `GATETEST_ENFORCE_STANDING=1`' });
    }
    // Reject hardcoded non-placeholder passwords/keys in compose
    const secretLine = /(?:POSTGRES_PASSWORD|ATTESTATION_PRIVATE_KEY|API_KEY)\s*[:=]\s*["']?([^$\s"'#][^\s"'#]{7,})["']?/.exec(compose);
    if (secretLine && !/^(?:\/run\/secrets\/|change-me)/i.test(secretLine[1])) {
      findings.push({ target: 'docker-compose', rule: 'no-hardcoded-secrets', message: 'Compose manifest must inject secrets via Docker secrets or env-file, never literal values' });
    }
  }

  if (systemd) {
    if (!/^\s*NoNewPrivileges\s*=\s*yes\b/m.test(systemd)) {
      findings.push({ target: 'systemd', rule: 'no-new-privileges', message: 'systemd unit must set `NoNewPrivileges=yes`' });
    }
    if (!/^\s*ProtectSystem\s*=\s*strict\b/m.test(systemd)) {
      findings.push({ target: 'systemd', rule: 'protect-system', message: 'systemd unit must set `ProtectSystem=strict`' });
    }
    if (!/^\s*ProtectHome\s*=\s*(?:yes|true)\b/m.test(systemd)) {
      findings.push({ target: 'systemd', rule: 'protect-home', message: 'systemd unit must set `ProtectHome=yes`' });
    }
    if (!/^\s*User\s*=\s*(?!root\b)[a-z_][a-z0-9_-]*\s*$/m.test(systemd)) {
      findings.push({ target: 'systemd', rule: 'non-root-user', message: 'systemd unit must run as a dedicated non-root `User=`' });
    }
    if (!/GATETEST_AIRGAP=1/.test(systemd) || !/GATETEST_ENFORCE_STANDING=1/.test(systemd) || !/GATETEST_NO_TELEMETRY=1/.test(systemd)) {
      findings.push({ target: 'systemd', rule: 'sovereign-env', message: 'systemd unit must set GATETEST_AIRGAP=1, GATETEST_NO_TELEMETRY=1, and GATETEST_ENFORCE_STANDING=1' });
    }
  }

  return {
    ok: findings.length === 0 && (Boolean(compose) || Boolean(systemd)),
    findings,
  };
}

/**
 * Evaluate whether a completed scan summary satisfies the Sovereign SLA:
 * strict standing enforced, airgap posture active, and zero unproven rules
 * emitting blocking errors.
 */
function evaluateSovereignSla(summary, opts = {}) {
  const failures = [];
  if (!summary || typeof summary !== 'object') {
    return { ok: false, status: 'not-checked', failures: ['missing scan summary'] };
  }
  if (!(summary.standing && summary.standing.enforced === true)) {
    failures.push('rule-standing enforcement was NOT active (unproven rules could block)');
  }
  if (opts.airgap !== true) {
    failures.push('scan did not run under verified air-gap zero-egress mode');
  }
  for (const mod of summary.results || []) {
    for (const c of (mod && mod.checks) || []) {
      if (!c || c.passed || c.suppressed) continue;
      if ((c.severity === 'error' || c.severity === 'critical') && c.standing === 'unproven') {
        failures.push(`unproven rule "${c.name}" emitted blocking severity "${c.severity}"`);
      }
    }
  }
  return {
    ok: failures.length === 0,
    status: failures.length === 0 ? 'compliant' : 'non-compliant',
    failures,
  };
}

module.exports = {
  SOVEREIGN_PROFILE,
  enforceAirgapPolicy,
  auditApplianceManifests,
  evaluateSovereignSla,
};
