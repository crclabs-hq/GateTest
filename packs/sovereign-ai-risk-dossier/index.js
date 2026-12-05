'use strict';

/**
 * Sovereign AI Risk, Agent-Policy & Conformity Dossier Pack.
 * Zero-egress orchestration strictly through CoreContext primitives.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');

const PACK_ID = 'sovereign-ai-risk-dossier';
const PACK_VERSION = '1.0.0';
const REMOTE_URL_KEYS = new Set(['url', 'endpoint', 'serverUrl', 'server_url', 'baseUrl', 'base_url', 'sseUrl', 'sse_url']);
const MCP_NAMES = new Set(['.mcp.json', 'mcp.json', 'mcp-config.json']);
const GOV_NAMES = new Set(['ai-governance.json', 'oversight-reviews.json']);
const INC_NAMES = new Set(['incident-readiness.json', 'cra-incident.json']);
const ATTEST_NAMES = new Set(['attestation.dsse.json', 'merge-attestation.dsse.json']);
const PUBKEY_NAMES = new Set(['attestation-public.pem', 'public-key.pem', 'attest.pub.pem']);
const LOOPBACK_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (relPath) => path.basename(String(relPath || '')).toLowerCase();
const emptyDomains = () => ({ agentPolicy: 'NOT CHECKED', aiInventory: 'NOT CHECKED', conformity: 'NOT CHECKED', incidentReadiness: 'NOT CHECKED' });

function parseJsonSafe(content, relPath, domain, notChecked) {
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object') { notChecked.push({ path: relPath, domain, reason: 'JSON artifact must be an object or array' }); return null; }
    return parsed;
  } catch (err) {
    notChecked.push({ path: relPath, domain, reason: `Invalid JSON: ${err.message}` });
    return null;
  }
}

// A rule blocks only with measured standing in website/app/data/rule-standing.json. None of this pack's rule ids has any,
// so every finding is advisory; add an id here only in the PR that adds its proven entry (pinned by the pack test).
const PROVEN_RULES = new Set();
const demoteStatus = (status, findings) => (status === 'BLOCKED' && !findings.some((f) => f.decision.effect === 'block') ? 'ADVISORY' : status);

function makeFinding({ ruleId, prover, file, line, blocking: wantsBlock, basis, message, suggestion, extra }) {
  const blocking = wantsBlock === true && PROVEN_RULES.has(ruleId);
  return {
    ruleId, prover: prover || PACK_ID, file: file || 'sovereign-ai-risk-dossier.json',
    line: Number.isInteger(line) && line >= 1 ? line : 1, message, suggestion: suggestion || null,
    standing: blocking ? 'blocking' : 'advisory', severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: basis || (blocking ? 'airisk-proven' : 'airisk-advisory') },
    ...(extra || {}),
  };
}

function scanZeroEgressUrls(node, relPath, keyPath, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) scanZeroEgressUrls(node[i], relPath, `${keyPath}[${i}]`, out);
    return;
  }
  for (const key of Object.keys(node).sort()) {
    const val = node[key];
    const nextPath = keyPath ? `${keyPath}.${key}` : key;
    if (REMOTE_URL_KEYS.has(key) && typeof val === 'string' && /^https:\/\//i.test(val.trim()) && !LOOPBACK_RE.test(val.trim())) {
      out.push(makeFinding({
        ruleId: 'airisk-agent-policy-blocker', prover: 'agent-policy-verifier', file: relPath,
        blocking: true, basis: 'zero-egress-policy-proven',
        message: `Non-loopback remote MCP endpoint at ${nextPath} in ${relPath} violates zero-egress policy`,
        suggestion: 'Replace remote MCP endpoints with local pinned stdio servers or loopback-bound appliances.',
        extra: { keyPath: nextPath, cwe: 'CWE-918' },
      }));
    }
    if (val && typeof val === 'object') scanZeroEgressUrls(val, relPath, nextPath, out);
  }
}

function classifyFiles(files) {
  const buckets = { mcpFiles: [], govFiles: [], incFiles: [], attestFiles: [], pubKeyFiles: [] };
  for (const file of files) {
    const name = baseLower(file.relPath);
    if (MCP_NAMES.has(name)) buckets.mcpFiles.push(file);
    else if (GOV_NAMES.has(name)) buckets.govFiles.push(file);
    else if (INC_NAMES.has(name)) buckets.incFiles.push(file);
    else if (ATTEST_NAMES.has(name)) buckets.attestFiles.push(file);
    else if (PUBKEY_NAMES.has(name)) buckets.pubKeyFiles.push(file);
  }
  return buckets;
}

function evaluateAgentPolicy(ctx, targetDir, mcpFiles, timestamp, notChecked) {
  const mod = loadCore(ctx, 'agent-policy-verifier');
  if (!mod || typeof mod.auditAgentPolicyDir !== 'function') {
    notChecked.push({ path: '.mcp.json', domain: 'agentPolicy', reason: 'agent-policy-verifier core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], raw: null };
  }
  const raw = mod.auditAgentPolicyDir(targetDir, { issuedAt: timestamp || undefined });
  const findings = (raw.findings || []).map((hit) => makeFinding({
    ruleId: 'airisk-agent-policy-blocker', prover: 'agent-policy-verifier',
    file: hit.file || '.mcp.json', line: hit.line || 1, blocking: true, basis: 'agent-policy-proven',
    message: hit.message,
    suggestion: 'Enforce least-privilege tool allowlists, remove hardcoded secrets, pin versions, and disable remote egress.',
    extra: { originalRuleId: hit.ruleId, cwe: hit.cwe || null, keyPath: hit.keyPath || null },
  }));
  for (const file of mcpFiles) {
    const parsed = parseJsonSafe(file.content, file.relPath, 'agentPolicy', notChecked);
    if (parsed) scanZeroEgressUrls(parsed, file.relPath, '', findings);
  }
  for (const nc of raw.notChecked || []) notChecked.push({ path: nc.path || '.mcp.json', domain: 'agentPolicy', reason: nc.reason });
  const status = findings.length > 0 ? demoteStatus('BLOCKED', findings) : (raw.verdict === 'PASSED' ? 'PASSED' : 'NOT CHECKED');
  return { status, findings, raw };
}

function evaluateInventoryAndOversight(ctx, targetDir, repoName, attestations, publicKeyPem, governance, timestamp, notChecked) {
  const aibom = typeof ctx.generateAibom === 'function' ? ctx.generateAibom(targetDir, { timestamp: timestamp || undefined }) : null;
  const invMod = loadCore(ctx, 'ai-inventory-ast');
  if (!invMod || typeof invMod.inventoryAiDirectory !== 'function') {
    notChecked.push({ path: '.', domain: 'aiInventory', reason: 'ai-inventory-ast core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], aibom, extendedAibom: null, inventory: null, oversightLog: null };
  }
  const inventory = invMod.inventoryAiDirectory(targetDir);
  for (const nc of inventory.notChecked || []) notChecked.push({ path: nc.path || '.', domain: 'aiInventory', reason: nc.reason });
  const oversightLog = typeof invMod.buildOversightTransparencyLog === 'function'
    ? invMod.buildOversightTransparencyLog(inventory, attestations, { publicKeyPem, timestamp: timestamp || undefined }) : null;
  const extendedAibom = typeof invMod.buildExtendedAibom === 'function'
    ? invMod.buildExtendedAibom(inventory, { oversightLog, projectName: repoName, timestamp: timestamp || undefined }) : null;
  const findings = [];
  const totalAssets = inventory.summary ? inventory.summary.totalAssets : 0;
  const hasGovReviews = Boolean(governance && Array.isArray(governance.oversightReviews) && governance.oversightReviews.length > 0);
  if (totalAssets > 0 && !hasGovReviews) {
    findings.push(makeFinding({
      ruleId: 'airisk-inventory-oversight-gap', prover: 'ai-inventory-ast', file: 'ai-governance.json',
      blocking: false, basis: 'oversight-missing',
      message: `${totalAssets} AI asset(s) inventoried without accountable human oversight review records (ai-governance.json).`,
      suggestion: 'Commit ai-governance.json with named human reviewer approvals for every inventoried AI asset.',
    }));
  }
  if (oversightLog && totalAssets > 0 && oversightLog.verdict !== 'PASSED') {
    findings.push(makeFinding({
      ruleId: 'airisk-inventory-oversight-gap', prover: 'ai-inventory-ast', file: 'attestation.dsse.json',
      blocking: false, basis: 'oversight-unattested',
      message: `Oversight transparency log is ${oversightLog.verdict}: ${oversightLog.unattestedAssetCount}/${totalAssets} AI asset(s) lack verified Ed25519 DSSE attestation.`,
      suggestion: 'Sign release gates with an Ed25519 DSSE merge attestation and bundle the trusted public key.',
    }));
  }
  const status = totalAssets === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED');
  return { status, findings, aibom, extendedAibom, inventory, oversightLog };
}

function evaluateConformity(ctx, params, notChecked) {
  const mod = loadCore(ctx, 'eu-ai-act-conformity');
  if (!mod || typeof mod.evaluateAiActReadiness !== 'function') {
    notChecked.push({ path: '.', domain: 'conformity', reason: 'eu-ai-act-conformity core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], dossier: null, markdown: '' };
  }
  const gov = params.governance;
  const reviews = gov && Array.isArray(gov.oversightReviews) ? gov.oversightReviews : (params.opts.oversightReviews || undefined);
  const securitySummary = {
    blockingFindings: params.agentFindings.length, advisoryFindings: 0, passed: params.agentFindings.length === 0,
    gateStatus: params.agentStatus,
    agentBoundaryChecks: { checked: params.agentStatus !== 'NOT CHECKED', status: params.agentStatus, passed: params.agentStatus === 'PASSED', blocking: params.agentFindings.length },
  };
  const dossier = mod.evaluateAiActReadiness({
    systemName: params.repoName, riskTier: (gov && gov.riskTier) || params.opts.riskTier || 'high-risk',
    aibom: params.extendedAibom || params.aibom,
    attestations: params.attestations.length > 0 ? params.attestations : undefined,
    publicKeyPem: params.publicKeyPem || undefined, oversightReviews: reviews, securitySummary,
  }, { evaluatedAt: params.timestamp || undefined, repo: params.repoName });
  const findings = [
    ...(dossier.blockers || []).map((b) => makeFinding({
      ruleId: 'airisk-conformity-gap', prover: 'eu-ai-act-conformity', file: 'ai-governance.json',
      blocking: true, basis: 'conformity-proven', message: `Regulatory conformity blocker: ${b}`,
      suggestion: 'Remediate failing conformity articles (AIBOM pinning, DSSE audit trail, human oversight, and agent boundaries).',
    })),
    ...(dossier.advisories || []).map((a) => makeFinding({
      ruleId: 'airisk-inventory-oversight-gap', prover: 'eu-ai-act-conformity', file: 'ai-governance.json',
      blocking: false, basis: 'conformity-advisory', message: `Regulatory conformity advisory: ${a}`,
      suggestion: 'Complete recommended governance documentation and human oversight records.',
    })),
  ];
  const markdown = typeof mod.renderAiActMarkdown === 'function' ? mod.renderAiActMarkdown(dossier) : '';
  return { status: demoteStatus(dossier.verdict, findings), findings, dossier, markdown };
}

function evaluateIncidentReadiness(ctx, targetDir, repoName, incidentInput, timestamp, notChecked, hasAiScope) {
  // Without an incident file the check compares an empty stand-in record to the statute, which fails identically on every repo;
  // it applies only where AI assets or agent manifests exist, so a repo with neither is simply out of scope.
  if (!incidentInput && !hasAiScope) return { status: 'NOT CHECKED', findings: [], result: null };
  const mod = loadCore(ctx, 'cra-incident-dossier');
  if (!mod || typeof mod.buildCraIncidentDossier !== 'function') {
    notChecked.push({ path: 'incident-readiness.json', domain: 'incidentReadiness', reason: 'cra-incident-dossier core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], result: null };
  }
  const payload = incidentInput || { stage: 'early-warning-24h', product: { name: repoName }, incident: {} };
  const result = mod.buildCraIncidentDossier(payload, { baseDir: targetDir, generatedAt: timestamp || undefined });
  const detail = result.missingFields.length > 0 ? `missing ${result.missingFields.join(', ')}` : result.advisoryNotes.join(' ');
  const findings = result.verdict === 'PASSED' ? [] : [makeFinding({
    ruleId: 'airisk-incident-readiness-gap', prover: 'cra-incident-dossier', file: 'incident-readiness.json',
    blocking: false, basis: 'incident-readiness-advisory', message: `Incident readiness is ${result.verdict}: ${detail}`,
    suggestion: 'Provide incident-readiness.json with product metadata, statutory timeline fields, cross-border impact, and attached evidence.',
  })];
  return { status: result.verdict, findings, result };
}

function buildBoardRiskBrief(ctx, params) {
  const boardMod = loadCore(ctx, 'board-audit-brief');
  const summary = {
    totalRepos: params.evaluated ? 1 : 0, passed: params.verdict === 'PASSED' ? 1 : 0,
    blocked: params.verdict === 'BLOCKED' ? 1 : 0, advisory: params.verdict === 'ADVISORY' ? 1 : 0,
    notChecked: params.verdict === 'NOT CHECKED' ? 1 : 0, verifiedSignatures: params.attestationVerified ? 1 : 0,
    signatureCoveragePct: params.evaluated && params.attestationVerified ? 100 : 0,
  };
  const grade = boardMod && typeof boardMod.computePortfolioGrade === 'function'
    ? boardMod.computePortfolioGrade(summary) : (params.verdict === 'PASSED' ? 'A' : (params.verdict === 'BLOCKED' ? 'F' : 'NOT CHECKED'));
  const aibomCount = params.aibom && Array.isArray(params.aibom.components) ? params.aibom.components.length : 0;
  const markdownBrief = [
    `# Sovereign AI Risk Board Brief — ${params.verdict} (Grade: ${grade})`, '',
    `- **System:** \`${params.repoName}\` | **Grade:** \`${grade}\` | **Verdict:** \`${params.verdict}\``,
    `- **Agent Policy:** \`${params.domains.agentPolicy}\` | **AI Inventory:** \`${params.domains.aiInventory}\``,
    `- **Conformity:** \`${params.domains.conformity}\` | **Incident Readiness:** \`${params.domains.incidentReadiness}\``,
    `- **AIBOM Components:** ${aibomCount} | **Blocking:** ${params.blockingCount} | **Advisory:** ${params.advisoryCount}`,
  ].join('\n');
  return { title: 'Sovereign AI Risk Board Brief', org: params.repoName, verdict: params.verdict, grade, summary, aibomComponents: aibomCount, markdownBrief };
}

function buildNotCheckedResult(ctx, { targetDir, repoName, notChecked, audience }) {
  const domains = emptyDomains();
  const boardBrief = buildBoardRiskBrief(ctx, {
    repoName, verdict: 'NOT CHECKED', evaluated: false, attestationVerified: false, domains, aibom: null, blockingCount: 0, advisoryCount: 0,
  });
  const canonical = {
    packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED',
    summary: { dir: targetDir || '.', filesScanned: 0, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: notChecked.length },
    findings: [], notChecked, domains,
  };
  const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience }) : {};
  return { ...canonical, filesScanned: 0, aibom: null, extendedAibom: null, inventory: null, oversightLog: null, conformityDossier: null, incidentDossier: null, boardBrief, reports };
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim()) ? targetDirArg.trim()
      : (typeof ctx.targetDir === 'string' && ctx.targetDir.trim() ? ctx.targetDir.trim() : (typeof ctx.target === 'string' && ctx.target.trim() ? ctx.target.trim() : ''));
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    const repoName = String(ctx.repo || opts.repo || (targetDir ? path.basename(path.resolve(targetDir)) : 'target-system'));
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const audience = opts.audience || 'dual';
    const notChecked = [];

    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      notChecked.push({ path: '.', domain: 'sovereignAiRisk', reason: 'Missing targetDir or CoreContext.collectRepoFiles' });
      return buildNotCheckedResult(ctx, { targetDir, repoName, notChecked, audience });
    }
    const files = ctx.collectRepoFiles(targetDir, { notChecked });
    if (files.length === 0) {
      notChecked.push({ path: '.', domain: 'sovereignAiRisk', reason: 'Target directory is empty; no AI assets or policies found to verify' });
      return buildNotCheckedResult(ctx, { targetDir, repoName, notChecked, audience });
    }
    const buckets = classifyFiles(files);
    const governance = buckets.govFiles[0] ? parseJsonSafe(buckets.govFiles[0].content, buckets.govFiles[0].relPath, 'conformity', notChecked) : null;
    const incidentInput = buckets.incFiles[0] ? parseJsonSafe(buckets.incFiles[0].content, buckets.incFiles[0].relPath, 'incidentReadiness', notChecked)
      : (governance && governance.incidentReadiness ? governance.incidentReadiness : null);
    const attestations = [...(Array.isArray(opts.attestations) ? opts.attestations : [])];
    for (const file of buckets.attestFiles) { const p = parseJsonSafe(file.content, file.relPath, 'conformity', notChecked); if (p) attestations.push(p); }
    const publicKeyPem = opts.publicKeyPem || ctx.publicKeyPem || (buckets.pubKeyFiles[0] ? buckets.pubKeyFiles[0].content : null);
    const agent = evaluateAgentPolicy(ctx, targetDir, buckets.mcpFiles, timestamp, notChecked);
    const inv = evaluateInventoryAndOversight(ctx, targetDir, repoName, attestations, publicKeyPem, governance, timestamp, notChecked);
    const conf = evaluateConformity(ctx, {
      repoName, opts, governance, timestamp, attestations, publicKeyPem,
      aibom: inv.aibom, extendedAibom: inv.extendedAibom, agentStatus: agent.status, agentFindings: agent.findings,
    }, notChecked);
    const hasAiScope = inv.status !== 'NOT CHECKED' || buckets.mcpFiles.length > 0 || Boolean(governance);
    const inc = evaluateIncidentReadiness(ctx, targetDir, repoName, incidentInput, timestamp, notChecked, hasAiScope);
    if (!hasAiScope && !incidentInput) notChecked.push({ path: '.', domain: 'sovereignAiRisk', reason: 'no AI/agent evidence in scope' });
    const findings = [...agent.findings, ...inv.findings, ...conf.findings, ...inc.findings]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
    const domains = { agentPolicy: agent.status, aiInventory: inv.status, conformity: conf.status, incidentReadiness: inc.status };
    const attestationVerified = Boolean(conf.dossier && conf.dossier.auditTrail && conf.dossier.auditTrail.verifiedCount > 0 && conf.dossier.auditTrail.tamperedCount === 0);
    const boardBrief = buildBoardRiskBrief(ctx, { repoName, verdict, evaluated: true, attestationVerified, domains, aibom: inv.aibom, blockingCount, advisoryCount });
    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict,
      summary: { dir: targetDir, filesScanned: files.length, totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length },
      findings, notChecked, domains,
    };
    const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience }) : {};
    return {
      ...canonical, filesScanned: files.length, aibom: inv.aibom, extendedAibom: inv.extendedAibom, inventory: inv.inventory,
      oversightLog: inv.oversightLog, conformityDossier: conf.dossier, conformityMarkdown: conf.markdown, incidentDossier: inc.result, boardBrief, reports,
    };
  },
});
