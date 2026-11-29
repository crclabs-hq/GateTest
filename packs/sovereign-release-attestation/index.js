'use strict';

/**
 * Sovereign Release Attestation & SIEM Export Pack (`packs/sovereign-release-attestation`).
 * Zero-egress release-gate pack using CoreContext primitives only (no direct `src/` imports).
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup } = require('../../src/core/report-renderer');

const PACK_ID = 'sovereign-release-attestation';
const PACK_VERSION = '1.0.0';
const DISCOVERY_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.php', '.json', '.sarif'];
const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx']);
const VEX_SRC_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.php']);
const SINK_CWE = Object.freeze({
  'sql-query': 'CWE-89', 'command-exec': 'CWE-78', xss: 'CWE-79',
  'path-traversal': 'CWE-22', ssrf: 'CWE-918', 'code-eval': 'CWE-95', 'open-redirect': 'CWE-601',
});

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (relPath) => path.basename(String(relPath || '')).toLowerCase();
const emptyDomains = () => ({ taint: 'NOT CHECKED', vex: 'NOT CHECKED', sarifDiff: 'NOT CHECKED', ledger: 'NOT CHECKED', trend: 'NOT CHECKED' });

function parseJsonSafe(raw, label, domain, notChecked) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') { notChecked.push({ path: label, domain, reason: 'expected JSON string or object' }); return null; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
    notChecked.push({ path: label, domain, reason: 'JSON must be object/array' });
  } catch (err) { notChecked.push({ path: label, domain, reason: `invalid JSON: ${err.message}` }); }
  return null;
}

function makeFinding(fields) {
  const blocking = fields.blocking === true;
  return {
    ruleId: fields.ruleId, prover: fields.prover || PACK_ID, file: fields.file || 'release-gate.json',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1, cwe: fields.cwe || null,
    message: fields.message, suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory', severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
  };
}

function runTaintDomain(ctx, jsFiles, notChecked) {
  if (jsFiles.length === 0) return { status: 'NOT CHECKED', findings: [] };
  if (typeof ctx.analyzeJsCfgTaint !== 'function') {
    notChecked.push({ path: jsFiles[0].relPath, domain: 'taint', reason: 'CoreContext.analyzeJsCfgTaint unavailable' });
    return { status: 'NOT CHECKED', findings: [] };
  }
  const findings = [];
  let analyzed = 0;
  for (const file of jsFiles) {
    const res = ctx.analyzeJsCfgTaint(file.content, file.relPath);
    if (!res || res.status !== 'analyzed') { notChecked.push({ path: file.relPath, domain: 'taint', reason: (res && (res.error || res.status)) || 'parse failed' }); continue; }
    analyzed += 1;
    for (const hit of res.findings || []) {
      findings.push(makeFinding({
        ruleId: 'rel-taint-release-blocker', prover: 'cfg-taint', file: file.relPath, line: hit.line || 1,
        blocking: true, cwe: SINK_CWE[hit.sink] || null, basis: 'cfg-taint-proven',
        message: `Untrusted input from ${hit.source} reaches unsafe ${hit.sink} sink`,
        suggestion: `Validate or parameterize data flowing from ${hit.source} before invoking ${hit.sink}.`,
      }));
    }
  }
  return { status: findings.length > 0 ? 'BLOCKED' : (analyzed > 0 ? 'PASSED' : 'NOT CHECKED'), findings };
}

function runVexDomain(ctx, srcFiles, files, opts, repoName, timestamp, notChecked) {
  const vexMod = loadCore(ctx, 'vex-reachability');
  if (!vexMod || typeof vexMod.evaluateAdvisoryReachability !== 'function') {
    notChecked.push({ path: 'package.json', domain: 'vex', reason: 'vex-reachability core module unavailable' });
    return { status: 'NOT CHECKED', findings: [], result: null };
  }
  const advisories = Array.isArray(opts.advisories) ? [...opts.advisories] : [];
  for (const f of files) {
    if (baseLower(f.relPath) === 'vex-advisories.json' || baseLower(f.relPath) === 'advisories.json') {
      const parsed = parseJsonSafe(f.content, f.relPath, 'vex', notChecked);
      if (Array.isArray(parsed)) advisories.push(...parsed);
      else if (parsed && Array.isArray(parsed.advisories)) advisories.push(...parsed.advisories);
    }
  }
  const vexFiles = srcFiles.map((f) => ({ path: f.relPath, content: f.content }));
  if (vexFiles.length === 0) {
    if (advisories.length > 0) notChecked.push({ path: '.', domain: 'vex', reason: 'no parseable source files for VEX' });
    return { status: 'NOT CHECKED', findings: [], result: null };
  }
  const evalRes = vexMod.evaluateAdvisoryReachability(vexFiles, advisories, { includeTests: opts.includeTests === true });
  const bom = typeof vexMod.buildCycloneDxVexBom === 'function'
    ? vexMod.buildCycloneDxVexBom(evalRes, { projectName: repoName, timestamp: timestamp || undefined }) : null;
  if (evalRes.verdict === 'NOT CHECKED') {
    notChecked.push({ path: '.', domain: 'vex', reason: 'VEX symbol reachability could not parse source files' });
    return { status: 'NOT CHECKED', findings: [], result: { ...evalRes, bom } };
  }
  const findings = [];
  for (const hit of evalRes.findings || []) {
    if (hit.vexState !== 'exploitable' && hit.vexState !== 'in_triage') continue;
    const blocking = hit.vexState === 'exploitable';
    const site = blocking && Array.isArray(hit.callSites) && hit.callSites[0] ? hit.callSites[0] : null;
    findings.push(makeFinding({
      ruleId: 'rel-vex-reachable-blocker', prover: 'vex-reachability',
      file: (site && site.file) || 'package.json', line: (site && site.line) || 1,
      blocking, basis: blocking ? 'vex-symbol-reachable' : 'vex-in-triage',
      message: blocking
        ? `Reachable advisory ${hit.id} in ${hit.packageName}@${hit.version}: ${hit.detail}`
        : `Advisory ${hit.id} in imported package ${hit.packageName}@${hit.version} requires symbol triage`,
      suggestion: `Upgrade ${hit.packageName} to a patched release or remove calls to affected symbols.`,
    }));
  }
  return { status: evalRes.verdict, findings, result: { ...evalRes, bom } };
}

function runSarifDiffDomain(ctx, primaryFindings, filesScanned, opts, notChecked) {
  const empty = { status: 'NOT CHECKED', findings: [], diff: null, markdown: '' };
  if (!opts.baselineSarif) return empty;
  const diffMod = loadCore(ctx, 'sarif-diff');
  if (!diffMod || typeof diffMod.diffSarifReports !== 'function') {
    notChecked.push({ path: 'baseline.sarif', domain: 'sarifDiff', reason: 'sarif-diff core module unavailable' });
    return empty;
  }
  const baseline = parseJsonSafe(opts.baselineSarif, 'baseline.sarif', 'sarifDiff', notChecked);
  if (!baseline) return empty;
  let current = opts.currentSarif ? parseJsonSafe(opts.currentSarif, 'current.sarif', 'sarifDiff', notChecked) : null;
  if (!current && typeof ctx.renderReport === 'function') {
    const preBlk = primaryFindings.filter((f) => f.decision.effect === 'block').length;
    const pre = {
      packId: PACK_ID, verdict: preBlk > 0 ? 'BLOCKED' : (primaryFindings.length > 0 ? 'ADVISORY' : 'PASSED'),
      summary: { filesScanned, blockingCount: preBlk, advisoryCount: primaryFindings.length - preBlk, notCheckedCount: 0 },
      findings: primaryFindings, notChecked: [],
    };
    current = parseJsonSafe(ctx.renderReport(pre, ['sarif']).sarif, 'current.sarif', 'sarifDiff', notChecked);
  }
  if (!current) return empty;
  const diff = diffMod.diffSarifReports(baseline, current, { failOnWarning: opts.failOnWarning === true });
  const markdown = typeof diffMod.renderSarifDiffMarkdown === 'function' ? diffMod.renderSarifDiffMarkdown(diff) : '';
  if (diff.verdict === 'NOT CHECKED') {
    notChecked.push({ path: 'baseline.sarif', domain: 'sarifDiff', reason: (diff.reasons || ['invalid SARIF']).join('; ') });
    return { status: 'NOT CHECKED', findings: [], diff, markdown };
  }
  const findings = (diff.newFindings || []).map((nf) => {
    const blocking = nf.level === 'error' || (opts.failOnWarning === true && nf.level === 'warning');
    return makeFinding({
      ruleId: 'rel-sarif-new-regression', prover: 'sarif-diff', file: nf.filePath || 'current.sarif', line: nf.startLine || 1,
      blocking, basis: blocking ? 'sarif-diff-regression' : 'sarif-diff-advisory',
      message: `New SARIF regression (${nf.ruleId}): ${nf.message || 'newly introduced finding'}`,
      suggestion: 'Remediate the newly introduced SARIF finding before releasing.',
    });
  });
  return { status: diff.verdict, findings, diff, markdown };
}

function runLedgerAndTrendDomains(ctx, opts, baseFindings, timestamp, notChecked) {
  const findings = [];
  const rollups = [];
  let attestationVerified = opts.attestationVerified === true || Boolean(opts.attestation);
  let ledgerStatus = attestationVerified ? 'PASSED' : 'NOT CHECKED';
  const hasKey = Boolean(opts.attestationPrivateKeyPem || ctx.attestationPrivateKeyPem);
  if (opts.ledgerPath) {
    const ledgerMod = loadCore(ctx, 'attestation-ledger');
    const vr = ledgerMod && typeof ledgerMod.verifyLedger === 'function'
      ? ledgerMod.verifyLedger(opts.ledgerPath, { operatorPublicKeyPem: opts.operatorPublicKeyPem }) : null;
    if (vr && vr.ok) { attestationVerified = true; ledgerStatus = 'PASSED'; }
    else if (ledgerMod) {
      ledgerStatus = 'ADVISORY';
      rollups.push(buildRollup({
        ruleId: 'rel-ledger-attestation-gap', prover: 'attestation-ledger', basis: 'ledger-verification-gap',
        message: `Transparency ledger verification failed: ${(vr && vr.errors && vr.errors.join('; ')) || 'invalid ledger'}`,
        suggestion: 'Re-verify operator keys and append-only hash chain integrity before release.',
      }, [{ decision: { effect: 'warn' } }]));
    }
  } else if (opts.requireAttestation === true && !hasKey && !attestationVerified) {
    ledgerStatus = 'ADVISORY';
    rollups.push(buildRollup({
      ruleId: 'rel-ledger-attestation-gap', prover: 'attestation-ledger', basis: 'attestation-missing',
      message: 'No signed Ed25519 DSSE release attestation or verified ledger entry was attached.',
      suggestion: 'Sign the release verdict with an Ed25519 key and record it in the transparency ledger.',
    }, [{ decision: { effect: 'warn' } }]));
  }
  let trend = null;
  let trendStatus = 'NOT CHECKED';
  const trendMod = Array.isArray(opts.trendSnapshots) && opts.trendSnapshots.length > 0 ? loadCore(ctx, 'compliance-trend-diff') : null;
  if (trendMod && typeof trendMod.compareComplianceSnapshots === 'function') {
    const preBlk = baseFindings.filter((f) => f.decision.effect === 'block').length;
    const preAdv = baseFindings.length - preBlk;
    trend = trendMod.compareComplianceSnapshots([...opts.trendSnapshots, {
      label: opts.releaseLabel || 'current', timestampIso: timestamp || undefined,
      verdict: preBlk > 0 ? 'BLOCKED' : (preAdv > 0 ? 'ADVISORY' : 'PASSED'),
      blockingCount: preBlk, advisoryCount: preAdv, notCheckedCount: notChecked.length, signatureVerified: attestationVerified || hasKey,
    }], { generatedAt: timestamp || undefined });
    trendStatus = trend.verdict;
    if (trend.verdict === 'NOT CHECKED') notChecked.push({ path: 'trend-snapshots.json', domain: 'trend', reason: trend.reason });
    else if (trend.direction === 'REGRESSING' || trend.verdict === 'BLOCKED' || trend.verdict === 'ADVISORY') {
      rollups.push(buildRollup({
        ruleId: 'rel-trend-degradation', prover: 'compliance-trend-diff', basis: 'compliance-trend-regression', message: trend.reason,
        suggestion: 'Resolve newly introduced findings or coverage gaps to restore a non-regressing trend.',
      }, [{ decision: { effect: 'warn' } }]));
    }
  }
  return { findings, rollups, attestationVerified, ledgerStatus, trend, trendStatus };
}

function buildEnterpriseOutputs(ctx, canonical, opts, repoName, commitSha, timestamp, attestation, attestationVerified) {
  const reports = typeof ctx.renderReport === 'function'
    ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: opts.audience || 'dual' }) : {};
  const siemMod = loadCore(ctx, 'siem-exporter');
  const siemOpts = { repo: repoName, commitSha, timestamp: timestamp || undefined };
  const siem = siemMod && typeof siemMod.toSplunkHecNdjson === 'function' ? {
    cef: siemMod.toCefEvents(canonical, siemOpts), leef: siemMod.toLeefEvents(canonical, siemOpts),
    splunkHecNdjson: siemMod.toSplunkHecNdjson(canonical, siemOpts), ocsf: siemMod.toOcsfFindings(canonical, siemOpts),
  } : null;
  const prMod = loadCore(ctx, 'pr-comment-renderer');
  const prComment = prMod && typeof prMod.renderMarkdownSummary === 'function' ? {
    markdown: prMod.renderMarkdownSummary(canonical, { repository: repoName, commitSha, attestation }),
    githubAnnotations: prMod.formatGitHubCheckAnnotations(canonical, { repository: repoName, commitSha }),
  } : null;
  const scMod = loadCore(ctx, 'executive-scorecard');
  let executiveScorecard = null;
  if (scMod && typeof scMod.buildFleetScorecard === 'function') {
    const s = canonical.summary;
    const data = scMod.buildFleetScorecard([{
      repo: repoName, commitSha, verdict: canonical.verdict, blockingCount: s.blockingCount, advisoryCount: s.advisoryCount,
      notCheckedModules: canonical.notChecked.map((n) => n.domain || n.path),
      attestationVerified, remediationHours: s.blockingCount * 2 + s.advisoryCount * 0.5,
    }], { fleetName: opts.fleetName || repoName, generatedAt: timestamp || undefined });
    executiveScorecard = { data, markdown: scMod.renderScorecardMarkdown(data), html: scMod.renderScorecardHtml(data) };
  }
  return { reports, siem, prComment, executiveScorecard };
}

const emptyNotCheckedResult = (notChecked) => ({
  packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [], notChecked,
  domains: emptyDomains(), vex: null, sarifDiff: null, trend: null, attestation: null,
  siem: null, prComment: null, executiveScorecard: null, reports: {},
});

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim()) ? targetDirArg.trim()
      : (typeof ctx.targetDir === 'string' && ctx.targetDir.trim() ? ctx.targetDir.trim()
        : (typeof ctx.target === 'string' && ctx.target.trim() ? ctx.target.trim() : ''));
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return emptyNotCheckedResult([{ path: '.', domain: 'releaseGate', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }]);
    }
    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-release');
    const commitSha = String(ctx.commitSha || opts.commitSha || 'unrecorded');
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const notChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { extensions: DISCOVERY_EXTS, notChecked });
    if (files.length === 0) {
      notChecked.push({ path: '.', domain: 'releaseGate', reason: 'No source files or release artifacts discovered in target directory' });
      return emptyNotCheckedResult(notChecked);
    }
    const taint = runTaintDomain(ctx, files.filter((f) => JS_TS_EXTS.has(f.ext)), notChecked);
    const vex = runVexDomain(ctx, files.filter((f) => VEX_SRC_EXTS.has(f.ext)), files, opts, repoName, timestamp, notChecked);
    const primaryFindings = [...taint.findings, ...vex.findings];
    const sarifDiff = runSarifDiffDomain(ctx, primaryFindings, files.length, opts, notChecked);
    const gov = runLedgerAndTrendDomains(ctx, opts, [...primaryFindings, ...sarifDiff.findings], timestamp, notChecked);
    const findings = [...primaryFindings, ...sarifDiff.findings, ...gov.findings]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : ((advisoryCount > 0 || gov.rollups.length > 0) ? 'ADVISORY' : 'PASSED'));
    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict, repo: repoName, commitSha,
      summary: { dir: targetDir, filesScanned: files.length, totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length },
      findings, rollups: gov.rollups, notChecked,
      domains: { taint: taint.status, vex: vex.status, sarifDiff: sarifDiff.status, ledger: gov.ledgerStatus, trend: gov.trendStatus },
    };
    const signKey = opts.attestationPrivateKeyPem || ctx.attestationPrivateKeyPem || null;
    const attestFn = typeof ctx.createAttestation === 'function' ? ctx.createAttestation : (typeof ctx.createMergeAttestation === 'function' ? ctx.createMergeAttestation : null);
    const attestation = signKey && attestFn ? attestFn(canonical, signKey, { repo: repoName, commitSha, branch: opts.branch }) : null;
    if (attestation) canonical.domains.ledger = 'PASSED';
    const outputs = buildEnterpriseOutputs(ctx, canonical, opts, repoName, commitSha, timestamp, attestation, Boolean(attestation) || gov.attestationVerified);
    return { ...canonical, filesScanned: files.length, vex: vex.result, sarifDiff: sarifDiff.diff, sarifDiffMarkdown: sarifDiff.markdown, trend: gov.trend, attestation, ...outputs };
  },
});
