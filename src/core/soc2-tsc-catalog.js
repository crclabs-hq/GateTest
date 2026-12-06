'use strict';

/**
 * Canonical AICPA Trust Services Criteria (SOC 2 Type II) catalogue covering
 * all 12 series: CC1-CC9 (Common Criteria / Security), A1 (Availability),
 * C1 (Confidentiality), and P1 (Privacy Notice & Consent).
 *
 * Module mappings are derived strictly from `src/core/compliance-mappings.js`
 * (never invented here). Organizational controls carry empty `staticSignals`
 * so code artifacts alone can never mark human/org controls EVIDENCED.
 */

const { MODULE_COMPLIANCE, listMappedModules } = require('./compliance-mappings');

const TSC_SERIES = Object.freeze([
  'CC1', 'CC2', 'CC3', 'CC4', 'CC5', 'CC6', 'CC7', 'CC8', 'CC9', 'A1', 'C1', 'P1',
]);

const TSC_SERIES_TITLES = Object.freeze({
  CC1: 'Control Environment',
  CC2: 'Communication and Information',
  CC3: 'Risk Assessment',
  CC4: 'Monitoring Activities',
  CC5: 'Control Activities',
  CC6: 'Logical and Physical Access Controls',
  CC7: 'System Operations',
  CC8: 'Change Management',
  CC9: 'Risk Mitigation',
  A1: 'Availability',
  C1: 'Confidentiality',
  P1: 'Privacy Notice and Consent',
});

const STATIC_SIGNAL_TYPES = Object.freeze({
  'security-policy': Object.freeze({ id: 'security-policy', label: 'Security Policy (SECURITY.md)' }),
  codeowners: Object.freeze({ id: 'codeowners', label: 'Code Ownership & Review Policy (CODEOWNERS)' }),
  'ci-workflows': Object.freeze({ id: 'ci-workflows', label: 'Automated CI Gate Workflows' }),
  lockfile: Object.freeze({ id: 'lockfile', label: 'Pinned Dependency Lockfile' }),
  'tls-proxy-config': Object.freeze({ id: 'tls-proxy-config', label: 'TLS / Reverse-Proxy Configuration' }),
  'systemd-hardening': Object.freeze({ id: 'systemd-hardening', label: 'Systemd Unit Hardening' }),
  'backup-dr': Object.freeze({ id: 'backup-dr', label: 'Backup, Restore & DR Automation' }),
  'env-template': Object.freeze({ id: 'env-template', label: 'Secret-Free Environment Template (.env.example)' }),
  'audit-logging': Object.freeze({ id: 'audit-logging', label: 'Audit Logging & Security Posture Capture' }),
  'rbac-auth': Object.freeze({ id: 'rbac-auth', label: 'RBAC, Auth & Network Boundary Controls' }),
  'privacy-notice': Object.freeze({ id: 'privacy-notice', label: 'Privacy Notice / Legal Disclosure' }),
  'runbook-ir': Object.freeze({ id: 'runbook-ir', label: 'Operational Runbooks & Incident Procedures' }),
  'capacity-monitoring': Object.freeze({ id: 'capacity-monitoring', label: 'Health Probes, Timers & Monitoring' }),
  'dependency-audit': Object.freeze({ id: 'dependency-audit', label: 'Automated Security & Dependency Scanning Config' }),
});

const ORG_REASON = 'Organizational control requires a valid, unexpired, SHA-256-verified artifact in --policy-manifest.';

function modulesForCriterion(criterionId) {
  const matched = [];
  for (const mod of listMappedModules()) {
    const entry = MODULE_COMPLIANCE[mod];
    if (entry && Array.isArray(entry.soc2) && entry.soc2.includes(criterionId)) {
      matched.push(mod);
    }
  }
  matched.sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  return Object.freeze(matched);
}

function def(id, series, title, evidenceType, staticSignals, hostChecks, missingReason) {
  if (evidenceType === 'organizational' && staticSignals.length > 0) {
    throw new Error(`Organizational criterion ${id} must not declare static code signals`);
  }
  for (const sig of staticSignals) {
    if (!Object.prototype.hasOwnProperty.call(STATIC_SIGNAL_TYPES, sig)) {
      throw new Error(`Criterion ${id} references unknown static signal "${sig}"`);
    }
  }
  return Object.freeze({
    id,
    series,
    title,
    evidenceType,
    mappedModules: modulesForCriterion(id),
    staticSignals: Object.freeze([...staticSignals]),
    hostChecks: Object.freeze([...hostChecks]),
    missingReason: missingReason || ORG_REASON,
  });
}

const TSC_CRITERIA = Object.freeze([
  // CC1: Control Environment
  def('CC1.1', 'CC1', 'Commitment to integrity and ethical values', 'organizational', [], [], ORG_REASON),
  def('CC1.2', 'CC1', 'Board independence and oversight of internal control', 'organizational', [], [], ORG_REASON),
  def('CC1.3', 'CC1', 'Management structures, reporting lines, and authorities', 'organizational', [], [], ORG_REASON),
  def('CC1.4', 'CC1', 'Commitment to attract, develop, and retain competent individuals', 'organizational', [], [], ORG_REASON),
  def('CC1.5', 'CC1', 'Accountability for internal control responsibilities', 'organizational', [], [], ORG_REASON),

  // CC2: Communication and Information
  def('CC2.1', 'CC2', 'Obtains or generates relevant, quality security information', 'hybrid',
    ['audit-logging', 'dependency-audit'], ['audit-timer'],
    'No audit-logging/security-telemetry artifacts, host audit timer, or --policy-manifest evidence found.'),
  def('CC2.2', 'CC2', 'Internally communicates internal control objectives and responsibilities', 'hybrid',
    ['runbook-ir', 'codeowners'], [],
    'No internal operational runbooks, CODEOWNERS, scan evidence, or --policy-manifest communication records found.'),
  def('CC2.3', 'CC2', 'Communicates with external parties on matters affecting internal control', 'hybrid',
    ['security-policy'], [],
    'No SECURITY.md vulnerability disclosure policy or external communication artifact in --policy-manifest found.'),

  // CC3: Risk Assessment
  def('CC3.1', 'CC3', 'Specifies objectives with sufficient clarity to identify and assess risks', 'organizational', [], [], ORG_REASON),
  def('CC3.2', 'CC3', 'Identifies and analyzes risks to achieving entity objectives', 'hybrid',
    ['dependency-audit'], [],
    'No automated risk/vulnerability scanner configuration (.gatetest.json, .gitleaks.toml) or --policy-manifest risk assessment found.'),
  def('CC3.3', 'CC3', 'Considers the potential for fraud in assessing risks', 'organizational', [], [], ORG_REASON),
  def('CC3.4', 'CC3', 'Identifies and assesses changes that could significantly impact internal control', 'organizational', [], [], ORG_REASON),

  // CC4: Monitoring Activities
  def('CC4.1', 'CC4', 'Selects, develops, and performs ongoing and separate evaluations', 'hybrid',
    ['ci-workflows', 'audit-logging'], ['merjax-ci-gate', 'audit-timer'],
    'No continuous CI evaluation workflows, audit timers, or --policy-manifest evaluation evidence found.'),
  def('CC4.2', 'CC4', 'Evaluates and communicates internal control deficiencies in a timely manner', 'hybrid',
    ['capacity-monitoring'], ['audit-timer'],
    'No monitoring/alerting timers or --policy-manifest deficiency remediation records found.'),

  // CC5: Control Activities
  def('CC5.1', 'CC5', 'Selects and develops control activities that mitigate risks to acceptable levels', 'organizational', [], [], ORG_REASON),
  def('CC5.2', 'CC5', 'Selects and develops general control activities over technology', 'technical',
    ['codeowners', 'ci-workflows', 'systemd-hardening'], ['merjax-branch-protection', 'systemd-security'],
    'No technology general control configs (CODEOWNERS, CI gates, hardened systemd units) or host checks found.'),
  def('CC5.3', 'CC5', 'Deploys control activities through documented policies and procedures', 'hybrid',
    ['runbook-ir', 'security-policy'], [],
    'No documented operational runbooks, SECURITY.md, or --policy-manifest policies found.'),

  // CC6: Logical and Physical Access Controls
  def('CC6.1', 'CC6', 'Logical access security software, infrastructure, and architectures', 'technical',
    ['rbac-auth', 'systemd-hardening', 'env-template'], ['systemd-security'],
    'No logical access/RBAC, hardened service units, secret-free .env.example, or scan evidence found.'),
  def('CC6.2', 'CC6', 'User registration, authorization, and access provisioning prior to access', 'hybrid',
    ['codeowners', 'rbac-auth'], ['merjax-branch-protection'],
    'No access authorization artifacts (CODEOWNERS, RBAC config) or --policy-manifest access review records found.'),
  def('CC6.3', 'CC6', 'Role-based access authorization, modification, and revocation', 'hybrid',
    ['rbac-auth'], [],
    'No RBAC/permission definitions or --policy-manifest periodic access review records found.'),
  def('CC6.4', 'CC6', 'Restricts physical access to facilities and protected information assets', 'organizational', [], [], ORG_REASON),
  def('CC6.5', 'CC6', 'Discontinues logical and physical protections over physical assets prior to disposal', 'organizational', [], [], ORG_REASON),
  def('CC6.6', 'CC6', 'Implements logical access security measures against threats outside system boundaries', 'technical',
    ['tls-proxy-config', 'rbac-auth', 'systemd-hardening'], ['tls-cert-validity', 'systemd-security'],
    'No perimeter TLS/reverse-proxy, firewall/nftables, or network-boundary security configurations found.'),
  def('CC6.7', 'CC6', 'Restricts transmission, movement, and removal of information (encryption in transit)', 'technical',
    ['tls-proxy-config'], ['tls-cert-validity'],
    'No TLS/HTTPS transport encryption configuration (Caddyfile, nginx TLS, or TLS cert host check) found.'),
  def('CC6.8', 'CC6', 'Prevents or detects and acts upon unauthorized or malicious software', 'technical',
    ['dependency-audit', 'lockfile', 'rbac-auth'], ['merjax-ci-gate'],
    'No dependency integrity lockfile, security scanning config, or malicious-code prevention evidence found.'),

  // CC7: System Operations
  def('CC7.1', 'CC7', 'Detects and monitors configuration changes and vulnerabilities', 'technical',
    ['audit-logging', 'capacity-monitoring', 'systemd-hardening'], ['systemd-security', 'audit-timer'],
    'No audit logging, host security posture monitoring, or configuration-drift detection evidence found.'),
  def('CC7.2', 'CC7', 'Monitors system components for anomalies indicative of malicious acts or failures', 'technical',
    ['audit-logging', 'dependency-audit', 'lockfile'], ['audit-timer'],
    'No anomaly/vulnerability monitoring configs, audit logs, or dependency audit evidence found.'),
  def('CC7.3', 'CC7', 'Evaluates security events to determine whether they constitute security incidents', 'hybrid',
    ['security-policy', 'audit-logging'], [],
    'No security event triage policy (SECURITY.md), audit telemetry, or --policy-manifest triage SOP found.'),
  def('CC7.4', 'CC7', 'Responds to identified security incidents by executing a defined incident response program', 'hybrid',
    ['runbook-ir'], [],
    'No incident response runbook or --policy-manifest IR drill attestation found.'),
  def('CC7.5', 'CC7', 'Identifies, develops, and implements activities to recover from security incidents', 'hybrid',
    ['backup-dr', 'runbook-ir'], ['backup-freshness'],
    'No recovery/restore scripts, backup freshness host check, or --policy-manifest recovery drill evidence found.'),

  // CC8: Change Management
  def('CC8.1', 'CC8', 'Authorizes, designs, develops, configures, documents, tests, approves, and implements changes', 'technical',
    ['ci-workflows', 'codeowners', 'lockfile'], ['merjax-branch-protection', 'merjax-ci-gate'],
    'No CI workflow gates, CODEOWNERS review rules, lockfiles, or branch protection host evidence found.'),

  // CC9: Risk Mitigation
  def('CC9.1', 'CC9', 'Identifies, selects, and develops risk mitigation activities for business disruption', 'hybrid',
    ['backup-dr'], ['backup-freshness'],
    'No business-continuity/backup automation or --policy-manifest BCP risk mitigation record found.'),
  def('CC9.2', 'CC9', 'Assesses and manages risks associated with vendors and business partners', 'organizational', [], [], ORG_REASON),

  // A1: Availability
  def('A1.1', 'A1', 'Maintains, monitors, and evaluates current processing capacity and system components', 'technical',
    ['capacity-monitoring'], ['audit-timer'],
    'No health probes, monitoring timers, or capacity/reliability scan evidence found.'),
  def('A1.2', 'A1', 'Authorizes, designs, implements, and maintains environmental protections and data backups', 'technical',
    ['backup-dr'], ['backup-freshness'],
    'No automated backup scripts/timers or verified backup freshness host evidence found.'),
  def('A1.3', 'A1', 'Tests recovery plan procedures supporting system recovery to meet availability commitments', 'hybrid',
    ['backup-dr'], ['backup-freshness'],
    'No backup-verify/restore-drill automation or --policy-manifest DR test attestation found.'),

  // C1: Confidentiality
  def('C1.1', 'C1', 'Identifies and maintains confidential information to meet entity confidentiality objectives', 'hybrid',
    ['env-template'], [],
    'No secret-free environment template (.env.example) or --policy-manifest data classification policy found.'),
  def('C1.2', 'C1', 'Disposes of confidential information to meet entity confidentiality objectives', 'organizational', [], [], ORG_REASON),

  // P1: Privacy Notice and Consent
  def('P1.1', 'P1', 'Provides notice to data subjects about privacy practices to meet privacy objectives', 'hybrid',
    ['privacy-notice'], [],
    'No published privacy notice artifact (PRIVACY.md / legal privacy page) or --policy-manifest privacy attestation found.'),
]);

const CRITERIA_BY_ID = new Map(TSC_CRITERIA.map((c) => [c.id, c]));

function criterionById(id) {
  return CRITERIA_BY_ID.get(String(id || '').trim()) || null;
}

function criteriaBySeries(series) {
  return TSC_CRITERIA.filter((c) => c.series === series);
}

module.exports = {
  TSC_SERIES,
  TSC_SERIES_TITLES,
  STATIC_SIGNAL_TYPES,
  TSC_CRITERIA,
  ORG_REASON,
  criterionById,
  criteriaBySeries,
};
