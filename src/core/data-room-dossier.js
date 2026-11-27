'use strict';

/**
 * Executive Data-Room Dossier & Remediation Estimator (`data-room-dossier.js`).
 *
 * Pure, deterministic M&A and enterprise due-diligence dossier builder consuming
 * canonical outputs from GateTest core engines (AST/CFG provers, license-graph
 * analysis, VEX reachability, AIBOM, and Ed25519 DSSE merge attestations).
 * Zero external dependencies, zero network calls, strict four-state honesty.
 */

const { escapeHtml } = require('./report-renderer');

const DOSSIER_SCHEMA_VERSION = 'gatetest.data-room-dossier.v1';
const CSP_CONTENT = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'";
const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9_./:-]+$/;
const STRONG_COPYLEFT_RE = /\b(?:AGPL|GPL|SSPL|OSL|CPAL|EUPL)(?:[-_ ]?\d|\b)/i;
const WEAK_COPYLEFT_RE = /\b(?:LGPL|MPL|EPL|CDDL|CPL)(?:[-_ ]?\d|\b)/i;
const PERMISSIVE_RE = /^(?:MIT|ISC|0BSD|BSD(?:-[0-9]-Clause)?|Apache-2\.0|Unlicense|CC0-1\.0|BlueOak-1\.0\.0)$/i;
const SECRET_RE = /(?:secret|credential|private-key|api-key|token-leak|hardcoded-key|web-storage-secret)/i;
const RLS_RE = /(?:tenant|rls|row-level|access-scope|idor|ownership)/i;
const CRITICAL_AST_RE = /(?:sqli|sql-query|sql-injection|wpdb-sqli|rce|command-exec|command-injection|code-eval|unsafe-eval|auth-bypass|ssrf|path-traversal|xss|deserial|prototype-pollution)/i;

const CATEGORY_META = Object.freeze({
  criticalAstSecurity: 'Critical AST/CFG Security Defects',
  secretsHygiene: 'Exposed Secrets & Credential Hygiene',
  rlsHardening: 'Multi-Tenant & RLS Isolation Hardening',
  copyleftLicense: 'Transitive Copyleft License Contamination',
  reachableCve: 'Reachable Vulnerable Dependencies (CVEs)',
  advisoryFindings: 'Advisory Code & Hardening Findings',
});

const DOSSIER_STYLES = [
  'body{font-family:system-ui,-apple-system,sans-serif;max-width:1040px;margin:2rem auto;padding:0 1rem;color:#111827;background:#fff;line-height:1.55}',
  'header{border-bottom:2px solid #e5e7eb;padding-bottom:1.25rem;margin-bottom:1.5rem}.badges{display:flex;gap:.5rem;flex-wrap:wrap;margin-bottom:.75rem}',
  '.badge{display:inline-block;padding:.25rem .75rem;border-radius:999px;font-weight:700;font-size:.82rem;letter-spacing:.03em}',
  '.v-passed{background:#dcfce7;color:#166534}.v-blocked{background:#fee2e2;color:#991b1b}.v-advisory{background:#fef3c7;color:#92400e}.v-not-checked{background:#e5e7eb;color:#374151}',
  '.grade{background:#111827;color:#fff}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:.75rem;margin:1rem 0}',
  '.kpi{border:1px solid #d1d5db;border-radius:8px;padding:.7rem .9rem;background:#f9fafb}.kpi-label{font-size:.75rem;text-transform:uppercase;color:#4b5563;display:block}.kpi-val{font-size:1.2rem;font-weight:700}',
  'h2{margin-top:1.75rem;border-bottom:1px solid #e5e7eb;padding-bottom:.35rem}table{width:100%;border-collapse:collapse;margin:.85rem 0;font-size:.875rem}',
  'th,td{border:1px solid #d1d5db;padding:.45rem .6rem;text-align:left;vertical-align:top}th{background:#f3f4f6}',
  '.card{border:1px solid #d1d5db;border-left:4px solid #6b7280;border-radius:6px;padding:.8rem 1rem;margin:.75rem 0}.card-blocker{border-left-color:#b91c1c}.card-adv{border-left-color:#b45309}',
  '.callout{border:1px solid #d97706;background:#fffbeb;border-radius:6px;padding:.8rem 1rem;margin:1rem 0}.tag{display:inline-block;font-size:.72rem;font-weight:700;text-transform:uppercase;padding:.1rem .45rem;border-radius:4px;background:#f3f4f6;margin-right:.35rem}',
  '.meta{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1.25rem;margin:.75rem 0}pre{background:#f3f4f6;padding:.75rem;border-radius:6px;overflow-x:auto}code{font-family:ui-monospace,monospace;font-size:.85em}.muted{color:#4b5563}',
].join('');

const escapeMdCell = (v) => String(v === null || v === undefined ? '' : v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const shellQuoteSafe = (v) => {
  const s = String(v === null || v === undefined ? '' : v);
  return s.length > 0 && SAFE_CLI_TOKEN_RE.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
};

function isNotCheckedToken(v) {
  if (v === null) return true;
  if (typeof v === 'string') { const n = v.toUpperCase().trim(); return n === 'NOT CHECKED' || n === 'NOT_CHECKED'; }
  return Boolean(v && typeof v === 'object' && typeof v.status === 'string' && isNotCheckedToken(v.status));
}

const normalizeSeverity = (raw) => {
  const s = String(raw || '').toLowerCase().trim();
  return s === 'critical' || s === 'error' ? 'critical' : (s === 'high' ? 'high' : (s === 'low' || s === 'info' || s === 'note' ? 'low' : 'medium'));
};

const isBlockingFinding = (f) => Boolean(f && typeof f === 'object'
  && ((f.decision && f.decision.effect === 'block') || f.standing === 'blocking'
    || /^(?:error|critical)$/i.test(String(f.severity || '').trim()) || f.blocking === true));

function normalizeHopPath(risk) {
  const arr = [risk.hopPath, risk.dependencyPath, risk.path].find((x) => Array.isArray(x) && x.length > 0);
  if (arr) return arr.map(String);
  if (typeof risk.hopPath === 'string' && risk.hopPath.trim()) return risk.hopPath.split(/\s*(?:->|>)\s*/).filter(Boolean);
  return ['root', String(risk.package || risk.pkg || risk.name || 'unknown-package')];
}

function classifyLicenseRisk(risk) {
  const spdx = String(risk.license || risk.spdx || 'UNKNOWN').trim();
  const exp = String(risk.classification || risk.copyleftClass || risk.risk || '').toLowerCase().trim();
  const hopPath = normalizeHopPath(risk);
  const hopCount = Math.max(1, Number(risk.hops || risk.depth) || Math.max(1, hopPath.length - 1));
  const pkg = String(risk.package || risk.pkg || risk.name || hopPath[hopPath.length - 1] || 'unknown-package');
  const version = String(risk.version || 'unspecified');

  let classification = 'unknown';
  if (exp === 'strong-copyleft' || exp === 'strong_copyleft' || STRONG_COPYLEFT_RE.test(spdx)) classification = 'strong-copyleft';
  else if (exp === 'weak-copyleft' || exp === 'weak_copyleft' || WEAK_COPYLEFT_RE.test(spdx)) classification = 'weak-copyleft';
  else if (PERMISSIVE_RE.test(spdx) && !risk.blocking) classification = 'permissive';

  const isDealBlocker = classification === 'strong-copyleft' || risk.blocking === true;
  const extraHops = Math.min(Math.max(0, hopCount - 1), 4);
  const [hoursMin, hoursMax] = classification === 'strong-copyleft' ? [12 + extraHops * 2, 28 + extraHops * 4]
    : (classification === 'weak-copyleft' ? [3, 8] : (classification === 'unknown' ? [1, 4] : [0, 0]));
  const remediation = risk.remediation || risk.suggestion || (classification === 'strong-copyleft'
    ? `Replace transitive ${spdx} dependency "${pkg}@${version}" (${hopPath.join(' -> ')}) with a permissive alternative or isolate behind a clean service boundary.`
    : `Review ${spdx} obligations for "${pkg}@${version}" and document compliance notices.`);

  return { package: pkg, version, license: spdx, classification, hopPath, hopCount, isDealBlocker, hoursMin, hoursMax, remediation };
}

function classifyReachableAdvisory(adv) {
  const id = String(adv.id || adv.cve || adv.advisoryId || 'CVE-UNSPECIFIED');
  const pkg = String(adv.package || adv.pkg || adv.name || 'unknown-package');
  const version = String(adv.version || 'unspecified');
  const severity = normalizeSeverity(adv.severity);
  const vex = String(adv.vexStatus || '').toLowerCase().trim();
  const reachable = adv.reachable !== false && vex !== 'not_affected' && vex !== 'fixed';
  const callPath = Array.isArray(adv.callPath)
    ? adv.callPath.map((s) => String(s)).join(' -> ')
    : String(adv.callPath || adv.trace || (adv.file ? `${adv.file}:${Number(adv.line) || 1}` : 'direct import'));
  const fixedIn = adv.fixedIn || adv.fixedVersion || null;
  const isDealBlocker = reachable && (severity === 'critical' || severity === 'high' || adv.blocking === true);
  const [min, max] = !reachable ? [0, 0]
    : (severity === 'critical' ? [6, 16] : (severity === 'high' ? [4, 10] : (severity === 'medium' ? [2, 6] : [1, 3])));
  const remediation = adv.remediation || adv.suggestion || (fixedIn
    ? `Upgrade "${pkg}" from ${version} to >= ${fixedIn}, regenerate lockfile, and re-run verification.`
    : `Patch, vendor-mitigate, or replace "${pkg}@${version}" along reachable call path (${callPath}).`);
  return {
    id, package: pkg, version, severity, reachable, callPath, fixedIn, isDealBlocker, hoursMin: min, hoursMax: max,
    summary: String(adv.summary || adv.message || `${id} reachable in ${pkg}@${version}`), remediation,
  };
}

function classifyFinding(f) {
  const ruleId = String(f.ruleId || f.rule || f.id || 'policy-check');
  const combined = `${ruleId} ${String(f.category || '').toLowerCase()}`;
  const blocking = isBlockingFinding(f);
  const severity = normalizeSeverity(f.severity || (blocking ? 'critical' : 'medium'));
  const location = `${f.file || '(unknown)'}:${Number(f.line) || 1}`;
  const hi = blocking || severity === 'critical' || severity === 'high';
  let category = 'advisoryFindings'; let isDealBlocker = false; let [hoursMin, hoursMax] = [1, 3];
  if (SECRET_RE.test(combined)) { category = 'secretsHygiene'; isDealBlocker = hi; [hoursMin, hoursMax] = hi ? [2, 6] : [1, 3]; }
  else if (RLS_RE.test(combined)) { category = 'rlsHardening'; isDealBlocker = hi; [hoursMin, hoursMax] = hi ? [4, 10] : [2, 4]; }
  else if (blocking || (CRITICAL_AST_RE.test(combined) && hi)) { category = 'criticalAstSecurity'; isDealBlocker = true; [hoursMin, hoursMax] = [6, 14]; }
  return {
    ruleId, category, severity, location, isDealBlocker, hoursMin, hoursMax,
    message: String(f.message || `Finding flagged by ${ruleId}`),
    remediation: String(f.suggestion || f.remediation || `Remediate ${ruleId} at ${location} and add a control-pair regression test.`),
  };
}

const computeRiskBand = (hoursMax, blockers, hasNotChecked) => (
  blockers >= 3 || hoursMax >= 40 ? 'CRITICAL'
    : (blockers >= 1 || hoursMax >= 16 ? 'HIGH' : (hasNotChecked ? 'NOT CHECKED' : (hoursMax > 0 ? 'MODERATE' : 'LOW')))
);

const computeReadinessGrade = (hoursMax, blockers, advCount, hasNotChecked) => (
  blockers >= 3 || (blockers >= 1 && hoursMax >= 40) ? 'F'
    : (blockers >= 1 ? 'D' : (hasNotChecked ? 'NOT CHECKED' : (advCount === 0 && hoursMax === 0 ? 'A' : (hoursMax <= 8 ? 'B' : 'C'))))
);

function estimateRemediationEffort(findings, licenseRisks, reachableAdvisories, options = {}) {
  const hasNotChecked = Boolean(options.hasNotChecked)
    || isNotCheckedToken(findings) || isNotCheckedToken(licenseRisks) || isNotCheckedToken(reachableAdvisories);
  const breakdownByCategory = {};
  for (const [k, label] of Object.entries(CATEGORY_META)) {
    breakdownByCategory[k] = { label, count: 0, dealBlockers: 0, hoursMin: 0, hoursMax: 0, riskBand: 'LOW' };
  }
  const add = (cat, item) => {
    const b = breakdownByCategory[cat];
    b.count += 1;
    if (item.isDealBlocker) b.dealBlockers += 1;
    b.hoursMin += item.hoursMin;
    b.hoursMax += item.hoursMax;
  };
  for (const f of (Array.isArray(findings) ? findings : [])) { if (f && typeof f === 'object') { const c = classifyFinding(f); add(c.category, c); } }
  for (const r of (Array.isArray(licenseRisks) ? licenseRisks : [])) { if (r && typeof r === 'object') { const c = classifyLicenseRisk(r); if (c.classification !== 'permissive') add('copyleftLicense', c); } }
  for (const a of (Array.isArray(reachableAdvisories) ? reachableAdvisories : [])) { if (a && typeof a === 'object') { const c = classifyReachableAdvisory(a); if (c.reachable) add('reachableCve', c); } }

  let totalHoursMin = 0; let totalHoursMax = 0; let dealBlockersCount = 0;
  for (const b of Object.values(breakdownByCategory)) {
    totalHoursMin += b.hoursMin; totalHoursMax += b.hoursMax; dealBlockersCount += b.dealBlockers;
    b.riskBand = computeRiskBand(b.hoursMax, b.dealBlockers, false);
  }
  return {
    totalHoursMin, totalHoursMax, breakdownByCategory, dealBlockersCount,
    riskBand: computeRiskBand(totalHoursMax, dealBlockersCount, hasNotChecked),
    readinessGrade: computeReadinessGrade(totalHoursMax, dealBlockersCount, breakdownByCategory.advisoryFindings.count, hasNotChecked),
  };
}

function extractDomainCollection(rawVal, altKey, override, name, notChecked) {
  if (isNotCheckedToken(override) || isNotCheckedToken(rawVal)) {
    const reason = (override && typeof override === 'object' && override.reason)
      || (rawVal && typeof rawVal === 'object' && rawVal.reason) || `${name} verification was not executed`;
    notChecked.push({ domain: name, reason: String(reason) });
    return { status: 'NOT CHECKED', items: [] };
  }
  if (Array.isArray(rawVal)) return { status: 'CHECKED', items: rawVal.filter((x) => x && typeof x === 'object') };
  if (rawVal && typeof rawVal === 'object' && Array.isArray(rawVal[altKey])) {
    return { status: 'CHECKED', items: rawVal[altKey].filter((x) => x && typeof x === 'object') };
  }
  if (typeof override === 'string' && /^(?:CHECKED|PASSED|BLOCKED|ADVISORY)$/i.test(override.trim())) {
    return { status: 'CHECKED', items: [] };
  }
  notChecked.push({ domain: name, reason: `${name} evidence was not supplied` });
  return { status: 'NOT CHECKED', items: [] };
}

function extractProvenance(raw, verdict) {
  const att = raw.attestation && typeof raw.attestation === 'object' ? raw.attestation : null;
  const prov = raw.provenance && typeof raw.provenance === 'object' ? raw.provenance : {};
  const artifacts = raw.artifacts && typeof raw.artifacts === 'object' ? raw.artifacts : {};
  const aibom = (raw.aibom && typeof raw.aibom === 'object' && raw.aibom) || (raw.aibomSummary && typeof raw.aibomSummary === 'object' && raw.aibomSummary) || null;
  let decoded = null;
  if (att && typeof att.payload === 'string') {
    try { decoded = JSON.parse(Buffer.from(att.payload, 'base64').toString('utf8')); } catch { decoded = null; }
  }
  const pred = decoded && decoded.predicate && typeof decoded.predicate === 'object' ? decoded.predicate : {};
  const ctx = pred.context && typeof pred.context === 'object' ? pred.context : {};
  const sigs = att && Array.isArray(att.signatures) ? att.signatures : [];
  const repository = String(raw.repo || raw.repository || prov.repository || ctx.repo || 'unspecified-repository');
  const commitSha = String(raw.commitSha || raw.commit || prov.commitSha || ctx.commitSha || 'unrecorded');
  const bomSha256 = (aibom && aibom.sha256) || prov.bomSha256 || (pred.bomDigests && pred.bomDigests.aibomSha256) || null;
  const cyclonedxBomRef = String(prov.cyclonedxBomRef || prov.bomRef || (aibom && aibom.bomRef) || (bomSha256 ? `cyclonedx-1.6:sha256:${bomSha256}` : 'not-recorded'));
  const keyId = String((sigs[0] && sigs[0].keyid) || prov.keyId || (att && (att.keyid || att.keyId)) || 'unsigned');
  const cliVerdict = verdict === 'NOT CHECKED' ? 'NOT_CHECKED' : (verdict === 'ADVISORY' ? 'PASSED' : verdict);
  const cmd = [
    'gatetest-sovereign verify-attestation',
    `--file ${shellQuoteSafe(prov.attestationFile || artifacts.attestation || 'attestation.dsse.json')}`,
    `--trust-bundle ${shellQuoteSafe(prov.trustBundleFile || artifacts.trustBundle || 'trust-bundle.json')}`,
    ...(commitSha && commitSha !== 'unrecorded' ? [`--commit ${shellQuoteSafe(commitSha)}`] : []),
    `--verdict ${shellQuoteSafe(cliVerdict)}`,
  ];
  return {
    repository, commitSha, cyclonedxSpecVersion: '1.6', cyclonedxBomRef, bomSha256,
    attestationFormat: 'DSSE v1 (application/vnd.in-toto+json) + in-toto Statement v1',
    signingAlgorithm: 'Ed25519', keyId, verifyCommand: cmd.join(' '),
  };
}

function buildActionPlan(findings, licenses, advisories) {
  const w = { critical: 4, high: 3, medium: 2, low: 1 };
  const actions = [
    ...findings.map((f) => ({
      isDealBlocker: f.isDealBlocker, sevRank: w[f.severity] || 2, category: f.category,
      title: `${f.ruleId}: ${f.message}`, target: f.location, effortHours: { min: f.hoursMin, max: f.hoursMax },
      impact: f.isDealBlocker ? 'Blocks release/close until remediated and re-attested.' : 'Recommended hardening prior to close.',
      remediationSteps: [f.remediation, `Re-run deterministic verification on ${f.location} to confirm zero residual findings.`],
    })),
    ...licenses.filter((r) => r.classification !== 'permissive').map((r) => ({
      isDealBlocker: r.isDealBlocker, sevRank: r.classification === 'strong-copyleft' ? 4 : 2, category: 'copyleftLicense',
      title: `${r.license} (${r.classification}) via ${r.hopCount}-hop dependency`,
      target: `${r.package}@${r.version} (${r.hopPath.join(' -> ')})`, effortHours: { min: r.hoursMin, max: r.hoursMax },
      impact: r.isDealBlocker ? 'Strong copyleft contamination creates proprietary IP disclosure risk.' : 'Requires legal notice review.',
      remediationSteps: [r.remediation, 'Regenerate lockfile and CycloneDX 1.6 BOM to verify zero strong-copyleft paths remain.'],
    })),
    ...advisories.filter((a) => a.reachable).map((a) => ({
      isDealBlocker: a.isDealBlocker, sevRank: w[a.severity] || 2, category: 'reachableCve',
      title: `${a.id} (${a.severity.toUpperCase()}) in ${a.package}@${a.version}`,
      target: `${a.package}@${a.version} [${a.callPath}]`, effortHours: { min: a.hoursMin, max: a.hoursMax },
      impact: a.isDealBlocker ? 'Reachable vulnerability in active execution path blocks security sign-off.' : 'Reachable non-critical dependency vulnerability.',
      remediationSteps: [a.remediation, `Re-run reachability verification for ${a.id} and confirm updated lockfile digest.`],
    })),
  ];
  actions.sort((a, b) => (Number(b.isDealBlocker) - Number(a.isDealBlocker)) || (b.sevRank - a.sevRank)
    || (b.effortHours.max - a.effortHours.max) || a.category.localeCompare(b.category) || a.target.localeCompare(b.target));
  return actions.map((item, idx) => ({
    rank: idx + 1, priority: item.isDealBlocker ? (item.sevRank >= 4 ? 'P0' : 'P1') : (item.sevRank >= 2 ? 'P2' : 'P3'),
    isDealBlocker: item.isDealBlocker, category: item.category, title: item.title, target: item.target,
    effortHours: item.effortHours, impact: item.impact, remediationSteps: item.remediationSteps,
  }));
}

function buildExecutiveDossier(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const domains = raw.domains && typeof raw.domains === 'object' ? raw.domains : {};
  const gateReport = raw.gateReport && typeof raw.gateReport === 'object' ? raw.gateReport : null;
  const notChecked = [];
  for (const item of [...(Array.isArray(raw.notChecked) ? raw.notChecked : []), ...(gateReport && Array.isArray(gateReport.notChecked) ? gateReport.notChecked : [])]) {
    if (typeof item === 'string') notChecked.push({ domain: 'coverage', reason: item });
    else if (item && typeof item === 'object') notChecked.push({ domain: String(item.domain || item.path || 'coverage'), reason: String(item.reason || 'not checked') });
  }

  const astDomain = extractDomainCollection(raw.findings !== undefined ? raw.findings : (gateReport ? gateReport.findings : undefined), 'findings', domains.astSecurity, 'astSecurity', notChecked);
  const licenseDomain = extractDomainCollection(raw.licenseRisks !== undefined ? raw.licenseRisks : raw.licenses, 'risks', domains.licenseCompliance, 'licenseCompliance', notChecked);
  const cveDomain = extractDomainCollection(raw.reachableAdvisories !== undefined ? raw.reachableAdvisories : raw.advisories, 'advisories', domains.reachableCves, 'reachableCves', notChecked);

  let secretStatus = astDomain.status;
  if (isNotCheckedToken(domains.secretHygiene) || isNotCheckedToken(raw.secretHygiene)) {
    secretStatus = 'NOT CHECKED';
    notChecked.push({ domain: 'secretHygiene', reason: String((raw.secretHygiene && raw.secretHygiene.reason) || 'secretHygiene verification was not executed') });
  }
  const allFindings = [...astDomain.items, ...(raw.secretHygiene && Array.isArray(raw.secretHygiene.findings) ? raw.secretHygiene.findings : [])];

  const aibomRaw = raw.aibom !== undefined ? raw.aibom : (raw.aibomSummary !== undefined ? raw.aibomSummary : raw.aiFootprint);
  let aiStatus = 'NOT RECORDED';
  if (isNotCheckedToken(domains.aiFootprint) || isNotCheckedToken(aibomRaw)) {
    aiStatus = 'NOT CHECKED';
    notChecked.push({ domain: 'aiFootprint', reason: String((aibomRaw && aibomRaw.reason) || 'aiFootprint inventory was not executed') });
  } else if (aibomRaw && typeof aibomRaw === 'object') {
    aiStatus = 'CHECKED';
  }

  const hasNotChecked = notChecked.length > 0 || Boolean(gateReport && isNotCheckedToken(gateReport.verdict));
  const remediation = estimateRemediationEffort(allFindings, licenseDomain.items, cveDomain.items, { hasNotChecked });
  const cFindings = allFindings.map(classifyFinding);
  const cLicenses = licenseDomain.items.map(classifyLicenseRisk);
  const cAdvisories = cveDomain.items.map(classifyReachableAdvisory);
  const reachableOnly = cAdvisories.filter((a) => a.reachable);
  const strongCopyleft = cLicenses.filter((r) => r.classification === 'strong-copyleft');
  const weakCopyleft = cLicenses.filter((r) => r.classification === 'weak-copyleft');
  const secretItems = cFindings.filter((f) => f.category === 'secretsHygiene');
  const astItems = cFindings.filter((f) => f.category !== 'secretsHygiene');

  let verdict = 'PASSED';
  if (remediation.dealBlockersCount > 0 || (gateReport && gateReport.verdict === 'BLOCKED')) verdict = 'BLOCKED';
  else if (hasNotChecked) verdict = 'NOT CHECKED';
  else if (remediation.totalHoursMax > 0 || cFindings.length > 0 || weakCopyleft.length > 0 || reachableOnly.length > 0) verdict = 'ADVISORY';

  const dStatus = (base, blockers, count) => (base === 'NOT CHECKED' ? 'NOT CHECKED' : (blockers > 0 ? 'BLOCKED' : (count > 0 ? 'ADVISORY' : 'PASSED')));
  const provenance = extractProvenance(raw, verdict);

  return {
    schemaVersion: DOSSIER_SCHEMA_VERSION,
    generatedAt: raw.generatedAt ? String(raw.generatedAt) : null,
    verdict,
    readinessGrade: remediation.readinessGrade,
    dealBlockersCount: remediation.dealBlockersCount,
    remediation,
    scorecard: {
      criticalAstVulnerabilities: { status: dStatus(astDomain.status, astItems.filter((f) => f.isDealBlocker).length, astItems.length), count: astItems.length, blockingCount: astItems.filter((f) => f.isDealBlocker).length, items: astItems },
      transitiveLicenseContamination: { status: dStatus(licenseDomain.status, strongCopyleft.length, strongCopyleft.length + weakCopyleft.length), count: strongCopyleft.length + weakCopyleft.length, strongCopyleftCount: strongCopyleft.length, weakCopyleftCount: weakCopyleft.length, items: cLicenses.filter((r) => r.classification !== 'permissive') },
      reachableCves: { status: dStatus(cveDomain.status, reachableOnly.filter((a) => a.isDealBlocker).length, reachableOnly.length), count: reachableOnly.length, criticalHighCount: reachableOnly.filter((a) => a.severity === 'critical' || a.severity === 'high').length, items: reachableOnly },
      aiDependencyFootprint: { status: aiStatus, totalComponents: Number(aibomRaw && aibomRaw.totalComponents) || 0, aiPackages: Number(aibomRaw && aibomRaw.aiPackages) || 0, modelReferences: Number(aibomRaw && aibomRaw.modelReferences) || 0, mcpServers: Number(aibomRaw && aibomRaw.mcpServers) || 0, agentInstructions: Number(aibomRaw && aibomRaw.agentInstructions) || 0 },
      secretHygiene: { status: dStatus(secretStatus, secretItems.filter((f) => f.isDealBlocker).length, secretItems.length), count: secretItems.length, exposedSecretsCount: secretItems.filter((f) => f.isDealBlocker).length, items: secretItems },
      estimatedRemediationHours: { min: remediation.totalHoursMin, max: remediation.totalHoursMax, label: `${remediation.totalHoursMin}-${remediation.totalHoursMax} hrs` },
      coverageHonesty: { complete: notChecked.length === 0, notCheckedCount: notChecked.length, notChecked },
    },
    provenance,
    actionPlan: buildActionPlan(cFindings, cLicenses, cAdvisories),
  };
}

const ensureDossier = (d) => (d && d.schemaVersion === DOSSIER_SCHEMA_VERSION ? d : buildExecutiveDossier(d));

function scorecardSummaryRows(d) {
  const sc = d.scorecard;
  return [
    ['Critical AST Vulnerabilities', sc.criticalAstVulnerabilities.status, `${sc.criticalAstVulnerabilities.blockingCount} blocking / ${sc.criticalAstVulnerabilities.count} total`],
    ['Transitive License Contamination', sc.transitiveLicenseContamination.status, `${sc.transitiveLicenseContamination.strongCopyleftCount} strong-copyleft, ${sc.transitiveLicenseContamination.weakCopyleftCount} weak-copyleft`],
    ['Reachable CVEs', sc.reachableCves.status, `${sc.reachableCves.count} reachable (${sc.reachableCves.criticalHighCount} critical/high)`],
    ['AI-Dependency Footprint', sc.aiDependencyFootprint.status, `${sc.aiDependencyFootprint.totalComponents} components (${sc.aiDependencyFootprint.aiPackages} AI packages, ${sc.aiDependencyFootprint.mcpServers} MCP servers)`],
    ['Secret Hygiene', sc.secretHygiene.status, `${sc.secretHygiene.exposedSecretsCount} exposed secret blocker(s)`],
    ['Estimated Remediation Effort', d.remediation.riskBand, sc.estimatedRemediationHours.label],
  ];
}

function renderDossierMarkdown(dossierOrInput) {
  const d = ensureDossier(dossierOrInput);
  const sc = d.scorecard;
  const p = d.provenance;
  const lines = [
    `# Executive Technical Due-Diligence Dossier — ${d.verdict}`, '',
    `- **Repository:** \`${p.repository}\``, `- **Commit SHA:** \`${p.commitSha}\``,
    `- **Overall Verdict:** \`${d.verdict}\``, `- **Readiness Grade:** \`${d.readinessGrade}\``,
    `- **Deal Blockers:** ${d.dealBlockersCount}`,
    `- **Estimated Remediation Effort:** ${sc.estimatedRemediationHours.label} (Risk Band: \`${d.remediation.riskBand}\`)`, '',
    '## Executive Readiness Scorecard', '', '| Diligence Domain | Status | Summary |', '| --- | --- | --- |',
    ...scorecardSummaryRows(d).map(([name, status, detail]) => `| ${name} | \`${status}\` | ${escapeMdCell(detail)} |`), '',
    '## Remediation Effort Breakdown', '', '| Category | Items | Deal Blockers | Est. Hours | Risk Band |', '| --- | --- | --- | --- | --- |',
    ...Object.values(d.remediation.breakdownByCategory).map((b) => `| ${escapeMdCell(b.label)} | ${b.count} | ${b.dealBlockers} | ${b.hoursMin}-${b.hoursMax} hrs | \`${b.riskBand}\` |`), '',
  ];
  if (sc.transitiveLicenseContamination.items.length > 0) {
    lines.push('## Transitive License Contamination Paths', '',
      ...sc.transitiveLicenseContamination.items.map((r) => `- **${escapeMdCell(r.package)}@${escapeMdCell(r.version)}** (\`${escapeMdCell(r.license)}\`, ${r.classification}): \`${escapeMdCell(r.hopPath.join(' -> '))}\``), '');
  }
  lines.push('## Coverage Honesty', '', ...(sc.coverageHonesty.complete
    ? ['All requested diligence domains were verified (0 `NOT CHECKED` domains or paths).', '']
    : ['Verification coverage is incomplete. The following items are explicitly marked `NOT CHECKED`:', '',
      ...sc.coverageHonesty.notChecked.map((nc) => `- \`${escapeMdCell(nc.domain)}\` — ${escapeMdCell(nc.reason)}`), '']));
  lines.push('## Prioritized Action Plan', '');
  if (d.actionPlan.length === 0) {
    lines.push(sc.coverageHonesty.complete ? 'No remediation actions required.' : 'Complete the `NOT CHECKED` diligence domains above before issuing clearance.', '');
  } else {
    for (const a of d.actionPlan) {
      lines.push(`### ${a.rank}. [${a.priority}${a.isDealBlocker ? ' — Deal Blocker' : ''}] ${a.title}`,
        `- **Target:** \`${a.target}\``, `- **Estimated Effort:** ${a.effortHours.min}-${a.effortHours.max} hrs`,
        `- **Impact:** ${a.impact}`, ...a.remediationSteps.map((s) => `- **Step:** ${s}`), '');
    }
  }
  lines.push('## Cryptographic Provenance & Offline Verification', '',
    `- **Commit SHA:** \`${p.commitSha}\``, `- **CycloneDX ${p.cyclonedxSpecVersion} BOM Ref:** \`${p.cyclonedxBomRef}\``,
    `- **Attestation Format:** ${p.attestationFormat}`, `- **Signing Key ID (Ed25519):** \`${p.keyId}\``, '',
    '```bash', p.verifyCommand, '```', '');
  return lines.join('\n');
}

function renderDossierHtml(dossierOrInput) {
  const d = ensureDossier(dossierOrInput);
  const sc = d.scorecard;
  const p = d.provenance;
  const vCls = d.verdict === 'PASSED' ? 'v-passed' : (d.verdict === 'BLOCKED' ? 'v-blocked' : (d.verdict === 'ADVISORY' ? 'v-advisory' : 'v-not-checked'));
  const scoreRows = scorecardSummaryRows(d).map(([n, s, det]) => `<tr><td>${escapeHtml(n)}</td><td><code>${escapeHtml(s)}</code></td><td>${escapeHtml(det)}</td></tr>`).join('\n');
  const effortRows = Object.values(d.remediation.breakdownByCategory).map((b) => `<tr><td>${escapeHtml(b.label)}</td><td>${b.count}</td><td>${b.dealBlockers}</td><td>${b.hoursMin}-${b.hoursMax} hrs</td><td><code>${escapeHtml(b.riskBand)}</code></td></tr>`).join('\n');
  const licenseHtml = sc.transitiveLicenseContamination.items.length === 0 ? ''
    : `<section><h2>Transitive License Contamination Paths</h2><ul>${sc.transitiveLicenseContamination.items.map((r) => `<li><strong>${escapeHtml(`${r.package}@${r.version}`)}</strong> (<code>${escapeHtml(r.license)}</code>, ${escapeHtml(r.classification)}): <code>${escapeHtml(r.hopPath.join(' -> '))}</code></li>`).join('')}</ul></section>`;
  const coverageHtml = sc.coverageHonesty.complete
    ? '<p class="muted">All requested diligence domains were verified (0 <code>NOT CHECKED</code> domains or paths).</p>'
    : `<div class="callout"><strong>Incomplete Coverage (NOT CHECKED):</strong><ul>${sc.coverageHonesty.notChecked.map((nc) => `<li><code>${escapeHtml(nc.domain)}</code> &mdash; ${escapeHtml(nc.reason)}</li>`).join('')}</ul></div>`;
  const actionsHtml = d.actionPlan.length === 0
    ? `<p class="muted">${sc.coverageHonesty.complete ? 'No remediation actions required.' : 'Complete all NOT CHECKED domains before issuing clearance.'}</p>`
    : d.actionPlan.map((a) => `<article class="card ${a.isDealBlocker ? 'card-blocker' : 'card-adv'}"><h3>${a.rank}. <span class="tag">${escapeHtml(a.priority)}</span>${a.isDealBlocker ? '<span class="tag">Deal Blocker</span>' : ''}${escapeHtml(a.title)}</h3><p><strong>Target:</strong> <code>${escapeHtml(a.target)}</code> &middot; <strong>Effort:</strong> ${a.effortHours.min}-${a.effortHours.max} hrs</p><p><strong>Impact:</strong> ${escapeHtml(a.impact)}</p><ul>${a.remediationSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul></article>`).join('\n');

  return [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP_CONTENT}">`,
    `<title>Executive Due-Diligence Dossier - ${escapeHtml(p.repository)} (${escapeHtml(d.verdict)})</title>`,
    `<style>${DOSSIER_STYLES}</style></head><body>`,
    `<header><div class="badges"><span class="badge ${vCls}">${escapeHtml(d.verdict)}</span><span class="badge grade">Grade: ${escapeHtml(d.readinessGrade)}</span></div><h1>Executive Technical Due-Diligence Dossier</h1><p class="muted">Repository: <code>${escapeHtml(p.repository)}</code> &middot; Commit: <code>${escapeHtml(p.commitSha)}</code></p><div class="kpis"><div class="kpi"><span class="kpi-label">Verdict</span><span class="kpi-val">${escapeHtml(d.verdict)}</span></div><div class="kpi"><span class="kpi-label">Readiness Grade</span><span class="kpi-val">${escapeHtml(d.readinessGrade)}</span></div><div class="kpi"><span class="kpi-label">Deal Blockers</span><span class="kpi-val">${d.dealBlockersCount}</span></div><div class="kpi"><span class="kpi-label">Est. Remediation</span><span class="kpi-val">${escapeHtml(sc.estimatedRemediationHours.label)}</span></div></div></header>`,
    `<section><h2>Executive Readiness Scorecard</h2><table><thead><tr><th>Diligence Domain</th><th>Status</th><th>Summary</th></tr></thead><tbody>${scoreRows}</tbody></table></section>`,
    `<section><h2>Remediation Effort Breakdown</h2><table><thead><tr><th>Category</th><th>Items</th><th>Deal Blockers</th><th>Est. Hours</th><th>Risk Band</th></tr></thead><tbody>${effortRows}</tbody></table></section>`,
    licenseHtml,
    `<section><h2>Coverage Honesty</h2>${coverageHtml}</section>`,
    `<section><h2>Prioritized Action Plan</h2>${actionsHtml}</section>`,
    `<section><h2>Cryptographic Provenance &amp; Offline Verification</h2><dl class="meta"><dt>Commit SHA</dt><dd><code>${escapeHtml(p.commitSha)}</code></dd><dt>CycloneDX ${escapeHtml(p.cyclonedxSpecVersion)} BOM Ref</dt><dd><code>${escapeHtml(p.cyclonedxBomRef)}</code></dd><dt>Attestation Format</dt><dd>${escapeHtml(p.attestationFormat)}</dd><dt>Signing Key ID (Ed25519)</dt><dd><code>${escapeHtml(p.keyId)}</code></dd></dl><p><strong>Offline DSSE Verification Command:</strong></p><pre><code>${escapeHtml(p.verifyCommand)}</code></pre></section>`,
    '</body></html>', '',
  ].join('\n');
}

module.exports = { estimateRemediationEffort, buildExecutiveDossier, renderDossierMarkdown, renderDossierHtml };
