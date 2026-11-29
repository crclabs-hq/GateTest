'use strict';

/**
 * Sovereign OCI Container, AI Agent Zero-Egress & EU CRA Incident-Readiness Pack.
 * Zero-egress orchestration over GateTest core engines strictly via CoreContext.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');

const PACK_ID = 'sovereign-oci-agent-zero-trust';
const PACK_VERSION = '1.0.0';
const REPORT_FORMATS = ['md', 'html', 'json', 'sarif'];

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

// A rule blocks only with measured standing in website/app/data/rule-standing.json. None of this pack's rule ids has any,
// so every finding is advisory; add an id here only in the PR that adds its proven entry (pinned by the pack test).
const PROVEN_RULES = new Set();
// A core module's own BLOCKED verdict is not carried through unless one of this pack's findings actually blocks.
const demoteStatus = (status, findings) => (status === 'BLOCKED' && !findings.some((f) => f.decision.effect === 'block') ? 'ADVISORY' : status);

function makeFinding(fields) {
  const blocking = fields.blocking === true && PROVEN_RULES.has(fields.ruleId);
  return {
    ruleId: fields.ruleId,
    prover: fields.prover || PACK_ID,
    file: fields.file || 'sovereign-zero-trust.json',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1,
    message: fields.message,
    suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory',
    severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(fields.extra || {}),
  };
}

function resolveTargetDir(ctx, targetDirArg) {
  for (const cand of [targetDirArg, ctx.targetDir, ctx.target]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim();
  }
  return '';
}

function emptyNotCheckedResult(targetDir, domains, notChecked) {
  return {
    packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0,
    findings: [], notChecked,
    summary: { dir: targetDir, filesScanned: 0, ociFiles: 0, agentPolicyFiles: 0, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: notChecked.length },
    domains, artifacts: {}, reports: {},
  };
}

function auditOciDomain(ctx, targetDir, repoName, opts, notChecked) {
  const ociMod = loadCore(ctx, 'oci-hardening-attestor');
  if (!ociMod || typeof ociMod.auditOciBuildDir !== 'function') {
    notChecked.push({ path: '.', domain: 'ociHardening', reason: 'oci-hardening-attestor core module unavailable' });
    return { status: 'NOT CHECKED', evaluated: 0, filesInspected: 0, findings: [], correlatorInput: [], raw: null };
  }
  const res = ociMod.auditOciBuildDir(targetDir, {
    privateKeyPem: opts.privateKeyPem || undefined, issuedAt: opts.timestamp || undefined, subjectName: repoName,
  });
  for (const nc of res.notChecked || []) {
    notChecked.push({ path: nc.path || '.', domain: 'ociHardening', reason: nc.reason || 'unreadable OCI artifact' });
  }
  const filesInspected = (res.summary && res.summary.filesInspected) || 0;
  if (res.verdict === 'NOT CHECKED' || filesInspected === 0) {
    return { status: 'NOT CHECKED', evaluated: 0, filesInspected: 0, findings: [], correlatorInput: [], raw: res };
  }
  const findings = [];
  const correlatorInput = [];
  for (const hit of res.findings || []) {
    const blocking = hit.standing === 'BLOCKED' && PROVEN_RULES.has('sovereign-oci-hardening');
    const unpinned = hit.ruleId === 'oci:unpinned-base-image';
    findings.push(makeFinding({
      ruleId: 'sovereign-oci-hardening', prover: 'oci-hardening-attestor',
      file: hit.file || 'Dockerfile', line: hit.line || 1, blocking,
      basis: blocking ? 'oci-ast-proven' : 'oci-ast-advisory', message: hit.message,
      suggestion: unpinned ? 'Give the base image an explicit version tag instead of no tag or :latest (an @sha256 digest is stronger).'
        : (hit.suggestion || 'Run as a non-root USER, add .dockerignore, and disable privileged Compose flags.'),
      extra: { originalRuleId: hit.ruleId, cwe: hit.cwe || null, cis: hit.cis || null },
    }));
    correlatorInput.push({
      ruleId: hit.ruleId, file: hit.file || 'Dockerfile', line: hit.line || 1,
      severity: blocking ? 'high' : 'medium', standing: blocking ? hit.standing : 'ADVISORY', cwe: hit.cwe || null,
      message: hit.message, tool: 'oci-hardening-attestor',
    });
  }
  return { status: demoteStatus(res.verdict, findings), evaluated: 1, filesInspected, findings, correlatorInput, raw: res };
}

function auditAgentDomain(ctx, targetDir, opts, notChecked) {
  const agentMod = loadCore(ctx, 'agent-policy-verifier');
  if (!agentMod || typeof agentMod.auditAgentPolicyDir !== 'function') {
    notChecked.push({ path: '.', domain: 'agentZeroEgress', reason: 'agent-policy-verifier core module unavailable' });
    return { status: 'NOT CHECKED', evaluated: 0, filesInspected: 0, findings: [], correlatorInput: [], raw: null };
  }
  const res = agentMod.auditAgentPolicyDir(targetDir, {
    privateKeyPem: opts.privateKeyPem || undefined, issuedAt: opts.timestamp || undefined,
    files: Array.isArray(opts.agentPolicyFiles) ? opts.agentPolicyFiles : undefined,
  });
  for (const nc of res.notChecked || []) {
    notChecked.push({ path: nc.path || '.', domain: 'agentZeroEgress', reason: nc.reason || 'unreadable agent policy file' });
  }
  const filesInspected = Array.isArray(res.inspectedFiles) ? res.inspectedFiles.length : 0;
  if (filesInspected === 0 && (res.findings || []).length === 0) {
    return { status: 'NOT CHECKED', evaluated: 0, filesInspected: 0, findings: [], correlatorInput: [], raw: res };
  }
  const findings = [];
  const correlatorInput = [];
  for (const hit of res.findings || []) {
    const blocking = hit.severity === 'BLOCKED' && PROVEN_RULES.has('sovereign-agent-zero-egress');
    findings.push(makeFinding({
      ruleId: 'sovereign-agent-zero-egress', prover: 'agent-policy-verifier',
      file: hit.file || '.mcp.json', line: hit.line || 1, blocking,
      basis: blocking ? 'agent-policy-proven' : 'agent-policy-advisory', message: hit.message,
      suggestion: 'Pin MCP packages with exact semver or @sha256 digests, enforce HTTPS/local zero-egress endpoints, reference secrets via ${ENV_VAR}, and remove wildcard permissions.',
      extra: { originalRuleId: hit.ruleId, cwe: hit.cwe || null, keyPath: hit.keyPath || null },
    }));
    correlatorInput.push({
      ruleId: hit.ruleId, file: hit.file || '.mcp.json', line: hit.line || 1,
      severity: blocking ? 'high' : 'medium', standing: blocking ? 'BLOCKED' : 'ADVISORY', cwe: hit.cwe || null,
      message: hit.message, tool: 'agent-policy-verifier',
    });
  }
  return { status: demoteStatus(res.verdict, findings), evaluated: 1, filesInspected, findings, correlatorInput, raw: res };
}

function auditCraIncidentDomain(ctx, targetDir, opts, notChecked) {
  if (!isPlainObj(opts.craIncident)) return { status: 'NOT CHECKED', evaluated: 0, findings: [], raw: null };
  const craMod = loadCore(ctx, 'cra-incident-dossier');
  if (!craMod || typeof craMod.buildCraIncidentDossier !== 'function') {
    notChecked.push({ path: 'cra-article14-dossier.json', domain: 'craIncidentReadiness', reason: 'cra-incident-dossier core module unavailable' });
    return { status: 'NOT CHECKED', evaluated: 0, findings: [], raw: null };
  }
  const res = craMod.buildCraIncidentDossier(opts.craIncident, {
    baseDir: targetDir, generatedAt: opts.timestamp || undefined, privateKeyPem: opts.privateKeyPem || undefined,
  });
  const findings = [];
  if (res.verdict === 'NOT CHECKED') {
    notChecked.push({ path: 'cra-article14-dossier.json', domain: 'craIncidentReadiness', reason: `Missing required EU CRA Article 14 fields: ${res.missingFields.join(', ')}` });
    findings.push(makeFinding({
      ruleId: 'sovereign-compliance-gap', prover: 'cra-incident-dossier', file: 'cra-article14-dossier.json',
      blocking: false, basis: 'cra-article14-incomplete',
      message: `EU CRA Article 14 dossier incomplete; missing: ${res.missingFields.join(', ')}`,
      suggestion: 'Populate all statutory EU CRA Article 14 product, timeline, and mitigation fields before notification.',
      extra: { missingFields: res.missingFields, deadlines: res.deadlines },
    }));
  } else if (res.verdict === 'ADVISORY') {
    findings.push(makeFinding({
      ruleId: 'sovereign-compliance-gap', prover: 'cra-incident-dossier', file: 'cra-article14-dossier.json',
      blocking: false, basis: 'cra-article14-advisory',
      message: `EU CRA Article 14 readiness advisory: ${res.advisoryNotes.join(' ')}`,
      suggestion: 'Attach SBOM/VEX/SARIF evidence artifacts and cross-border impact notes for CSIRT/ENISA coordination.',
      extra: { advisoryNotes: res.advisoryNotes, deadlines: res.deadlines },
    }));
  }
  return { status: res.verdict, evaluated: 1, findings, raw: res };
}

function correlateAndMapFrameworks(ctx, params, notChecked) {
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  const engagementMod = loadCore(ctx, 'compliance-engagement');
  const sources = {};
  if (params.oci.evaluated > 0) sources.gatetestFindings = params.oci.correlatorInput;
  if (params.agent.evaluated > 0) sources.postureFindings = params.agent.correlatorInput;

  let correlated = null;
  let correlatedMarkdown = '';
  if (Object.keys(sources).length > 0) {
    if (correlatorMod && typeof correlatorMod.correlateComplianceFindings === 'function') {
      correlated = correlatorMod.correlateComplianceFindings(sources, { subject: params.repoName, generatedAt: params.timestamp || undefined });
      correlatedMarkdown = typeof correlatorMod.renderCorrelatedMarkdown === 'function' ? correlatorMod.renderCorrelatedMarkdown(correlated) : '';
    } else {
      notChecked.push({ path: '.', domain: 'complianceCorrelation', reason: 'compliance-correlator core module unavailable' });
    }
  }

  const hasSignedDsse = Boolean((params.oci.raw && params.oci.raw.dsse) || (params.agent.raw && params.agent.raw.dsse));
  const evidence = {
    staticAudit: params.oci.status === 'NOT CHECKED' ? undefined : { status: params.oci.status, detail: `${params.oci.filesInspected} OCI file(s) audited` },
    stagingIntegrity: params.agent.status === 'NOT CHECKED' ? undefined : { status: params.agent.status, detail: `${params.agent.filesInspected} agent policy file(s) audited` },
    attestationsVerified: hasSignedDsse ? { status: 'PASSED', detail: 'Ed25519 DSSE attestation generated' } : undefined,
  };
  const readinessDossier = engagementMod && typeof engagementMod.buildComplianceReadinessDossier === 'function'
    ? engagementMod.buildComplianceReadinessDossier(evidence, { generatedAt: params.timestamp || undefined }) : null;
  const readinessMarkdown = readinessDossier && typeof engagementMod.renderComplianceReadinessMarkdown === 'function'
    ? engagementMod.renderComplianceReadinessMarkdown(readinessDossier) : '';

  const frameworkFindings = [];
  const frameworks = [];
  for (const fw of (readinessDossier && readinessDossier.frameworks) || []) {
    const blockedControls = fw.controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
    const advisoryControls = fw.controls.filter((c) => c.status === 'ADVISORY').map((c) => c.controlId);
    frameworks.push({ id: fw.id, name: fw.name, status: fw.status, blockedControls, advisoryControls, summary: fw.summary });
    if (blockedControls.length > 0 || advisoryControls.length > 0) {
      const impacted = [...blockedControls, ...advisoryControls];
      frameworkFindings.push(makeFinding({
        ruleId: 'sovereign-compliance-gap', prover: 'compliance-correlator', file: 'compliance-readiness.json',
        blocking: false, basis: 'framework-control-mapping',
        message: `${fw.id} (${fw.name}) impacted control(s): ${impacted.join(', ')}`,
        suggestion: `Remediate underlying OCI hardening or AI agent zero-egress findings mapped to ${fw.id} (${impacted.join(', ')}).`,
        extra: { frameworkId: fw.id, blockedControls, advisoryControls },
      }));
    }
  }
  return { correlated, correlatedMarkdown, readinessDossier, readinessMarkdown, frameworks, frameworkFindings };
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = isPlainObj(context) ? context : {};
    const targetDir = resolveTargetDir(ctx, targetDirArg);
    const opts = {
      ...(isPlainObj(ctx.options) ? ctx.options : {}),
      ...(isPlainObj(optsArg) ? optsArg : {}),
      timestamp: (isPlainObj(optsArg) && optsArg.timestamp) || ctx.timestamp || null,
      privateKeyPem: (isPlainObj(optsArg) && optsArg.privateKeyPem) || ctx.privateKeyPem || null,
      craIncident: (isPlainObj(optsArg) && optsArg.craIncident) || ctx.craIncident || null,
    };
    const emptyDomains = { ociHardening: 'NOT CHECKED', agentZeroEgress: 'NOT CHECKED', craIncidentReadiness: 'NOT CHECKED' };
    if (!targetDir) return emptyNotCheckedResult('', emptyDomains, [{ path: '.', domain: 'sovereignZeroTrust', reason: 'Missing targetDir' }]);

    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'sovereign-target');
    const notChecked = [];
    const oci = auditOciDomain(ctx, targetDir, repoName, opts, notChecked);
    const agent = auditAgentDomain(ctx, targetDir, opts, notChecked);
    const cra = auditCraIncidentDomain(ctx, targetDir, opts, notChecked);
    const domains = { ociHardening: oci.status, agentZeroEgress: agent.status, craIncidentReadiness: cra.status };

    if (oci.evaluated + agent.evaluated + cra.evaluated === 0) {
      if (notChecked.length === 0) {
        notChecked.push({ path: '.', domain: 'sovereignZeroTrust', reason: 'No Dockerfile/Compose or AI agent/MCP policy configs found in target directory' });
      }
      return emptyNotCheckedResult(targetDir, domains, notChecked);
    }

    const corr = correlateAndMapFrameworks(ctx, { oci, agent, repoName, timestamp: opts.timestamp }, notChecked);
    const findings = [...oci.findings, ...agent.findings, ...cra.findings, ...corr.frameworkFindings]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
    const filesScanned = oci.filesInspected + agent.filesInspected;
    const summary = {
      dir: targetDir, filesScanned, ociFiles: oci.filesInspected, agentPolicyFiles: agent.filesInspected,
      totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length,
    };
    const artifacts = {
      ociAttestation: oci.raw ? { verdict: oci.raw.verdict, inventoryDigest: oci.raw.inventoryDigest, dsse: oci.raw.dsse, markdownReport: oci.raw.markdownReport } : null,
      agentPolicyAttestation: agent.raw ? { verdict: agent.raw.verdict, policyDigestSha256: agent.raw.policyDigestSha256, dsse: agent.raw.dsse, markdownSummary: agent.raw.markdownSummary } : null,
      craIncidentDossier: cra.raw,
      correlatedDossier: corr.correlated,
      correlatedMarkdown: corr.correlatedMarkdown,
      complianceReadiness: corr.readinessDossier,
      readinessMarkdown: corr.readinessMarkdown,
      frameworks: corr.frameworks,
    };
    const canonical = { packId: PACK_ID, packVersion: PACK_VERSION, verdict, filesScanned, summary, domains, findings, notChecked, artifacts };
    const reports = typeof ctx.renderReport === 'function'
      ? ctx.renderReport(canonical, REPORT_FORMATS, { audience: opts.audience || 'dual' }) : {};
    return { ...canonical, reports };
  },
});
