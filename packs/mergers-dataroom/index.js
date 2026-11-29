'use strict';

/**
 * M&A Technical Due Diligence, Attorney Data-Room & Board Audit Briefing Pack.
 * Strictly zero-egress plugin built over GateTest CoreContext primitives only.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup } = require('../../src/core/report-renderer');

const PACK_ID = 'mergers-dataroom';
const PACK_VERSION = '1.0.0';
const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const CODE_EXTS = new Set([...JS_TS_EXTS, '.php', '.py', '.go', '.rs', '.java', '.cs']);
const MANIFESTS = new Set(['package.json', 'package-lock.json', 'composer.json', 'composer.lock', 'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'poetry.lock', 'requirements.txt']);
const LICENSES = new Set(['license', 'license.md', 'license.txt', 'copying', 'copying.md', 'copying.txt']);
const NOTICES = new Set(['notice', 'notice.md', 'notice.txt', 'third-party-notices.md', 'third-party-notices.txt']);

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const sha256Text = (text) => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
const baseLower = (rel) => path.basename(String(rel || '')).toLowerCase();
const artifactEntry = (file, text, digest) => ({ file, bytes: Buffer.byteLength(text, 'utf8'), sha256: digest || sha256Text(text) });

// A rule blocks only with measured standing in website/app/data/rule-standing.json. None of this pack's rule ids has any,
// so every finding is advisory; add an id here only in the PR that adds its proven entry (pinned by the pack test).
const PROVEN_RULES = new Set();

function makeFinding(f) {
  const blocking = f.blocking === true && PROVEN_RULES.has(f.ruleId);
  return {
    ruleId: f.ruleId, prover: f.prover || PACK_ID, file: f.file || 'unknown',
    line: Number.isInteger(f.line) && f.line >= 1 ? f.line : 1,
    message: f.message, suggestion: f.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory', severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: f.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(f.extra || {}),
  };
}

function parseJsonSafe(content, relPath, domain, notChecked) {
  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { notChecked.push({ path: relPath, domain, reason: 'JSON file must be an object' }); return null; }
    return parsed;
  } catch (err) {
    notChecked.push({ path: relPath, domain, reason: `Invalid JSON: ${err.message}` });
    return null;
  }
}

function classifyRepoFiles(files, expectedArtifactNames) {
  const expectedSet = new Set(Array.isArray(expectedArtifactNames) ? expectedArtifactNames : []);
  const b = { recognizable: 0, jsFiles: [], sarifFiles: [], licenseFiles: [], rootPackageJson: null, presentArtifacts: [], hasBundleMeta: false };
  let hasSums = false;
  let hasManifest = false;
  for (const file of files) {
    const name = baseLower(file.relPath);
    const base = path.basename(file.relPath);
    if (MANIFESTS.has(name)) b.recognizable += 1;
    if (!file.relPath.includes('/') && name === 'package.json') b.rootPackageJson = file;
    if (CODE_EXTS.has(file.ext)) b.recognizable += 1;
    if (JS_TS_EXTS.has(file.ext)) b.jsFiles.push(file);
    if (LICENSES.has(name)) { b.recognizable += 1; b.licenseFiles.push(file); }
    if (NOTICES.has(name)) b.recognizable += 1;
    if ((name.endsWith('.sarif') || name.endsWith('.sarif.json')) && name !== 'report.sarif.json') { b.recognizable += 1; b.sarifFiles.push(file); }
    if (base === 'SHA256SUMS') { b.recognizable += 1; hasSums = true; }
    if (base === 'dataroom-manifest.json') { b.recognizable += 1; hasManifest = true; }
    if (expectedSet.has(base)) { b.recognizable += 1; b.presentArtifacts.push(artifactEntry(file.relPath, file.content)); }
  }
  b.hasBundleMeta = hasSums && hasManifest;
  return b;
}

function evaluateLicenseAndNotices(ctx, targetDir, repoName, buckets, opts, notChecked) {
  const licenseMod = loadCore(ctx, 'license-graph');
  const noticeMod = loadCore(ctx, 'license-notice-generator');
  if (!licenseMod || typeof licenseMod.analyzeLicenseGraph !== 'function') {
    notChecked.push({ path: 'lockfiles', domain: 'licenseCompliance', reason: 'license-graph core module unavailable' });
    return { findings: [], graph: null, sbom: null, sbomJson: null, notices: null };
  }
  const graph = licenseMod.analyzeLicenseGraph(targetDir, { appName: repoName, includeDev: opts.includeDev !== false, includeDevLicenses: opts.includeDevLicenses === true });
  for (const nc of graph.notChecked || []) notChecked.push({ path: nc.file || 'lockfiles', domain: 'licenseCompliance', reason: nc.reason || 'not checked' });

  const findings = [];
  const rootPkg = buckets.rootPackageJson ? parseJsonSafe(buckets.rootPackageJson.content, buckets.rootPackageJson.relPath, 'licenseCompliance', notChecked) : null;
  if (rootPkg && rootPkg.license && typeof licenseMod.classifySpdxLicense === 'function') {
    const rootLic = licenseMod.classifySpdxLicense(rootPkg.license);
    if (rootLic.category === 'strong-copyleft' || rootLic.category === 'weak-copyleft') {
      const strong = rootLic.category === 'strong-copyleft';
      findings.push(makeFinding({
        ruleId: strong ? 'dd-license-copyleft-blocker' : 'dd-attribution-notices-gap', prover: 'license-graph', file: 'package.json', blocking: strong,
        basis: strong ? 'manifest-license-proven' : 'manifest-license-advisory',
        message: `Root project declares ${strong ? 'strong' : 'weak'} copyleft license ${rootLic.normalized} in package.json`,
        suggestion: strong ? 'Confirm commercial relicensing rights or isolate strong-copyleft code prior to closing.' : `Document ${rootLic.normalized} notice obligations.`,
        extra: { license: rootLic.normalized, category: rootLic.category },
      }));
    }
  }

  // Shipped, resolved, not root-compatible packages only (see graph.reportable in license-graph).
  for (const pkg of graph.reportable || []) {
    const lic = pkg.license;
    const hopPath = Array.isArray(pkg.hopPath) && pkg.hopPath.length > 0 ? pkg.hopPath : ['root', pkg.name];
    const hops = typeof pkg.hops === 'number' ? pkg.hops : Math.max(1, hopPath.length - 1);
    const trail = hopPath.join(' -> ');
    const strong = lic.category === 'strong-copyleft';
    const kindLabel = lic.isSpdxId && lic.category === 'missing-or-unknown' ? 'Source-available (non-open-source) SPDX license' : 'Non-permissive/unverified';
    findings.push(makeFinding({
      ruleId: strong ? 'dd-license-copyleft-blocker' : 'dd-attribution-notices-gap',
      prover: 'license-graph', file: pkg.lockfile || 'package-lock.json', blocking: strong,
      basis: strong ? 'lockfile-graph-proven' : 'lockfile-graph-advisory',
      message: strong ? `Strong copyleft ${lic.normalized} on ${pkg.name}@${pkg.version} (${hops}-hop path: ${trail})` : `${kindLabel} ${lic.normalized} on ${pkg.name}@${pkg.version} (${trail})`,
      suggestion: strong ? `Replace or isolate ${pkg.name}@${pkg.version} along ${trail}.` : `Verify SPDX terms and document ${pkg.name}@${pkg.version} in THIRD-PARTY-NOTICES.md.`,
      extra: { package: pkg.name, version: pkg.version, license: lic.normalized, hops, hopPath, ecosystem: pkg.ecosystem },
    }));
  }

  const sbom = typeof licenseMod.buildLicenseCycloneDxBom === 'function' ? licenseMod.buildLicenseCycloneDxBom(graph, opts.timestamp ? { appName: repoName, timestamp: opts.timestamp } : { appName: repoName }) : null;
  const sbomJson = sbom ? `${JSON.stringify(sbom, null, 2)}\n` : null;
  let notices = null;
  if (sbom && Array.isArray(sbom.components) && sbom.components.length > 0) {
    if (noticeMod && typeof noticeMod.generateThirdPartyNotices === 'function') {
      notices = noticeMod.generateThirdPartyNotices(sbom, { product: repoName, release: (rootPkg && rootPkg.version) || opts.release, failOnStrongCopyleft: true });
    } else notChecked.push({ path: 'THIRD-PARTY-NOTICES.md', domain: 'attribution', reason: 'license-notice-generator unavailable' });
  }
  if (buckets.licenseFiles.length === 0) {
    findings.push(makeFinding({
      ruleId: 'dd-attribution-notices-gap', prover: 'license-notice-generator', file: 'LICENSE', blocking: false,
      basis: 'attribution-file-missing', message: 'Top-level LICENSE or COPYING attribution file is missing from the target repository.',
      suggestion: 'Add a top-level LICENSE file and include generated THIRD-PARTY-NOTICES.md in the attorney data room.',
    }));
  }
  const rootDepCount = rootPkg && rootPkg.dependencies && typeof rootPkg.dependencies === 'object' ? Object.keys(rootPkg.dependencies).length : 0;
  if (graph.status === 'NOT CHECKED' && rootDepCount > 0) {
    findings.push(makeFinding({
      ruleId: 'dd-dataroom-readiness', prover: 'license-graph', file: 'package.json', blocking: false,
      basis: 'missing-lockfile-evidence', message: `package.json declares ${rootDepCount} dependency(ies) without a lockfile for transitive SPDX attribution.`,
      suggestion: 'Commit a deterministic lockfile (e.g. package-lock.json) to prove full transitive license compliance.',
    }));
  }
  return { findings, graph, sbom, sbomJson, notices };
}

function describeSecurityHit(hit, file) {
  if (hit.sink !== 'redos') return `Untrusted input (${hit.source}) flows to ${hit.sink} sink`;
  const line = String(file.content || '').split(/\r?\n/)[(hit.line || 1) - 1] || '';
  const shape = Array.isArray(hit.path) && hit.path[1] ? hit.path[1] : 'exponential';
  return `Regular expression with ${shape} backtracking (ReDoS) at ${file.relPath}:${hit.line || 1}: ${line.trim().slice(0, 120)}`;
}

function evaluateJsSecurity(ctx, jsFiles, notChecked) {
  const findings = [];
  if (typeof ctx.analyzeJsCfgTaint !== 'function') return findings;
  for (const file of jsFiles) {
    const taint = ctx.analyzeJsCfgTaint(file.content, file.relPath);
    if (!taint || taint.status !== 'analyzed') { notChecked.push({ path: file.relPath, domain: 'astSecurity', reason: `JS/TS AST unavailable: ${(taint && (taint.error || taint.status)) || 'unknown'}` }); continue; }
    for (const hit of taint.findings || []) {
      findings.push(makeFinding({
        ruleId: 'dd-security-deal-blocker', prover: 'cfg-taint', file: file.relPath, line: hit.line || 1, blocking: true,
        basis: 'cfg-taint-proven', message: describeSecurityHit(hit, file),
        suggestion: hit.sink === 'redos' ? `Rewrite the regular expression in ${file.relPath} without nested or overlapping quantifiers, or bound the input length.`
          : `Sanitize or parameterize untrusted input before reaching ${hit.sink} in ${file.relPath}.`, extra: { sink: hit.sink, source: hit.source },
      }));
    }
  }
  return findings;
}

function evaluateCorrelation(ctx, sarifFiles, internalFindings, repoName, generatedAt, notChecked) {
  const corrMod = loadCore(ctx, 'compliance-correlator');
  if (!corrMod || typeof corrMod.correlateComplianceFindings !== 'function') {
    notChecked.push({ path: '.', domain: 'correlation', reason: 'compliance-correlator core module unavailable' });
    return { findings: [], correlated: null, markdown: null };
  }
  const externalSarifDocs = sarifFiles
    .map((f) => ({ doc: parseJsonSafe(f.content, f.relPath, 'correlation', notChecked), sourceLabel: f.relPath }))
    .filter((x) => x.doc !== null);
  const sources = {
    gatetestFindings: internalFindings.map((f) => ({
      ruleId: f.ruleId, file: f.file, line: f.line, tool: f.prover,
      severity: f.decision.effect === 'block' ? 'high' : 'medium',
      standing: f.decision.effect === 'block' ? 'BLOCKED' : 'ADVISORY', message: f.message,
    })),
    ...(externalSarifDocs.length > 0 ? { externalSarifDocs } : {}),
  };
  const correlated = corrMod.correlateComplianceFindings(sources, { subject: repoName, generatedAt });
  for (const nc of correlated.notChecked || []) notChecked.push({ path: nc.source || 'external-findings.sarif', domain: 'correlation', reason: nc.reason || 'invalid SARIF' });
  const sarifFindings = (correlated.findings || [])
    .filter((f) => Array.isArray(f.sourceTypes) && f.sourceTypes.includes('external-sarif'))
    .map((f) => makeFinding({
      ruleId: f.standing === 'BLOCKED' ? 'dd-security-deal-blocker' : 'dd-board-risk-advisory', prover: 'compliance-correlator',
      file: f.file || f.source || 'external-findings.sarif', line: Number.isInteger(f.line) && f.line >= 1 ? f.line : 1,
      blocking: f.standing === 'BLOCKED', basis: f.standing === 'BLOCKED' ? 'sarif-correlated-proven' : 'sarif-correlated-advisory',
      message: `[${f.severity.toUpperCase()}] (${f.tool} / ${f.ruleId}) ${f.message}`,
      suggestion: f.remediation || 'Remediate the correlated external security finding prior to transaction closing.',
    }));
  return { findings: sarifFindings, correlated, markdown: typeof corrMod.renderCorrelatedMarkdown === 'function' ? corrMod.renderCorrelatedMarkdown(correlated) : null };
}

function buildDataRoomSummary(ctx, targetDir, repoName, generatedAt, buckets, genArtifacts, opts) {
  const drMod = loadCore(ctx, 'dataroom-packager');
  const findings = [];
  const bundleVerification = (drMod && buckets.hasBundleMeta && typeof drMod.verifyDataRoom === 'function')
    ? drMod.verifyDataRoom(targetDir, { publicKeyPem: opts.publicKeyPem, requireSignature: opts.requireSignature === true }) : null;
  if (bundleVerification && bundleVerification.verdict === 'BLOCKED') {
    findings.push(makeFinding({
      ruleId: 'dd-dataroom-readiness', prover: 'dataroom-packager', file: 'SHA256SUMS', blocking: true,
      basis: 'dataroom-integrity-failed', message: bundleVerification.reason,
      suggestion: 'Rebuild the attorney data-room bundle cleanly and re-sign with an authorized Ed25519 key.',
    }));
  }
  const packaged = (drMod && opts.evidenceDir && opts.dataroomOutDir && typeof drMod.packageDataRoom === 'function')
    ? drMod.packageDataRoom(opts.evidenceDir, opts.dataroomOutDir, { title: opts.title, client: repoName, generatedAt, publicKeyPem: opts.publicKeyPem, privateKeyPem: opts.privateKeyPem }) : null;
  return {
    findings,
    manifest: {
      schemaVersion: 1, predicateType: (drMod && drMod.DATAROOM_PREDICATE_TYPE) || 'https://gatetest.io/attestations/sovereign-dataroom/v1',
      repo: repoName, generatedAt, expectedArtifacts: drMod && Array.isArray(drMod.EXPECTED_ARTIFACTS) ? [...drMod.EXPECTED_ARTIFACTS] : [],
      presentArtifacts: buckets.presentArtifacts, generatedArtifacts: genArtifacts, bundleVerification,
      packagedOutDir: packaged && packaged.outDir ? packaged.outDir : null,
      readinessStatus: findings.some((f) => f.decision.effect === 'block') ? 'BLOCKED' : 'PASSED',
    },
  };
}

function buildBoardBrief(ctx, repoName, generatedAt, verdict, counts, licGraph, opts) {
  const boardMod = loadCore(ctx, 'board-audit-brief');
  const findings = [];
  const portfolio = (boardMod && opts.portfolioDir && typeof boardMod.buildBoardAuditBrief === 'function')
    ? boardMod.buildBoardAuditBrief(opts.portfolioDir, { org: repoName, generatedAt, title: opts.title }) : null;
  if (portfolio && portfolio.gaps && portfolio.gaps.length > 0) {
    // The brief is built from a portfolio directory, not from a file in this repository: it is a roll-up with no location.
    findings.push(buildRollup({
      ruleId: 'dd-board-risk-advisory', prover: 'board-audit-brief', basis: 'portfolio-gaps-detected',
      message: `Board portfolio brief reported ${portfolio.gaps.length} gap(s) (grade ${portfolio.grade}).`,
      suggestion: 'Close reported portfolio attestation and compliance gaps before board sign-off.',
    }, portfolio.gaps.map(() => ({ decision: { effect: 'warn' } }))));
  }
  const gradeInput = {
    totalRepos: verdict === 'NOT CHECKED' && counts.recognizable === 0 ? 0 : 1,
    passed: verdict === 'PASSED' ? 1 : 0, blocked: verdict === 'BLOCKED' ? 1 : 0,
    notChecked: verdict === 'NOT CHECKED' ? 1 : 0, signatureCoveragePct: opts.signed ? 100 : 0,
  };
  const fallbackGrade = verdict === 'NOT CHECKED' ? 'NOT CHECKED' : (verdict === 'BLOCKED' ? 'F' : (verdict === 'ADVISORY' ? 'C' : 'B'));
  const grade = portfolio ? portfolio.grade : (boardMod && typeof boardMod.computePortfolioGrade === 'function' ? boardMod.computePortfolioGrade(gradeInput) : fallbackGrade);
  const rec = verdict === 'BLOCKED' ? `HOLD — ${counts.blocking} deal-blocking finding(s) require remediation prior to closing.`
    : (verdict === 'NOT CHECKED' ? 'INCOMPLETE EVIDENCE — supply recognizable manifests, lockfiles, and source files.'
      : (verdict === 'ADVISORY' ? `PROCEED WITH CONDITIONS — 0 blockers; review ${counts.advisory} advisory item(s).`
        : 'READY FOR CLOSING — 0 blocking license or security defects verified across target evidence.'));
  const ls = (licGraph && licGraph.summary) || { totalPackages: 0, strongCopyleft: 0, weakCopyleft: 0, permissive: 0, missingOrUnknown: 0 };
  return {
    findings,
    brief: {
      schemaVersion: 1, predicateType: (boardMod && boardMod.BOARD_BRIEF_PREDICATE_TYPE) || 'https://gatetest.io/attestations/sovereign-board-brief/v1',
      title: opts.title || 'M&A Technical Due Diligence Board Brief', org: repoName, generatedAt, verdict, grade,
      dealBlockersCount: counts.blocking, advisoryCount: counts.advisory, sbomComponentCount: ls.totalPackages || 0,
      licenseSummary: { strongCopyleft: ls.strongCopyleft || 0, weakCopyleft: ls.weakCopyleft || 0, permissive: ls.permissive || 0, missingOrUnknown: ls.missingOrUnknown || 0 },
      executiveRecommendation: rec, briefDigestSha256: sha256Text(JSON.stringify({ repoName, verdict, grade, counts, ls })),
      ...(portfolio ? { portfolio: { totalRepos: portfolio.summary.totalRepos, gaps: portfolio.gaps } } : {}),
    },
  };
}

function notCheckedResult(targetDir, repoName, generatedAt, filesScanned, notChecked, ctx, buckets, opts) {
  const boardBrief = buildBoardBrief(ctx, repoName, generatedAt, 'NOT CHECKED', { blocking: 0, advisory: 0, recognizable: 0 }, null, opts).brief;
  const dataroomManifest = buckets ? buildDataRoomSummary(ctx, targetDir, repoName, generatedAt, buckets, [], opts).manifest : null;
  return {
    packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned, findings: [], notChecked,
    summary: { dir: targetDir, filesScanned, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: notChecked.length, boardBrief, dataroomManifest },
    artifacts: { sbom: null, thirdPartyNoticesMd: null, correlatedDossier: null, dataroomManifest, boardBrief }, reports: {},
  };
}

module.exports = definePack({
  id: PACK_ID, version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim()) ? targetDirArg.trim()
      : (typeof ctx.targetDir === 'string' && ctx.targetDir.trim() ? ctx.targetDir.trim() : (typeof ctx.target === 'string' && ctx.target.trim() ? ctx.target.trim() : ''));
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    const generatedAt = ctx.timestamp || opts.timestamp || new Date().toISOString();
    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return notCheckedResult(targetDir, 'unknown', generatedAt, 0, [{ path: '.', domain: 'mergersDataroom', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }], ctx, null, opts);
    }
    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-repo');
    const notChecked = [];
    const drMod = loadCore(ctx, 'dataroom-packager');
    const files = ctx.collectRepoFiles(targetDir, { notChecked });
    const buckets = classifyRepoFiles(files, drMod ? drMod.EXPECTED_ARTIFACTS : []);
    if (files.length === 0 || buckets.recognizable === 0) {
      notChecked.push({ path: '.', domain: 'mergersDataroom', reason: 'No recognizable project, manifest, or source files found in target directory' });
      return notCheckedResult(targetDir, repoName, generatedAt, files.length, notChecked, ctx, buckets, opts);
    }
    const lic = evaluateLicenseAndNotices(ctx, targetDir, repoName, buckets, { ...opts, timestamp: generatedAt }, notChecked);
    const jsFindings = evaluateJsSecurity(ctx, buckets.jsFiles, notChecked);
    const corr = evaluateCorrelation(ctx, buckets.sarifFiles, [...lic.findings, ...jsFindings], repoName, generatedAt, notChecked);
    const genArtifacts = [
      ...(lic.sbomJson ? [artifactEntry('license-sbom.cdx.json', lic.sbomJson)] : []),
      ...(lic.notices && lic.notices.noticesMarkdown ? [artifactEntry('THIRD-PARTY-NOTICES.md', lic.notices.noticesMarkdown)] : []),
      ...(corr.correlated ? [artifactEntry('correlator.json', JSON.stringify(corr.correlated), corr.correlated.findingsDigest)] : []),
    ];
    const dr = buildDataRoomSummary(ctx, targetDir, repoName, generatedAt, buckets, genArtifacts, opts);
    const prelim = [...lic.findings, ...jsFindings, ...corr.findings, ...dr.findings];
    const pBlock = prelim.filter((f) => f.decision.effect === 'block').length;
    const pVerdict = pBlock > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : (prelim.length - pBlock > 0 ? 'ADVISORY' : 'PASSED'));
    const board = buildBoardBrief(ctx, repoName, generatedAt, pVerdict, { blocking: pBlock, advisory: prelim.length - pBlock, recognizable: buckets.recognizable }, lic.graph, opts);

    const findings = [...prelim].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : ((advisoryCount > 0 || board.findings.length > 0) ? 'ADVISORY' : 'PASSED'));
    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict,
      summary: {
        dir: targetDir, filesScanned: files.length, lockfilesParsed: lic.graph ? lic.graph.parsedFiles.length : 0,
        totalPackages: lic.graph ? lic.graph.summary.totalPackages : 0, strongCopyleft: lic.graph ? lic.graph.summary.strongCopyleft : 0,
        weakCopyleft: lic.graph ? lic.graph.summary.weakCopyleft : 0, totalFindings: findings.length,
        blockingCount, advisoryCount, notCheckedCount: notChecked.length, boardBrief: board.brief, dataroomManifest: dr.manifest,
      },
      findings, rollups: board.findings, notChecked,
    };
    const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: opts.audience || 'dual' }) : {};
    const artifacts = {
      sbom: lic.sbom, sbomJson: lic.sbomJson, thirdPartyNoticesMd: lic.notices ? lic.notices.noticesMarkdown : null,
      thirdPartyAttributionsJson: lic.notices ? lic.notices.attributionJson : null,
      correlatedDossier: corr.correlated, correlatedMarkdown: corr.markdown, dataroomManifest: dr.manifest, boardBrief: board.brief,
    };
    return { ...canonical, filesScanned: files.length, artifacts, reports };
  },
});
