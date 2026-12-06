'use strict';

/**
 * M&A Technical Due-Diligence & Transitive License Contamination Pack.
 *
 * Zero-egress plugin built strictly over GateTest CoreContext primitives:
 * transitive lockfile license graph + CycloneDX 1.6 SBOM, AI-dependency
 * footprint inventory, symbol-level VEX reachability, multi-language AST/CFG
 * provers (JS/TS, PHP, Python), and Executive Data-Room Dossier.
 */

const path = require('node:path');
const crypto = require('node:crypto');
const { definePack } = require('../_sdk/pack-contract');
const { estimateRemediation, renderEstimateMarkdown } = require('./remediation-estimate');

const PACK_ID = 'tech-dd-license';
const PACK_VERSION = '1.0.0';
const TOP_UNRESOLVED = 10;
const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const PHP_EXTS = new Set(['.php']);
const PY_EXTS = new Set(['.py']);
const ALL_CODE_EXTS = [...JS_TS_EXTS, ...PHP_EXTS, ...PY_EXTS];
// The due-diligence path reads the whole tree within a time budget (the generic walk's 2000-file cap is
// for hosted scans). What is not read is counted and reported, never implied clean.
const DD_MAX_FILES = 100000;
const DD_TIME_BUDGET_MS = 240000;

const sha256Text = (text) => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);

function makeFinding(fields) {
  const blocking = fields.blocking === true;
  return {
    ruleId: fields.ruleId,
    prover: fields.prover || PACK_ID,
    file: fields.file || 'unknown',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1,
    message: fields.message,
    suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory',
    severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(fields.extra || {}),
  };
}

function evaluateLicenseDomain(ctx, targetDir, repoName, opts, notChecked) {
  const licenseMod = loadCore(ctx, 'license-graph');
  if (!licenseMod || typeof licenseMod.analyzeLicenseGraph !== 'function') {
    const reason = 'license-graph core module unavailable';
    notChecked.push({ path: 'lockfiles', domain: 'licenseCompliance', reason });
    return { status: 'NOT CHECKED', findings: [], licenseRisks: { status: 'NOT CHECKED', reason }, sbom: null, sbomJson: null, sbomSha256: null, graph: null };
  }

  // analyzeLicenseGraph also reads vendor/composer/installed.json (and installed.php) and bundled
  // node_modules manifests, which a plugin zip ships in place of a lockfile.
  const graph = licenseMod.analyzeLicenseGraph(targetDir, {
    appName: repoName, includeDev: opts.includeDev !== false, includeDevLicenses: opts.includeDevLicenses === true, deadlineMs: opts.deadlineMs,
  });
  const unresolved = [];
  for (const nc of graph.notChecked || []) {
    if (nc.kind === 'licence-unresolved') { unresolved.push(nc); continue; }
    notChecked.push({ path: nc.file || 'lockfiles', domain: 'licenseCompliance', reason: nc.reason || 'not checked' });
  }
  // One note for the whole repo, not one per package or lockfile: the count, then the largest offenders by lockfile.
  const unresolvedTotal = unresolved.reduce((n, u) => n + u.count, 0);
  if (unresolvedTotal > 0) {
    const names = unresolved.flatMap((u) => u.names);
    const top = names.slice(0, TOP_UNRESOLVED).join(', ');
    const lockfiles = unresolved.length === 1 ? unresolved[0].file : unresolved.map((u) => `${u.file} (${u.count})`).join(', ');
    notChecked.push({
      path: unresolved.length === 1 ? unresolved[0].file : 'lockfiles', domain: 'licenseCompliance', unresolvedPackages: unresolvedTotal,
      reason: `licence not resolvable offline for ${unresolvedTotal} package(s) in ${lockfiles}: no licence in the lockfile and `
        + 'no node_modules/vendor manifest or LICENSE text on disk (install dependencies to resolve). '
        + `First ${Math.min(TOP_UNRESOLVED, names.length)}: ${top}${names.length > TOP_UNRESOLVED ? ', ...' : ''}`,
    });
  }

  const sbomOpts = opts.timestamp ? { appName: repoName, timestamp: opts.timestamp } : { appName: repoName };
  const sbom = typeof licenseMod.buildLicenseCycloneDxBom === 'function' ? licenseMod.buildLicenseCycloneDxBom(graph, sbomOpts) : null;
  const sbomJson = sbom ? `${JSON.stringify(sbom, null, 2)}\n` : null;
  const sbomSha256 = sbomJson ? sha256Text(sbomJson) : null;

  if (graph.status === 'NOT CHECKED') {
    const parsed = graph.parsedFiles.length > 0;
    const reason = parsed ? `${unresolvedTotal} of ${graph.summary.totalPackages} package(s) have no licence resolvable offline` : 'no supported lockfiles discovered under target directory';
    if (!parsed) notChecked.push({ path: 'lockfiles', domain: 'licenseCompliance', reason });
    return { status: 'NOT CHECKED', findings: [], licenseRisks: { status: 'NOT CHECKED', reason }, sbom, sbomJson, sbomSha256, graph };
  }

  const findings = [];
  const licenseRisks = [];
  // Shipped, resolved, not root-compatible packages only: dev-only, unresolved (NOT CHECKED) and
  // root-compatible ones are accounted for in graph.notChecked / graph.summary, never as findings.
  for (const pkg of graph.reportable || []) {
    const lic = pkg.license;
    const hopPath = Array.isArray(pkg.hopPath) && pkg.hopPath.length > 0 ? pkg.hopPath : ['root', pkg.name];
    const hops = typeof pkg.hops === 'number' ? pkg.hops : Math.max(1, hopPath.length - 1);
    const trail = hopPath.join(' -> ');
    const isStrong = lic.category === 'strong-copyleft';
    const isWeak = lic.category === 'weak-copyleft';

    findings.push(makeFinding({
      ruleId: isStrong ? 'transitive-strong-copyleft' : (isWeak ? 'incompatible-spdx-license' : (lic.isSpdxId ? 'source-available-license' : 'missing-package-license')),
      prover: 'license-graph',
      file: pkg.lockfile || 'package-lock.json',
      line: 1,
      blocking: isStrong,
      basis: isStrong ? 'lockfile-graph-proven' : (isWeak ? 'lockfile-graph-advisory' : 'lockfile-metadata-missing'),
      message: isStrong
        ? `Strong copyleft license ${lic.normalized} on ${pkg.name}@${pkg.version} (${hops}-hop path: ${trail})`
        : (isWeak
          ? `Weak copyleft license ${lic.normalized} on ${pkg.name}@${pkg.version} (${hops}-hop path: ${trail})`
          : (lic.isSpdxId
            ? `Source-available SPDX license ${lic.normalized} (not an open-source grant) on ${pkg.name}@${pkg.version} (${trail})`
            : `Missing or unverified SPDX license (${lic.normalized}) on ${pkg.name}@${pkg.version} (${trail})`)),
      suggestion: isStrong
        ? `Replace or isolate ${pkg.name}@${pkg.version} along dependency path ${trail} with a permissive alternative.`
        : (isWeak
          ? `Review ${lic.normalized} dynamic-linking and notice obligations for ${pkg.name}@${pkg.version}.`
          : `Verify upstream license terms for ${pkg.name}@${pkg.version} and declare a valid SPDX identifier.`),
      extra: { package: pkg.name, version: pkg.version, license: lic.normalized, hops, hopPath, ecosystem: pkg.ecosystem },
    }));
    licenseRisks.push({
      package: pkg.name, version: pkg.version, license: lic.normalized,
      classification: isStrong ? 'strong-copyleft' : (isWeak ? 'weak-copyleft' : 'unknown'),
      hops, hopPath, blocking: isStrong,
    });
  }

  return { status: graph.status, findings, licenseRisks, sbom, sbomJson, sbomSha256, graph };
}

// A shape match with no traced request source (dynamic-property write, href template) is reported, never blocking.
const unprovenStructural = (hit) => hit.structural === true && hit.proven !== true;

function evaluateAstDomain(ctx, targetDir, notChecked, opts = {}) {
  if (typeof ctx.collectRepoFiles !== 'function') {
    notChecked.push({ path: '.', domain: 'astSecurity', reason: 'collectRepoFiles core primitive unavailable' });
    return { filesScanned: 0, findings: [], stats: { read: 0, notRead: 0, truncated: false, timedOut: false } };
  }
  const stats = {};
  const files = ctx.collectRepoFiles(targetDir, {
    extensions: ALL_CODE_EXTS, notChecked, stats, lazy: true,
    maxFiles: Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DD_MAX_FILES, deadlineMs: opts.deadlineMs,
  });
  const findings = [];
  const phpFor = typeof ctx.phpAstContext === 'function' ? ctx.phpAstContext(targetDir, files.filter((f) => PHP_EXTS.has(f.ext))) : () => ({});

  for (const file of files) {
    const content = file.content; // lazy: read here, one file at a time
    if (content === null) { notChecked.push({ path: file.relPath, domain: 'astSecurity', reason: 'file unreadable at analysis time' }); continue; }
    if (JS_TS_EXTS.has(file.ext) && typeof ctx.analyzeJsCfgTaint === 'function') {
      const taint = ctx.analyzeJsCfgTaint(content, file.relPath);
      if (taint.status !== 'analyzed') {
        notChecked.push({ path: file.relPath, domain: 'astSecurity', reason: `JS/TS AST analysis unavailable: ${taint.error || taint.status}` });
        continue;
      }
      for (const hit of taint.findings || []) {
        findings.push(makeFinding({
          ruleId: 'critical-ast-deal-blocker', prover: 'cfg-taint', file: file.relPath, line: hit.line || 1,
          blocking: !file.illustration && !unprovenStructural(hit), basis: file.illustration ? 'cfg-taint-illustration-advisory' : (unprovenStructural(hit) ? 'cfg-taint-structural-unproven' : 'cfg-taint-proven'),
          message: `${unprovenStructural(hit) ? 'Unproven pattern' : 'Untrusted input'} (${hit.source}) flows to ${hit.sink} sink${file.illustration ? ' (sample code, not the shipped application: advisory)' : ''}`,
          suggestion: `Sanitize or parameterize untrusted input before reaching ${hit.sink} in ${file.relPath}.`,
          extra: { astRule: `taint:${hit.sink}`, sink: hit.sink, source: hit.source },
        }));
      }
    } else if (PHP_EXTS.has(file.ext) && typeof ctx.analyzePhpSource === 'function') {
      for (const hit of ctx.analyzePhpSource(content, file.relPath, phpFor(file.relPath)).findings || []) {
        const isBlock = String(hit.severity || 'error').toLowerCase() !== 'warning' && !file.illustration;
        findings.push(makeFinding({
          ruleId: 'critical-ast-deal-blocker', prover: 'ast-php', file: file.relPath, line: hit.line || 1,
          blocking: isBlock, basis: isBlock ? 'ast-php-proven' : 'ast-php-advisory',
          message: hit.message || `PHP AST vulnerability (${hit.rule || 'wp-php'})`,
          suggestion: hit.suggestion || 'Remediate PHP security finding using parameterized queries and capability checks.',
          extra: { astRule: hit.rule || 'wp-php' },
        }));
      }
    } else if (PY_EXTS.has(file.ext) && typeof ctx.analyzePythonSource === 'function') {
      for (const hit of ctx.analyzePythonSource(content, file.relPath).findings || []) {
        findings.push(makeFinding({
          ruleId: 'critical-ast-deal-blocker', prover: 'ast-python', file: file.relPath, line: hit.line || 1,
          blocking: !file.illustration, basis: file.illustration ? 'ast-python-illustration-advisory' : 'ast-python-proven',
          message: hit.message || `Python AST vulnerability (${hit.rule || 'python'})`,
          suggestion: hit.suggestion || 'Eliminate untrusted taint flow into dynamic execution or SQL sinks.',
          extra: { astRule: hit.rule || 'python' },
        }));
      }
    }
  }

  return { filesScanned: files.length, findings, stats };
}

function evaluateAiFootprintDomain(ctx, targetDir, sbomInfo, notChecked) {
  const aiInvMod = loadCore(ctx, 'ai-inventory-ast');
  const bomRef = sbomInfo.sbom ? sbomInfo.sbom.serialNumber : undefined;
  if (aiInvMod && typeof aiInvMod.inventoryAiDirectory === 'function') {
    const inv = aiInvMod.inventoryAiDirectory(targetDir);
    for (const nc of inv.notChecked || []) {
      notChecked.push({ path: nc.path || '.', domain: 'aiFootprint', reason: nc.reason || 'not checked' });
    }
    const mcpServers = (inv.agentConfigs || []).reduce((acc, cfg) => acc + (Array.isArray(cfg.servers) ? cfg.servers.length : 0), 0);
    const s = inv.summary || {};
    return {
      inventory: inv,
      summary: {
        totalComponents: Number(s.totalAssets) || 0,
        aiPackages: Number(s.uniquePackageCount) || 0,
        modelReferences: Number(s.modelWeightCount) || 0,
        mcpServers,
        agentInstructions: (Number(s.promptTemplateCount) || 0) + (Number(s.agentConfigCount) || 0),
        sdkImports: Number(s.sdkImportCount) || 0,
        packages: (inv.packages || []).map((p) => ({ name: p.name, ecosystem: p.ecosystem, category: p.category })),
        sha256: sbomInfo.sbomSha256 || null,
        bomRef,
      },
    };
  }
  if (typeof ctx.generateAibom === 'function') {
    const bom = ctx.generateAibom(targetDir);
    const count = Array.isArray(bom && bom.components) ? bom.components.length : 0;
    return {
      inventory: null,
      summary: { totalComponents: count, aiPackages: count, modelReferences: 0, mcpServers: 0, agentInstructions: 0, sha256: sbomInfo.sbomSha256 || null, bomRef },
    };
  }
  const reason = 'ai-inventory-ast core module unavailable';
  notChecked.push({ path: '.', domain: 'aiFootprint', reason });
  return { inventory: null, summary: { status: 'NOT CHECKED', reason } };
}

function evaluateVexDomain(ctx, targetDir, repoName, advisories, opts, notChecked) {
  if (advisories && !Array.isArray(advisories) && typeof advisories === 'object' && advisories.status === 'NOT CHECKED') {
    const reason = advisories.reason || 'offline advisory feed unavailable';
    notChecked.push({ path: 'advisories', domain: 'reachableCves', reason });
    return { findings: [], dossierAdvisories: { status: 'NOT CHECKED', reason }, vexBom: null, result: null };
  }
  if (!Array.isArray(advisories) || advisories.length === 0) {
    return { findings: [], dossierAdvisories: [], vexBom: null, result: null };
  }

  const vexMod = loadCore(ctx, 'vex-reachability');
  if (!vexMod || typeof vexMod.analyzeDirectoryReachability !== 'function') {
    const reason = 'vex-reachability core module unavailable';
    notChecked.push({ path: 'advisories', domain: 'reachableCves', reason });
    return { findings: [], dossierAdvisories: { status: 'NOT CHECKED', reason }, vexBom: null, result: null };
  }

  const vexOpts = opts.timestamp ? { projectName: repoName, timestamp: opts.timestamp } : { projectName: repoName };
  const vexRes = vexMod.analyzeDirectoryReachability(targetDir, advisories, vexOpts);
  for (const nc of vexRes.notChecked || []) {
    notChecked.push({ path: nc.file || '.', domain: 'reachableCves', reason: nc.reason || 'not checked' });
  }

  const findings = [];
  const dossierAdvisories = [];
  for (const f of vexRes.findings || []) {
    const firstSite = Array.isArray(f.callSites) && f.callSites[0] ? f.callSites[0] : null;
    const callPath = firstSite ? `${firstSite.file}:${firstSite.line} -> ${firstSite.symbol}` : 'imported';
    const isExploitable = f.vexState === 'exploitable';
    const isTriage = f.vexState === 'in_triage';

    if (isExploitable || isTriage) {
      findings.push(makeFinding({
        ruleId: 'reachable-advisory-cve', prover: 'vex-reachability',
        file: firstSite ? firstSite.file : 'package-lock.json', line: firstSite ? firstSite.line : 1,
        blocking: isExploitable, basis: isExploitable ? 'vex-symbol-reachable' : 'vex-in-triage',
        message: `${f.id} (${f.vexState}) in ${f.packageName}@${f.version}: ${f.detail}`,
        suggestion: `Upgrade ${f.packageName}@${f.version} to a patched release and re-verify symbol reachability.`,
        extra: { cveId: f.id, package: f.packageName, version: f.version, vexState: f.vexState, callSites: f.callSites },
      }));
    }
    dossierAdvisories.push({
      id: f.id, package: f.packageName, version: f.version,
      severity: f.severity || (isExploitable ? 'high' : 'medium'),
      reachable: isExploitable || isTriage, vexStatus: f.vexState, callPath, summary: f.detail,
    });
  }

  return { findings, dossierAdvisories, vexBom: vexRes.bom || null, result: vexRes };
}

function buildDossierOutputs(ctx, params, notChecked) {
  const dossierMod = loadCore(ctx, 'data-room-dossier');
  if (!dossierMod || typeof dossierMod.buildExecutiveDossier !== 'function') {
    notChecked.push({ path: 'dossier', domain: 'dossier', reason: 'data-room-dossier core module unavailable' });
    return { dossier: null, markdown: null, html: null };
  }
  const dossier = dossierMod.buildExecutiveDossier({
    repo: params.repoName,
    commitSha: params.commitSha || 'unrecorded',
    generatedAt: params.timestamp || null,
    findings: params.astFindings,
    licenseRisks: params.licenseRisks,
    reachableAdvisories: params.dossierAdvisories,
    aibom: params.aiSummary,
    notChecked,
    provenance: { cyclonedxBomRef: params.sbom ? params.sbom.serialNumber : undefined, bomSha256: params.sbomSha256 || null },
  });
  return { dossier, markdown: dossierMod.renderDossierMarkdown(dossier), html: dossierMod.renderDossierHtml(dossier) };
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = typeof ctx.targetDir === 'string' && ctx.targetDir.trim()
      ? ctx.targetDir.trim()
      : (typeof ctx.target === 'string' && ctx.target.trim() ? ctx.target.trim() : '');

    if (!targetDir) {
      return {
        packId: PACK_ID, verdict: 'NOT CHECKED', filesScanned: 0, findings: [],
        notChecked: [{ path: '.', reason: 'missing targetDir' }], dossier: null, sbom: null, reports: {},
      };
    }

    const opts = ctx.options && typeof ctx.options === 'object' ? ctx.options : {};
    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-repo');
    const commitSha = ctx.commitSha || opts.commitSha || null;
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const advisories = ctx.advisories !== undefined ? ctx.advisories : opts.advisories;
    const notChecked = [];

    const budget = Number.isFinite(opts.timeBudgetMs) && opts.timeBudgetMs > 0 ? opts.timeBudgetMs : DD_TIME_BUDGET_MS;
    const deadlineMs = Date.now() + budget;
    const lic = evaluateLicenseDomain(ctx, targetDir, repoName, { ...opts, timestamp, deadlineMs }, notChecked);
    const astMark = notChecked.length;
    const ast = evaluateAstDomain(ctx, targetDir, notChecked, { maxFiles: opts.maxFiles, deadlineMs });
    // Coverage is stated from counts, never inferred: files read, matching files never read, and files
    // read but not analysable (oversize, minified, unreadable).
    const astNotChecked = notChecked.slice(astMark).filter((nc) => nc.path !== '.').length;
    const coverage = {
      codeFilesRead: ast.stats.read, codeFilesNotRead: ast.stats.notRead, codeFilesNotAnalysable: astNotChecked,
      sbomComponents: lic.graph ? lic.graph.summary.totalPackages : 0,
      complete: !ast.stats.truncated && astNotChecked === 0,
      note: ast.stats.timedOut ? 'PARTIAL: time budget exhausted' : (ast.stats.truncated ? 'PARTIAL: file limit reached' : (astNotChecked > 0 ? 'PARTIAL: some files not analysable' : 'full')),
    };
    const ai = evaluateAiFootprintDomain(ctx, targetDir, lic, notChecked);
    const vex = evaluateVexDomain(ctx, targetDir, repoName, advisories, { ...opts, timestamp }, notChecked);

    const findings = [...lic.findings, ...ast.findings, ...vex.findings].sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId),
    );
    const remediationEstimate = estimateRemediation(findings);
    const blockingFindings = findings.filter((f) => f.decision.effect === 'block');
    const advisoryFindings = findings.filter((f) => f.decision.effect !== 'block');
    const dossierOut = buildDossierOutputs(ctx, {
      repoName, commitSha, timestamp, astFindings: ast.findings, licenseRisks: lic.licenseRisks,
      dossierAdvisories: vex.dossierAdvisories, aiSummary: ai.summary, sbom: lic.sbom, sbomSha256: lic.sbomSha256,
    }, notChecked);

    let verdict = 'PASSED';
    if (blockingFindings.length > 0 || (dossierOut.dossier && dossierOut.dossier.verdict === 'BLOCKED')) verdict = 'BLOCKED';
    else if (notChecked.length > 0 || (dossierOut.dossier && dossierOut.dossier.verdict === 'NOT CHECKED')) verdict = 'NOT CHECKED';
    else if (advisoryFindings.length > 0 || (dossierOut.dossier && dossierOut.dossier.verdict === 'ADVISORY')) verdict = 'ADVISORY';

    const canonical = {
      packId: PACK_ID,
      packVersion: PACK_VERSION,
      verdict,
      summary: {
        dir: targetDir,
        filesScanned: ast.filesScanned,
        lockfilesParsed: lic.graph ? lic.graph.parsedFiles.length : 0,
        totalPackages: lic.graph ? lic.graph.summary.totalPackages : 0,
        strongCopyleft: lic.graph ? lic.graph.summary.strongCopyleft : 0,
        weakCopyleft: lic.graph ? lic.graph.summary.weakCopyleft : 0,
        totalFindings: findings.length,
        blockingCount: blockingFindings.length,
        advisoryCount: advisoryFindings.length,
        notCheckedCount: notChecked.length,
      },
      findings,
      notChecked,
      coverage,
      remediationEstimate,
      aibomSummary: ai.summary && ai.summary.status !== 'NOT CHECKED' ? ai.summary : null,
    };

    const sarifJson = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['sarif']).sarif : null;
    const reports = {
      md: dossierOut.markdown === null ? null : `${dossierOut.markdown}${renderEstimateMarkdown(remediationEstimate)}`,
      html: dossierOut.html,
      json: `${JSON.stringify({ ...canonical, dossier: dossierOut.dossier }, null, 2)}\n`,
      sarif: sarifJson,
      cyclonedx: lic.sbomJson,
    };

    return {
      ...canonical,
      filesScanned: ast.filesScanned,
      licenseGraph: lic.graph,
      aiFootprint: ai.inventory ? ai.inventory.summary : ai.summary,
      vexReachability: vex.result,
      sbom: lic.sbom,
      sbomSha256: lic.sbomSha256,
      vexBom: vex.vexBom,
      dossier: dossierOut.dossier,
      reports,
    };
  },
});
