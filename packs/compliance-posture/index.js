'use strict';

/**
 * Universal Compliance & Security Posture Audit Pack (`packs/compliance-posture`).
 *
 * Strictly zero-egress plugin pack wrapping GateTest's Wave 25 universal compliance
 * engines (`web-posture-auditor`, `staging-integrity-verifier`, `compliance-engagement`,
 * and `compliance-correlator`) through CoreContext primitives only.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup, excludeSoc2 } = require('../../src/core/report-renderer');

const PACK_ID = 'compliance-posture';
const PACK_VERSION = '1.0.0';
const DISCOVERY_EXTS = ['.json', '.php', '.sarif', '.pem'];
const ROE_PUBKEY_NAMES = new Set(['roe-public.pem', 'roe-public-key.pem', 'roe.pub.pem']);

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (relPath) => path.basename(String(relPath || '')).toLowerCase();
const emptyDomains = () => ({
  webPosture: 'NOT CHECKED', stagingIntegrity: 'NOT CHECKED', roeAuthorization: 'NOT CHECKED', externalSarif: 'NOT CHECKED',
});

function parseJsonSafe(content, relPath, domain, notChecked) {
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') {
      notChecked.push({ path: relPath, domain, reason: 'JSON artifact must be an object' });
      return null;
    }
    return parsed;
  } catch (err) {
    notChecked.push({ path: relPath, domain, reason: `Invalid JSON: ${err.message}` });
    return null;
  }
}

function makeFinding(fields) {
  const blocking = fields.blocking === true;
  return {
    ruleId: fields.ruleId,
    prover: fields.prover || PACK_ID,
    file: fields.file || 'compliance-posture.json',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1,
    message: fields.message,
    suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory',
    severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(fields.extra || {}),
  };
}

function classifyArtifacts(files) {
  const buckets = { postureSnapshots: [], wpConfigs: [], roeDsseFiles: [], roePlainFiles: [], roePubKeys: [], sarifFiles: [] };
  for (const file of files) {
    const name = baseLower(file.relPath);
    if (name === 'posture-snapshot.json' || name.endsWith('.posture-snapshot.json')) buckets.postureSnapshots.push(file);
    else if (name === 'wp-config.php') buckets.wpConfigs.push(file);
    else if (name === 'roe-manifest.dsse.json') buckets.roeDsseFiles.push(file);
    else if (name === 'roe-manifest.json') buckets.roePlainFiles.push(file);
    else if (ROE_PUBKEY_NAMES.has(name)) buckets.roePubKeys.push(file);
    else if ((name.endsWith('.sarif') || name.endsWith('.sarif.json')) && name !== 'report.sarif.json') buckets.sarifFiles.push(file);
  }
  return buckets;
}

function evaluatePostureDomain(ctx, snapshotFiles, timestamp, notChecked) {
  if (snapshotFiles.length === 0) return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  const postureMod = loadCore(ctx, 'web-posture-auditor');
  if (!postureMod || typeof postureMod.evaluateWebPosture !== 'function') {
    notChecked.push({ path: snapshotFiles[0].relPath, domain: 'webPosture', reason: 'web-posture-auditor core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  }

  const findings = [];
  const correlatorInput = [];
  let evaluated = 0;

  for (const file of snapshotFiles) {
    const snap = parseJsonSafe(file.content, file.relPath, 'webPosture', notChecked);
    if (!snap) continue;
    const res = postureMod.evaluateWebPosture(snap, {
      mode: 'offline-snapshot', ownershipVerified: snap.ownershipVerified !== false, now: timestamp || snap.now,
    });
    if (res.verdict === 'NOT CHECKED') {
      notChecked.push({ path: file.relPath, domain: 'webPosture', reason: res.reason || 'posture snapshot had no evaluable domains' });
      continue;
    }
    evaluated += 1;
    for (const hit of res.findings || []) {
      const blocking = hit.severity === 'BLOCKED';
      const ruleId = hit.domain === 'artifacts' ? 'posture-exposed-sensitive-artifact' : 'posture-missing-security-headers';
      const message = `${hit.title}: ${hit.detail}`;
      findings.push(makeFinding({
        ruleId, prover: 'web-posture-auditor', file: file.relPath, line: 1, blocking,
        basis: blocking ? 'web-posture-proven' : 'web-posture-advisory', message, suggestion: hit.remediation,
        extra: { originalRuleId: hit.ruleId, postureDomain: hit.domain, controls: hit.controls },
      }));
      correlatorInput.push({
        ruleId: hit.ruleId, file: file.relPath, line: 1,
        severity: blocking ? 'high' : 'low', standing: hit.severity, message, tool: 'web-posture-auditor',
      });
    }
  }

  const hasBlock = findings.some((f) => f.decision.effect === 'block');
  const status = hasBlock ? 'BLOCKED' : (evaluated === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED'));
  return { status, findings, correlatorInput, evaluated };
}

function evaluateWpConfigDomain(ctx, wpFiles, opts, notChecked) {
  if (wpFiles.length === 0) return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  const stagingMod = loadCore(ctx, 'staging-integrity-verifier');
  if (!stagingMod || typeof stagingMod.auditWpConfigHardening !== 'function') {
    notChecked.push({ path: wpFiles[0].relPath, domain: 'stagingIntegrity', reason: 'staging-integrity-verifier core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  }

  const findings = [];
  const correlatorInput = [];
  let evaluated = 0;

  for (const file of wpFiles) {
    const res = stagingMod.auditWpConfigHardening(file.content, { strict: opts.strictWpConfig === true });
    if (res.status === 'NOT CHECKED') {
      notChecked.push({ path: file.relPath, domain: 'stagingIntegrity', reason: res.reason || 'wp-config.php could not be tokenized' });
      continue;
    }
    evaluated += 1;
    for (const hit of res.findings || []) {
      const blocking = hit.status === 'BLOCKED';
      findings.push(makeFinding({
        ruleId: 'staging-wp-config-hardening-gap', prover: 'staging-integrity-verifier', file: file.relPath,
        line: hit.line || 1, blocking, basis: blocking ? 'wp-config-ast-proven' : 'wp-config-ast-advisory',
        message: hit.message,
        suggestion: 'Disable WP_DEBUG_DISPLAY, enforce DISALLOW_FILE_EDIT and FORCE_SSL_ADMIN, set a non-default table prefix, and rotate all keys/salts.',
        extra: { originalRuleId: hit.ruleId, constant: hit.constant || null },
      }));
      correlatorInput.push({
        ruleId: hit.ruleId, file: file.relPath, line: hit.line || 1,
        severity: blocking ? 'high' : 'medium', standing: hit.status, message: hit.message, tool: 'staging-integrity-verifier',
      });
    }
  }

  const hasBlock = findings.some((f) => f.decision.effect === 'block');
  const status = hasBlock ? 'BLOCKED' : (evaluated === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED'));
  return { status, findings, correlatorInput, evaluated };
}

function evaluateRoeDomain(ctx, buckets, opts, timestamp, notChecked) {
  const engagementMod = loadCore(ctx, 'compliance-engagement');
  if (!engagementMod || typeof engagementMod.verifyEngagementScope !== 'function') {
    notChecked.push({ path: 'roe-manifest.dsse.json', domain: 'roeAuthorization', reason: 'compliance-engagement core module unavailable' });
    return { status: 'NOT CHECKED', evidence: { status: 'NOT CHECKED', detail: 'compliance-engagement unavailable' }, findings: [], verifiedScope: null };
  }

  const pubKeyPem = (typeof ctx.roePublicKeyPem === 'string' && ctx.roePublicKeyPem.includes('BEGIN') && ctx.roePublicKeyPem)
    || (typeof opts.roePublicKeyPem === 'string' && opts.roePublicKeyPem.includes('BEGIN') && opts.roePublicKeyPem)
    || (buckets.roePubKeys[0] ? buckets.roePubKeys[0].content : null);

  if (buckets.roeDsseFiles.length > 0) {
    const roeFile = buckets.roeDsseFiles[0];
    const envelope = parseJsonSafe(roeFile.content, roeFile.relPath, 'roeAuthorization', notChecked);
    if (!envelope) return { status: 'NOT CHECKED', evidence: { status: 'NOT CHECKED', detail: 'Malformed roe-manifest.dsse.json' }, findings: [], verifiedScope: null };
    const verifyRes = engagementMod.verifyEngagementScope(envelope, pubKeyPem, timestamp ? { nowIso: timestamp } : {});
    if (verifyRes.ok) return { status: 'PASSED', evidence: { status: 'PASSED', detail: verifyRes.reason }, findings: [], verifiedScope: verifyRes };
    const status = verifyRes.status === 'NOT CHECKED' ? 'NOT CHECKED' : 'ADVISORY';
    return {
      status,
      evidence: { status: verifyRes.status === 'NOT CHECKED' ? 'NOT CHECKED' : 'BLOCKED', detail: verifyRes.reason },
      findings: [makeFinding({
        ruleId: 'roe-scope-authorization-missing', prover: 'compliance-engagement', file: roeFile.relPath,
        blocking: false, basis: 'roe-verification-failed',
        message: `Signed RoE scope authorization could not be verified: ${verifyRes.reason}`,
        suggestion: 'Provide a valid, active Ed25519 DSSE-signed roe-manifest.dsse.json paired with its trusted Ed25519 public key.',
      })],
      verifiedScope: null,
    };
  }

  if (buckets.roePlainFiles.length > 0) {
    const roeFile = buckets.roePlainFiles[0];
    const parsed = parseJsonSafe(roeFile.content, roeFile.relPath, 'roeAuthorization', notChecked);
    if (!parsed) return { status: 'NOT CHECKED', evidence: { status: 'NOT CHECKED', detail: 'Malformed roe-manifest.json' }, findings: [], verifiedScope: null };
    let detail = 'Unsigned RoE manifest present; Ed25519 DSSE signature is required';
    try {
      const scope = engagementMod.createEngagementScope(parsed);
      detail = `RoE manifest "${scope.engagementId}" is unsigned; sign with Ed25519 DSSE`;
    } catch (err) {
      detail = `Invalid unsigned RoE manifest: ${err.message}`;
    }
    return {
      status: 'ADVISORY',
      evidence: { status: 'ADVISORY', detail },
      findings: [makeFinding({
        ruleId: 'roe-scope-authorization-missing', prover: 'compliance-engagement', file: roeFile.relPath,
        blocking: false, basis: 'roe-unsigned', message: detail,
        suggestion: 'Sign roe-manifest.json into roe-manifest.dsse.json using an authorized Ed25519 key.',
      })],
      verifiedScope: null,
    };
  }

  return {
    status: 'ADVISORY',
    evidence: { status: 'NOT CHECKED', detail: 'No Rules-of-Engagement manifest found' },
    findings: [makeFinding({
      ruleId: 'roe-scope-authorization-missing', prover: 'compliance-engagement', file: 'roe-manifest.dsse.json',
      blocking: false, basis: 'roe-missing',
      message: 'No signed Rules-of-Engagement scope authorization manifest (roe-manifest.dsse.json) found.',
      suggestion: 'Create and sign an Ed25519 DSSE roe-manifest.dsse.json documenting authorized targets, defensive modes, and active window.',
    })],
    verifiedScope: null,
  };
}

function evaluateCorrelationDomain(ctx, sarifFiles, postureInput, wpInput, repoName, timestamp, notChecked) {
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  if (!correlatorMod || typeof correlatorMod.correlateComplianceFindings !== 'function') {
    notChecked.push({ path: '.', domain: 'externalSarif', reason: 'compliance-correlator core module unavailable' });
    return { sarifStatus: 'NOT CHECKED', findings: [], correlated: null, evaluatedSarif: 0 };
  }

  const externalSarifDocs = [];
  for (const file of sarifFiles) {
    const parsed = parseJsonSafe(file.content, file.relPath, 'externalSarif', notChecked);
    if (parsed) externalSarifDocs.push({ doc: parsed, sourceLabel: file.relPath });
  }

  const sources = {};
  if (wpInput.length > 0) sources.gatetestFindings = wpInput;
  if (postureInput.length > 0) sources.postureFindings = postureInput;
  if (externalSarifDocs.length > 0) sources.externalSarifDocs = externalSarifDocs;

  const correlated = Object.keys(sources).length > 0
    ? correlatorMod.correlateComplianceFindings(sources, { subject: repoName, generatedAt: timestamp || undefined })
    : null;

  for (const nc of (correlated && correlated.notChecked) || []) {
    notChecked.push({ path: nc.source || 'external-findings.sarif', domain: 'externalSarif', reason: nc.reason || 'invalid SARIF input' });
  }

  const sarifFindings = [];
  for (const f of (correlated && correlated.findings) || []) {
    if (!Array.isArray(f.sourceTypes) || !f.sourceTypes.includes('external-sarif')) continue;
    const blocking = f.standing === 'BLOCKED';
    const corrTag = f.corroborated ? ` [corroborated by ${f.corroboratedBy.join(', ')}]` : '';
    sarifFindings.push(makeFinding({
      ruleId: 'external-sarif-critical-finding', prover: 'compliance-correlator',
      file: f.file || f.source || 'external-findings.sarif', line: Number.isInteger(f.line) && f.line >= 1 ? f.line : 1,
      blocking, basis: blocking ? 'sarif-correlated-proven' : 'sarif-correlated-advisory',
      message: `[${f.severity.toUpperCase()}] (${f.tool} / ${f.ruleId}) ${f.message}${corrTag}`,
      suggestion: f.remediation || 'Remediate the reported external security finding and re-run verification to confirm closure.',
      extra: {
        originalRuleId: f.ruleId, cwe: f.cwe || null, fingerprint: f.fingerprint,
        severityLevel: f.severity, corroborated: f.corroborated, corroboratedBy: f.corroboratedBy,
      },
    }));
  }

  const evaluatedSarif = correlated
    ? (correlated.sourcesIngested || []).filter((s) => s.sourceType === 'external-sarif').length
    : 0;
  const hasBlock = sarifFindings.some((f) => f.decision.effect === 'block');
  const sarifStatus = evaluatedSarif === 0 ? 'NOT CHECKED' : (hasBlock ? 'BLOCKED' : (sarifFindings.length > 0 ? 'ADVISORY' : 'PASSED'));
  return { sarifStatus, findings: sarifFindings, correlated, evaluatedSarif };
}

function buildScorecardAndFrameworkGaps(ctx, params) {
  const engagementMod = loadCore(ctx, 'compliance-engagement');
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  const evidence = {
    staticAudit: params.sarifStatus === 'NOT CHECKED'
      ? (params.wpStatus !== 'NOT CHECKED' ? { status: params.wpStatus, detail: 'Evaluated via wp-config hardening audit' } : undefined)
      : { status: params.sarifStatus, detail: `${params.evaluatedSarif} SARIF report(s) correlated` },
    webPosture: params.postureStatus === 'NOT CHECKED' ? undefined : { status: params.postureStatus, detail: `${params.postureEvaluated} snapshot(s) audited` },
    stagingIntegrity: params.wpStatus === 'NOT CHECKED' ? undefined : { status: params.wpStatus, detail: `${params.wpEvaluated} wp-config.php file(s) audited` },
    sbomVex: undefined,
    attestationsVerified: params.roeStatus === 'PASSED' ? { status: 'PASSED', detail: 'Signed Ed25519 DSSE RoE envelope verified' } : undefined,
    roeVerified: params.roeEvidence,
  };

  const dossier = engagementMod && typeof engagementMod.buildComplianceReadinessDossier === 'function'
    ? engagementMod.buildComplianceReadinessDossier(evidence, { verifiedScope: params.verifiedScope, generatedAt: params.timestamp || undefined })
    : null;

  const frameworkFindings = [];
  const frameworkMatrix = [];
  for (const fw of excludeSoc2(dossier && dossier.frameworks)) {
    const blockedControls = fw.controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
    const advisoryControls = fw.controls.filter((c) => c.status === 'ADVISORY').map((c) => c.controlId);
    frameworkMatrix.push({ id: fw.id, name: fw.name, status: fw.status, blockedControls, advisoryControls, summary: fw.summary, controls: fw.controls });
    const impacted = [...blockedControls, ...advisoryControls];
    const rollup = impacted.length > 0 ? buildRollup({
      ruleId: 'compliance-framework-gap', prover: 'compliance-engagement', basis: 'compliance-control-mapping',
      message: `${fw.id} (${fw.name}) has control gap(s): ${impacted.join(', ')}`,
      suggestion: `Remediate underlying posture, staging, or SARIF findings mapped to ${fw.id} controls (${impacted.join(', ')}).`,
      extra: { frameworkId: fw.id, blockedControls, advisoryControls },
    }, params.findings) : null;
    if (rollup) frameworkFindings.push(rollup);
  }

  const readinessMd = dossier && engagementMod && typeof engagementMod.renderComplianceReadinessMarkdown === 'function'
    ? engagementMod.renderComplianceReadinessMarkdown({ ...dossier, frameworks: excludeSoc2(dossier.frameworks) }) : '';
  const correlatedMd = params.correlated && correlatorMod && typeof correlatorMod.renderCorrelatedMarkdown === 'function'
    ? correlatorMod.renderCorrelatedMarkdown(params.correlated) : '';
  return { dossier, frameworkFindings, frameworkMatrix, readinessMd, correlatedMd };
}

function buildPlainHeadline(verdict, blockingCount, advisoryCount, notCheckedCount) {
  if (verdict === 'BLOCKED') return `Compliance posture blocked: ${blockingCount} proven security/compliance issue(s) require remediation.`;
  if (verdict === 'NOT CHECKED') return `Verification incomplete: ${notCheckedCount} required compliance evidence check(s) could not be completed.`;
  if (verdict === 'ADVISORY') return `Advisory review required: 0 blocking issues found, with ${advisoryCount} compliance advisory item(s).`;
  return 'All evaluated security posture, staging hardening, SARIF, and signed RoE checks passed with 0 blocking issues.';
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim())
      ? targetDirArg.trim()
      : (typeof ctx.targetDir === 'string' && ctx.targetDir.trim()
        ? ctx.targetDir.trim()
        : (typeof ctx.target === 'string' && ctx.target.trim() ? ctx.target.trim() : ''));
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };

    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [],
        notChecked: [{ path: '.', domain: 'compliancePosture', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }],
        domains: emptyDomains(), scorecard: null, complianceDossier: null, correlated: null, reports: {},
      };
    }

    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-system');
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const notChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { extensions: DISCOVERY_EXTS, notChecked });
    const buckets = classifyArtifacts(files);
    const totalArtifacts = buckets.postureSnapshots.length + buckets.wpConfigs.length
      + buckets.roeDsseFiles.length + buckets.roePlainFiles.length + buckets.sarifFiles.length;

    if (totalArtifacts === 0) {
      notChecked.push({ path: '.', domain: 'compliancePosture', reason: 'No compliance posture artifacts discovered in target directory' });
      const domains = emptyDomains();
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: files.length, findings: [], notChecked, domains,
        scorecard: {
          packId: PACK_ID, verdict: 'NOT CHECKED', overallReadiness: 'NOT CHECKED', frameworks: [], domains,
          audiences: {
            'plain-english': { headline: buildPlainHeadline('NOT CHECKED', 0, 0, notChecked.length), markdown: '' },
            auditor: { markdown: '', findingsDigest: null, corroboratedCount: 0, deduplicatedCount: 0, engagement: null },
          },
        },
        complianceDossier: null, correlated: null, reports: {},
      };
    }

    const posture = evaluatePostureDomain(ctx, buckets.postureSnapshots, timestamp, notChecked);
    const wp = evaluateWpConfigDomain(ctx, buckets.wpConfigs, opts, notChecked);
    const roe = evaluateRoeDomain(ctx, buckets, opts, timestamp, notChecked);
    const corr = evaluateCorrelationDomain(ctx, buckets.sarifFiles, posture.correlatorInput, wp.correlatorInput, repoName, timestamp, notChecked);
    const readiness = buildScorecardAndFrameworkGaps(ctx, {
      postureStatus: posture.status, postureEvaluated: posture.evaluated,
      wpStatus: wp.status, wpEvaluated: wp.evaluated,
      roeStatus: roe.status, roeEvidence: roe.evidence, verifiedScope: roe.verifiedScope,
      sarifStatus: corr.sarifStatus, evaluatedSarif: corr.evaluatedSarif,
      correlated: corr.correlated, timestamp, findings: [...posture.findings, ...wp.findings, ...roe.findings, ...corr.findings],
    });

    const findings = [
      ...posture.findings, ...wp.findings, ...roe.findings, ...corr.findings,
    ].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
    const domains = { webPosture: posture.status, stagingIntegrity: wp.status, roeAuthorization: roe.status, externalSarif: corr.sarifStatus };

    const plainHeadline = buildPlainHeadline(verdict, blockingCount, advisoryCount, notChecked.length);
    const plainIntro = [
      `# Compliance & Security Posture Summary — ${verdict}`, '', plainHeadline, '',
      `- **Web Posture:** \`${domains.webPosture}\` | **Staging Hardening:** \`${domains.stagingIntegrity}\``,
      `- **RoE Authorization:** \`${domains.roeAuthorization}\` | **External SARIF:** \`${domains.externalSarif}\``, '',
    ].join('\n');
    const scorecard = {
      packId: PACK_ID, verdict, overallReadiness: readiness.dossier ? readiness.dossier.overallStatus : verdict,
      audiences: {
        'plain-english': {
          headline: plainHeadline, markdown: `${plainIntro}${readiness.readinessMd}`,
          summary: { artifactsEvaluated: totalArtifacts, blockingIssues: blockingCount, advisoryNotes: advisoryCount, notCheckedCount: notChecked.length },
        },
        auditor: {
          markdown: [readiness.correlatedMd, readiness.readinessMd].filter(Boolean).join('\n\n'),
          findingsDigest: corr.correlated ? corr.correlated.findingsDigest : null,
          corroboratedCount: corr.correlated ? corr.correlated.summary.corroboratedCount : 0,
          deduplicatedCount: corr.correlated ? corr.correlated.summary.deduplicatedCount : 0,
          engagement: readiness.dossier ? readiness.dossier.engagement : null,
        },
      },
      frameworks: readiness.frameworkMatrix, domains,
    };

    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict,
      summary: {
        dir: targetDir, filesScanned: files.length, artifactsEvaluated: totalArtifacts,
        totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length,
      },
      findings, rollups: readiness.frameworkFindings, notChecked, domains, scorecard,
    };
    const reports = typeof ctx.renderReport === 'function'
      ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: opts.audience || 'dual' })
      : {};
    return { ...canonical, filesScanned: files.length, complianceDossier: readiness.dossier, correlated: corr.correlated, reports };
  },
});
