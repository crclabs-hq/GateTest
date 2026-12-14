'use strict';

/**
 * WordPress.org Plugin Reinstatement & Pre-Release Certification Pack
 * (`packs/wordpress-plugin-cert`). Zero-egress orchestration via CoreContext.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');

const PACK_ID = 'wordpress-plugin-cert';
const PACK_VERSION = '1.0.0';
const WP_CERT_MAX_FILES = 100000;
const REPORT_FORMATS = ['md', 'html', 'json', 'sarif'];
const NETWORK_COPYLEFT_RE = /^(?:AGPL|SSPL|EUPL|CPAL|OSL)\b/i;
const README_TITLE_RE = /^===\s*\S[^\r\n]*===/m;
const REST_OPEN_RULES = new Set(['wp-php:rest-open-permission-callback', 'wp-php:rest-open-mutating-route']);
const astSeenKey = (file, line, rule, message) => (REST_OPEN_RULES.has(rule) ? `${file}|${line}|rest-open` : `${file}|${line}|${rule}|${message || ''}`);

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const normLine = (n) => (Number.isInteger(n) && n >= 1 ? n : 1);
const resolveTarget = (ctx, arg) => [arg, ctx.targetDir, ctx.target].find((v) => typeof v === 'string' && v.trim())?.trim() || '';

function makeFinding(f) {
  const blocking = f.blocking === true;
  return {
    ruleId: f.ruleId, prover: f.prover || PACK_ID,
    file: String(f.file || 'plugin.php').replace(/\\/g, '/').replace(/^\/+/, ''),
    line: normLine(f.line), message: f.message, suggestion: f.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory', severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: f.basis || (blocking ? 'wp-cert-proven' : 'wp-cert-advisory') },
    ...(f.extra || {}),
  };
}

function pushNotChecked(list, pathStr, domain, reason) {
  const rec = { path: String(pathStr || '.'), domain: String(domain || 'wordpressPluginCert'), reason: String(reason || 'not checked') };
  if (!list.some((x) => x.path === rec.path && x.reason === rec.reason)) list.push(rec);
}

function runPhpAstChecks(ctx, phpFiles, findings, seenAst, notChecked, targetDir) {
  const analyzePhp = typeof ctx.analyzePhpSource === 'function'
    ? ctx.analyzePhpSource
    : (typeof ctx.analyzePhpWordPress === 'function' ? ctx.analyzePhpWordPress : null);
  if (!analyzePhp) {
    pushNotChecked(notChecked, '.', 'phpAst', 'PHP AST prover unavailable in CoreContext');
    return { status: 'NOT CHECKED', blocking: 0 };
  }
  let blocking = 0;
  const astFor = typeof ctx.phpAstContext === 'function' ? ctx.phpAstContext(targetDir, phpFiles) : () => ({});
  for (const file of phpFiles) {
    try {
      const res = analyzePhp(file.content, file.relPath, astFor(file.relPath));
      for (const hit of (res && res.findings) || []) {
        const line = normLine(hit.line);
        const origRule = String(hit.rule || 'wp-php:security');
        const key = astSeenKey(file.relPath, line, origRule, hit.message);
        if (seenAst.has(key)) continue;
        seenAst.add(key);
        blocking += 1;
        findings.push(makeFinding({
          ruleId: 'wp-cert-php-security', prover: 'ast-php', file: file.relPath, line, blocking: true, basis: 'ast-php-proven',
          message: `[${origRule}] ${hit.message || 'PHP WordPress security vulnerability detected'}`,
          suggestion: hit.suggestion || 'Apply parameterized queries, capability checks, nonces, and output escaping.',
          extra: { originalRuleId: origRule },
        }));
      }
    } catch (err) {
      pushNotChecked(notChecked, file.relPath, 'phpAst', `PHP AST analysis failed: ${err.message}`);
    }
  }
  return { status: blocking > 0 ? 'BLOCKED' : 'PASSED', blocking };
}

function runReleaseCertifier(ctx, targetDir, txtFiles, opts, findings, seenAst, notChecked) {
  const certMod = loadCore(ctx, 'wp-release-certifier');
  if (!certMod || typeof certMod.certifyWordPressPlugin !== 'function') {
    pushNotChecked(notChecked, '.', 'releaseCertifier', 'wp-release-certifier core module unavailable');
    return { status: 'NOT CHECKED', certRes: null, blocking: 0, advisory: 0 };
  }
  const certOpts = { maxFiles: opts.maxFiles || WP_CERT_MAX_FILES };
  const previousDir = opts.previousDir || opts.prevDir || ctx.previousDir || ctx.prevDir || null;
  if (previousDir) certOpts.previousDir = previousDir;
  if (opts.privateKeyPem || ctx.privateKeyPem) certOpts.privateKeyPem = opts.privateKeyPem || ctx.privateKeyPem;
  if (opts.issuedAt || ctx.timestamp) certOpts.issuedAt = opts.issuedAt || ctx.timestamp;

  const certRes = certMod.certifyWordPressPlugin(targetDir, certOpts);
  for (const nc of certRes.notChecked || []) pushNotChecked(notChecked, nc.path, 'releaseCertifier', nc.reason);

  let blocking = 0;
  let advisory = 0;
  for (const hit of certRes.blockingFindings || []) {
    const line = normLine(hit.line);
    if (hit.source === 'php-ast' && seenAst.has(astSeenKey(hit.file, line, hit.ruleId, hit.message))) continue;
    blocking += 1;
    findings.push(makeFinding({
      ruleId: hit.source === 'php-ast' ? 'wp-cert-php-security' : 'wp-cert-release-readiness',
      prover: 'wp-release-certifier', file: hit.file, line, blocking: true,
      basis: hit.source === 'n-1-diff' ? 'wp-diff-proven' : 'wp-cert-proven',
      message: `[${hit.ruleId}] ${hit.message}`, suggestion: hit.remediation,
      extra: { originalRuleId: hit.ruleId, source: hit.source || 'wp-release-certifier' },
    }));
  }

  for (const hit of certRes.advisoryFindings || []) {
    const line = normLine(hit.line);
    if (hit.source === 'php-ast' && seenAst.has(astSeenKey(hit.file, line, hit.ruleId, hit.message))) continue;
    const isLicenseRule = hit.ruleId === 'wp-cert:license-gpl-compatibility';
    const explicitIncompatible = isLicenseRule && Boolean(certRes.headers && certRes.headers.license)
      && Boolean(certRes.licenseCheck && !certRes.licenseCheck.compatible);
    if (explicitIncompatible) blocking += 1;
    else advisory += 1;
    findings.push(makeFinding({
      ruleId: isLicenseRule ? 'wp-cert-license-gpl' : (hit.source === 'php-ast' ? 'wp-cert-php-security' : 'wp-cert-release-readiness'),
      prover: 'wp-release-certifier', file: hit.file, line,
      blocking: explicitIncompatible, basis: explicitIncompatible ? 'wp-license-incompatible' : 'wp-cert-hygiene',
      message: `[${hit.ruleId}] ${hit.message}`, suggestion: hit.remediation, extra: { originalRuleId: hit.ruleId },
    }));
  }

  const readme = txtFiles.find((f) => f.relPath.toLowerCase() === 'readme.txt');
  if (!readme || !README_TITLE_RE.test(readme.content)) {
    advisory += 1;
    const missing = !readme;
    findings.push(makeFinding({
      ruleId: 'wp-cert-release-readiness', prover: 'wp-release-certifier', file: missing ? 'readme.txt' : readme.relPath, line: 1,
      blocking: false, basis: missing ? 'wp-readme-missing' : 'wp-readme-header',
      message: missing ? 'Missing WordPress.org root readme.txt plugin manifest.' : 'WordPress.org readme.txt lacks a valid "=== Plugin Name ===" header.',
      suggestion: 'Provide a root readme.txt starting with "=== Plugin Name ===" per WordPress.org guidelines.',
      extra: { originalRuleId: missing ? 'wp-cert:missing-readme' : 'wp-cert:invalid-readme-header' },
    }));
  }

  const status = blocking > 0 ? 'BLOCKED' : (certRes.verdict === 'NOT CHECKED' ? 'NOT CHECKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  return { status, certRes, blocking, advisory };
}

function runLicenseGraphCheck(ctx, targetDir, opts, findings, notChecked) {
  const licenseMod = loadCore(ctx, 'license-graph');
  if (!licenseMod || typeof licenseMod.analyzeLicenseGraph !== 'function') {
    pushNotChecked(notChecked, '.', 'licenseGraph', 'license-graph core module unavailable');
    return { status: 'NOT CHECKED', composerLockfiles: 0, packages: 0, blocking: 0, advisory: 0 };
  }
  const graph = licenseMod.analyzeLicenseGraph(targetDir, { maxDepth: 4 });
  for (const nc of graph.notChecked || []) {
    if (String(nc.file || '').endsWith('composer.lock')) pushNotChecked(notChecked, nc.file, 'licenseGraph', `composer.lock: ${nc.reason}`);
  }
  const composerLocks = (graph.parsedFiles || []).filter((f) => f.endsWith('composer.lock'));
  if (composerLocks.length === 0) return { status: 'PASSED', composerLockfiles: 0, packages: 0, blocking: 0, advisory: 0 };

  const composerPkgs = (graph.packages || []).filter((p) => p.ecosystem === 'composer');
  let blocking = 0;
  let advisory = 0;
  for (const item of graph.findings || []) {
    if (item.ecosystem !== 'composer') continue;
    const shouldBlock = item.category === 'strong-copyleft'
      && (Boolean(opts.blockAllStrongCopyleft) || NETWORK_COPYLEFT_RE.test(String(item.license || '')));
    if (shouldBlock) blocking += 1;
    else advisory += 1;
    const trail = Array.isArray(item.hopPath) && item.hopPath.length > 0 ? item.hopPath.join(' -> ') : `${item.package}@${item.version}`;
    findings.push(makeFinding({
      ruleId: 'wp-cert-license-gpl', prover: 'license-graph', file: item.lockfile || 'composer.lock', line: 1,
      blocking: shouldBlock, basis: shouldBlock ? 'license-graph-proven' : 'license-graph-advisory',
      message: `Composer dependency ${item.package}@${item.version} uses ${item.license} (${item.category}) via ${trail}`,
      suggestion: shouldBlock
        ? 'Replace GPLv2-incompatible network-copyleft Composer dependency before WordPress.org submission.'
        : 'Confirm Composer dependency license compatibility with WordPress.org GPLv2+ distribution requirements.',
      extra: { originalRuleId: item.rule, license: item.license, package: item.package },
    }));
  }
  return { status: blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'), composerLockfiles: composerLocks.length, packages: composerPkgs.length, blocking, advisory };
}

function runComplianceCorrelation(ctx, pluginName, findings, states, timestamp, notChecked) {
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  if (!correlatorMod || typeof correlatorMod.correlateComplianceFindings !== 'function') {
    pushNotChecked(notChecked, '.', 'complianceCorrelator', 'compliance-correlator core module unavailable');
    return { correlated: null, correlatedMarkdown: '', frameworks: [], frameworkFindings: [] };
  }
  const gatetestFindings = findings.map((f) => ({
    ruleId: f.originalRuleId || f.ruleId, file: f.file, line: f.line, tool: f.prover, message: f.message,
    severity: f.decision.effect === 'block' ? 'high' : 'low',
    standing: f.decision.effect === 'block' ? 'BLOCKED' : 'ADVISORY',
  }));
  const correlated = correlatorMod.correlateComplianceFindings({ gatetestFindings }, { subject: pluginName, generatedAt: timestamp || undefined });
  const correlatedMarkdown = typeof correlatorMod.renderCorrelatedMarkdown === 'function' ? correlatorMod.renderCorrelatedMarkdown(correlated) : '';

  const excludeSoc2 = typeof ctx.excludeSoc2 === 'function'
    ? ctx.excludeSoc2
    : (list) => (Array.isArray(list) ? list : []);
  const buildRollup = typeof ctx.buildRollup === 'function' ? ctx.buildRollup : null;
  const engagementMod = loadCore(ctx, 'compliance-engagement');
  const frameworks = [];
  const frameworkFindings = [];
  if (engagementMod && typeof engagementMod.buildComplianceReadinessDossier === 'function') {
    const dossier = engagementMod.buildComplianceReadinessDossier({
      staticAudit: { status: states.staticStatus, detail: 'WordPress PHP AST and release certification checks' },
      sbomVex: { status: states.licenseStatus, detail: 'WordPress plugin GPL and Composer license graph checks' },
      attestationsVerified: states.hasDsse ? { status: 'PASSED', detail: 'Ed25519 DSSE certification signed' } : undefined,
    }, { generatedAt: timestamp || undefined });
    for (const fw of excludeSoc2(dossier.frameworks)) {
      const blockedControls = fw.controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
      const advisoryControls = fw.controls.filter((c) => c.status === 'ADVISORY').map((c) => c.controlId);
      frameworks.push({ id: fw.id, name: fw.name, status: fw.status, blockedControls, advisoryControls, summary: fw.summary });
      const impacted = [...blockedControls, ...advisoryControls];
      const rollup = impacted.length > 0 && buildRollup ? buildRollup({
        ruleId: 'wp-cert-compliance-gap', prover: 'compliance-correlator', basis: 'compliance-framework-mapping',
        message: `${fw.id} (${fw.name}) impacted controls: ${impacted.join(', ')}`,
        suggestion: `Resolve underlying PHP security, release readiness, or license findings mapped to ${fw.id}.`,
        extra: { frameworkId: fw.id, blockedControls, advisoryControls },
      }, findings) : null;
      if (rollup) frameworkFindings.push(rollup);
    }
  }
  return { correlated, correlatedMarkdown, frameworks, frameworkFindings };
}

function renderArtifacts(ctx, canonical, audience, extras = {}) {
  const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, REPORT_FORMATS, { audience: audience || 'dual' }) : {};
  return {
    reports,
    artifacts: {
      reports, remediationMarkdown: extras.remediationMarkdown || '', correlatedMarkdown: extras.correlatedMarkdown || '',
      inventoryDigest: extras.inventoryDigest || null, dsse: extras.dsse || null,
    },
  };
}

function makeNotCheckedResponse(ctx, targetDir, audience, notChecked) {
  const summary = { dir: targetDir || '', filesScanned: 0, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: notChecked.length };
  const canonical = { packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', summary, findings: [], notChecked };
  return { ...canonical, filesScanned: 0, certification: null, compliance: null, ...renderArtifacts(ctx, canonical, audience) };
}

module.exports = definePack({
  id: PACK_ID,
  version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = resolveTarget(ctx, targetDirArg);
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    const notChecked = [];

    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      pushNotChecked(notChecked, '.', 'wordpressPluginCert', 'Missing targetDir or CoreContext.collectRepoFiles');
      return makeNotCheckedResponse(ctx, targetDir, opts.audience, notChecked);
    }

    const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : WP_CERT_MAX_FILES;
    const stats = {};
    const collected = ctx.collectRepoFiles(targetDir, { extensions: ['.php', '.txt'], notChecked, stats, maxFiles });
    const phpFiles = collected.filter((f) => f.ext === '.php');
    const txtFiles = collected.filter((f) => f.ext === '.txt');
    if (phpFiles.length === 0) {
      pushNotChecked(notChecked, '.', 'wordpressPluginCert', 'No PHP plugin files found in target directory');
      return makeNotCheckedResponse(ctx, targetDir, opts.audience, notChecked);
    }

    const findings = [];
    const seenAst = new Set();
    const phpAst = runPhpAstChecks(ctx, phpFiles, findings, seenAst, notChecked, targetDir);
    const cert = runReleaseCertifier(ctx, targetDir, txtFiles, { ...opts, maxFiles }, findings, seenAst, notChecked);
    const license = runLicenseGraphCheck(ctx, targetDir, opts, findings, notChecked);

    const pluginName = (cert.certRes && cert.certRes.headers && cert.certRes.headers.pluginName)
      || opts.pluginName || ctx.repo || path.basename(path.resolve(targetDir));
    const licenseHasBlock = findings.some((f) => f.ruleId === 'wp-cert-license-gpl' && f.decision.effect === 'block');
    const licenseHasAdv = findings.some((f) => f.ruleId === 'wp-cert-license-gpl' && f.decision.effect !== 'block');
    const staticStatus = (phpAst.blocking + cert.blocking) > 0 ? 'BLOCKED' : (cert.advisory > 0 ? 'ADVISORY' : phpAst.status);
    const licenseStatus = licenseHasBlock ? 'BLOCKED' : (licenseHasAdv ? 'ADVISORY' : license.status);

    const compliance = runComplianceCorrelation(ctx, pluginName, findings, {
      staticStatus, licenseStatus, hasDsse: Boolean(cert.certRes && cert.certRes.dsse),
    }, opts.timestamp || ctx.timestamp || null, notChecked);
    findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));

    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
    const summary = {
      dir: targetDir, pluginName, filesScanned: phpFiles.length,
      totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length,
      domains: { phpSecurity: phpAst.status, releaseReadiness: cert.status, licenseGpl: licenseStatus },
      frameworksEvaluated: compliance.frameworks.length,
      findingsDigest: compliance.correlated ? compliance.correlated.findingsDigest : null,
      inventoryDigest: cert.certRes ? cert.certRes.inventoryDigest : null,
    };
    const coverage = {
      phpFilesRead: phpFiles.length,
      filesNotRead: Number(stats.notRead) || 0,
      truncated: Boolean(stats.truncated),
      complete: !stats.truncated && notChecked.length === 0,
    };
    const canonical = { packId: PACK_ID, packVersion: PACK_VERSION, verdict, summary, coverage, findings, rollups: compliance.frameworkFindings, notChecked };
    const rendered = renderArtifacts(ctx, canonical, opts.audience, {
      remediationMarkdown: cert.certRes ? cert.certRes.remediationMarkdown : '',
      correlatedMarkdown: compliance.correlatedMarkdown,
      inventoryDigest: cert.certRes ? cert.certRes.inventoryDigest : null,
      dsse: cert.certRes ? cert.certRes.dsse : null,
    });
    return {
      ...canonical, filesScanned: phpFiles.length,
      certification: cert.certRes ? {
        verdict: cert.certRes.verdict, headers: cert.certRes.headers, licenseCheck: cert.certRes.licenseCheck,
        inventoryDigest: cert.certRes.inventoryDigest, diffVerdict: cert.certRes.diffAudit ? cert.certRes.diffAudit.verdict : null,
      } : null,
      compliance: { findingsDigest: compliance.correlated ? compliance.correlated.findingsDigest : null, frameworks: compliance.frameworks },
      ...rendered,
    };
  },
});
