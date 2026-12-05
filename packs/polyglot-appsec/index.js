'use strict';

/**
 * Enterprise Polyglot Application Security Audit Pack (`packs/polyglot-appsec`).
 *
 * Strictly zero-egress plugin pack wrapping GateTest's deterministic polyglot
 * AST/CFG security provers (`go-ast-prover`, `rust-ast-prover`, `java-ast-prover`,
 * `csharp-ast-prover`, `ast-python`, `cfg-taint`) and compliance correlation
 * engines (`compliance-correlator`, `compliance-engagement`) through CoreContext.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup, excludeSoc2 } = require('../../src/core/report-renderer');

const PACK_ID = 'polyglot-appsec';
const PACK_VERSION = '1.0.0';
const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const DISCOVERY_EXTS = ['.go', '.rs', '.java', '.cs', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'];
const DOMAIN_KEYS = ['go', 'rust', 'java', 'csharp', 'python', 'jsTs'];

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (relPath) => path.basename(String(relPath || '')).toLowerCase();
const emptyDomains = () => Object.fromEntries(DOMAIN_KEYS.map((k) => [k, 'NOT CHECKED']));

function inferCwe(ruleOrSink) {
  const key = String(ruleOrSink || '').toLowerCase();
  if (key.includes('sql')) return 'CWE-89';
  if (key.includes('exec') || key.includes('cmd') || key.includes('command')) return 'CWE-78';
  if (key.includes('path') || key.includes('traversal')) return 'CWE-22';
  if (key.includes('tls') || key.includes('cert')) return 'CWE-295';
  if (key.includes('crypto') || key.includes('hash')) return 'CWE-327';
  if (key.includes('xxe') || key.includes('xml')) return 'CWE-611';
  if (key.includes('deser') || key.includes('pickle') || key.includes('yaml')) return 'CWE-502';
  if (key.includes('eval') || key.includes('code')) return 'CWE-94';
  if (key.includes('xss') || key.includes('html')) return 'CWE-79';
  if (key.includes('redirect')) return 'CWE-601';
  if (key.includes('ssrf')) return 'CWE-918';
  return null;
}

function makeFinding(fields) {
  const blocking = fields.blocking === true;
  return {
    ruleId: fields.ruleId,
    prover: fields.prover || PACK_ID,
    file: fields.file || 'polyglot-appsec.json',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1,
    message: fields.message,
    suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory',
    severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(fields.extra || {}),
  };
}

function domainStatusFrom(findings, evaluated) {
  if (findings.some((f) => f.decision.effect === 'block')) return 'BLOCKED';
  if (evaluated === 0) return 'NOT CHECKED';
  return findings.length > 0 ? 'ADVISORY' : 'PASSED';
}

function classifySourceFiles(files) {
  const buckets = { go: [], rust: [], java: [], csharp: [], python: [], jsTs: [] };
  for (const file of files) {
    const ext = String(file.ext || path.extname(file.relPath || '')).toLowerCase();
    if (ext === '.go') {
      if (!baseLower(file.relPath).endsWith('_test.go')) buckets.go.push(file);
    } else if (ext === '.rs') buckets.rust.push(file);
    else if (ext === '.java') buckets.java.push(file);
    else if (ext === '.cs') buckets.csharp.push(file);
    else if (ext === '.py') buckets.python.push(file);
    else if (JS_TS_EXTS.has(ext)) buckets.jsTs.push(file);
  }
  return buckets;
}

function runLanguageDomain(files, notChecked, cfg) {
  if (files.length === 0) return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  const analyzer = cfg.resolveAnalyzer();
  if (typeof analyzer !== 'function') {
    notChecked.push({ path: files[0].relPath, domain: cfg.domain, reason: cfg.unavailableReason });
    return { status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 };
  }
  const findings = [];
  const correlatorInput = [];
  let evaluated = 0;

  for (const file of files) {
    if (typeof file.content !== 'string' || file.content.trim().length === 0) {
      notChecked.push({ path: file.relPath, domain: cfg.domain, reason: `Empty ${cfg.label} source` });
      continue;
    }
    const res = analyzer(file.content, file.relPath);
    const badReason = cfg.checkResult ? cfg.checkResult(res) : null;
    if (badReason) {
      notChecked.push({ path: file.relPath, domain: cfg.domain, reason: badReason });
      continue;
    }
    evaluated += 1;
    for (const reason of (res && res.notChecked) || []) notChecked.push({ path: file.relPath, domain: cfg.domain, reason });
    for (const hit of (res && res.findings) || []) {
      const norm = cfg.mapHit(hit, file);
      const cwe = norm.cwe || inferCwe(norm.originalRuleId);
      findings.push(makeFinding({
        ruleId: cfg.packRuleId,
        prover: cfg.prover,
        file: file.relPath,
        line: norm.line,
        blocking: norm.blocking,
        basis: norm.blocking ? `${cfg.basisPrefix}-proven` : `${cfg.basisPrefix}-advisory`,
        message: `[${norm.originalRuleId}] ${norm.message}`,
        suggestion: norm.suggestion || null,
        extra: { originalRuleId: norm.originalRuleId, language: cfg.language, cwe, ...(norm.extra || {}) },
      }));
      correlatorInput.push({
        ruleId: norm.originalRuleId,
        file: file.relPath,
        line: Number.isInteger(norm.line) && norm.line >= 1 ? norm.line : 1,
        severity: norm.blocking ? 'high' : 'medium',
        standing: norm.blocking ? 'BLOCKED' : 'ADVISORY',
        cwe,
        message: norm.message,
        tool: cfg.prover,
      });
    }
  }
  return { status: domainStatusFrom(findings, evaluated), findings, correlatorInput, evaluated };
}

function buildDomainConfigs(ctx) {
  return {
    go: {
      domain: 'go', label: 'Go', language: 'go', packRuleId: 'polyglot-go-ast-security',
      prover: 'go-ast-prover', basisPrefix: 'go-ast', unavailableReason: 'go-ast-prover core module unavailable',
      resolveAnalyzer: () => { const m = loadCore(ctx, 'go-ast-prover'); return m && m.analyzeGoSource; },
      checkResult: (r) => (!r || r.status === 'NOT CHECKED' ? ((r && r.reason) || 'Go source could not be analyzed') : null),
      mapHit: (h) => ({
        originalRuleId: h.rule || 'go-ast-finding', line: h.line, blocking: h.standing !== 'ADVISORY',
        message: h.message, suggestion: h.suggestion, extra: { source: h.source || null, sink: h.sink || null },
      }),
    },
    rust: {
      domain: 'rust', label: 'Rust', language: 'rust', packRuleId: 'polyglot-rust-ast-security',
      prover: 'rust-ast-prover', basisPrefix: 'rust-ast', unavailableReason: 'rust-ast-prover core module unavailable',
      resolveAnalyzer: () => { const m = loadCore(ctx, 'rust-ast-prover'); return m && m.scanRustSource; },
      mapHit: (h) => ({
        originalRuleId: h.ruleId || 'rust-ast-finding', line: h.line, blocking: h.standing !== 'ADVISORY',
        cwe: h.cwe || null, message: h.message, extra: { evidence: h.evidence || null },
        suggestion: 'Remediate with parameterized SQL, direct argv execution, TLS verification, or canonicalized path containment.',
      }),
    },
    java: {
      domain: 'java', label: 'Java', language: 'java', packRuleId: 'polyglot-java-ast-security',
      prover: 'java-ast-prover', basisPrefix: 'java-ast', unavailableReason: 'java-ast-prover core module unavailable',
      resolveAnalyzer: () => { const m = loadCore(ctx, 'java-ast-prover'); return m && m.scanJavaSource; },
      mapHit: (h) => ({
        originalRuleId: h.ruleId || h.rule || 'java-ast-finding', line: h.line, blocking: h.status !== 'ADVISORY',
        cwe: h.cwe || null, message: h.message, suggestion: h.suggestion || null,
      }),
    },
    csharp: {
      domain: 'csharp', label: 'C#', language: 'csharp', packRuleId: 'polyglot-csharp-ast-security',
      prover: 'csharp-ast-prover', basisPrefix: 'csharp-ast', unavailableReason: 'csharp-ast-prover core module unavailable',
      resolveAnalyzer: () => { const m = loadCore(ctx, 'csharp-ast-prover'); return m && m.scanCSharpSource; },
      checkResult: (r) => (!r || r.status === 'NOT CHECKED' ? ((r && r.reason) || 'C# source could not be analyzed') : null),
      mapHit: (h) => ({
        originalRuleId: h.ruleId || 'csharp-ast-finding', line: h.line, blocking: h.status !== 'ADVISORY',
        cwe: h.cwe || null, message: h.message, suggestion: h.remediation || null,
      }),
    },
    python: {
      domain: 'python', label: 'Python', language: 'python', packRuleId: 'polyglot-python-ast-security',
      prover: 'ast-python', basisPrefix: 'python-ast', unavailableReason: 'CoreContext Python AST prover unavailable',
      resolveAnalyzer: () => (typeof ctx.analyzePythonSource === 'function' ? ctx.analyzePythonSource : ctx.analyzePythonSecurity),
      mapHit: (h) => ({
        originalRuleId: h.rule || 'python:ast-security', line: h.line, blocking: true,
        message: h.message, suggestion: h.suggestion || null, extra: { source: h.source || null, sink: h.sink || null },
      }),
    },
    jsTs: {
      domain: 'jsTs', label: 'JS/TS', language: 'js-ts', packRuleId: 'polyglot-jsts-cfg-taint',
      prover: 'cfg-taint', basisPrefix: 'jsts-cfg-taint', unavailableReason: 'CoreContext JS/TS CFG taint prover unavailable',
      resolveAnalyzer: () => (typeof ctx.analyzeJsCfgTaint === 'function' ? ctx.analyzeJsCfgTaint : ctx.analyzeJsTaint),
      checkResult: (r) => (!r || r.status !== 'analyzed' ? ((r && (r.error || r.status)) || 'JS/TS AST parse failed') : null),
      mapHit: (h) => {
        const sink = String(h.sink || 'taint-sink');
        const src = h.source || 'untrusted-input';
        return {
          originalRuleId: `jsts:${sink}`, line: h.line, blocking: true,
          message: `Untrusted input (${src}) reaches ${sink} sink via CFG dataflow`,
          suggestion: 'Validate or sanitize untrusted input before passing it into SQL, command, path, redirect, or HTML sinks.',
          extra: { source: src, sink },
        };
      },
    },
  };
}

function buildComplianceMapping(ctx, params) {
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  const engagementMod = loadCore(ctx, 'compliance-engagement');
  const correlated = correlatorMod && typeof correlatorMod.correlateComplianceFindings === 'function'
    ? correlatorMod.correlateComplianceFindings(
      { gatetestFindings: params.correlatorInput },
      { subject: params.repoName, generatedAt: params.timestamp || undefined },
    )
    : null;

  const evidence = {
    staticAudit: {
      status: params.staticStatus,
      detail: `${params.evaluatedFiles} polyglot source file(s) audited across ${params.evaluatedDomains} language domain(s)`,
    },
  };
  const dossier = engagementMod && typeof engagementMod.buildComplianceReadinessDossier === 'function'
    ? engagementMod.buildComplianceReadinessDossier(evidence, { generatedAt: params.timestamp || undefined })
    : null;

  const frameworkFindings = [];
  const frameworkMatrix = [];
  for (const fw of excludeSoc2(dossier && dossier.frameworks)) {
    const blockedControls = fw.controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
    const advisoryControls = fw.controls
      .filter((c) => c.status === 'ADVISORY' || (params.staticStatus === 'ADVISORY' && c.evidenceKeys.includes('staticAudit')))
      .map((c) => c.controlId);
    frameworkMatrix.push({
      id: fw.id, name: fw.name, status: fw.status, blockedControls, advisoryControls, summary: fw.summary, controls: fw.controls,
    });
    const impacted = [...blockedControls, ...advisoryControls];
    const rollup = impacted.length > 0 ? buildRollup({
      ruleId: 'compliance-framework-gap', prover: 'compliance-correlator', basis: 'compliance-control-mapping',
      message: `${fw.id} (${fw.name}) has application security control gap(s): ${impacted.join(', ')}`,
      suggestion: `Remediate underlying polyglot AST/CFG findings mapped to ${fw.id} controls (${impacted.join(', ')}).`,
      extra: { frameworkId: fw.id, blockedControls, advisoryControls },
    }, params.findings) : null;
    if (rollup) frameworkFindings.push(rollup);
  }
  const readinessMd = dossier && engagementMod && typeof engagementMod.renderComplianceReadinessMarkdown === 'function'
    ? engagementMod.renderComplianceReadinessMarkdown({ ...dossier, frameworks: excludeSoc2(dossier.frameworks) }) : '';
  const correlatedMd = correlated && correlatorMod && typeof correlatorMod.renderCorrelatedMarkdown === 'function'
    ? correlatorMod.renderCorrelatedMarkdown(correlated) : '';
  return { correlated, dossier, frameworkFindings, frameworkMatrix, readinessMd, correlatedMd };
}

function buildPlainHeadline(verdict, blockingCount, advisoryCount, notCheckedCount, evaluatedFiles) {
  if (verdict === 'BLOCKED') return `Polyglot AppSec audit blocked: ${blockingCount} proven AST/CFG vulnerability finding(s) require remediation.`;
  if (verdict === 'NOT CHECKED') return `Verification incomplete: ${notCheckedCount} polyglot source check(s) could not be completed.`;
  if (verdict === 'ADVISORY') return `Advisory review required: 0 blocking vulnerabilities across ${evaluatedFiles} file(s), with ${advisoryCount} advisory item(s).`;
  return `All evaluated polyglot AST/CFG security checks passed across ${evaluatedFiles} source file(s) with 0 blocking issues.`;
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
    const opts = {
      ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}),
      ...(optsArg && typeof optsArg === 'object' ? optsArg : {}),
    };

    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [],
        notChecked: [{ path: '.', domain: 'polyglotAppsec', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }],
        domains: emptyDomains(), scorecard: null, complianceDossier: null, correlated: null, reports: {},
      };
    }

    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-system');
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const notChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { extensions: DISCOVERY_EXTS, notChecked });
    const buckets = classifySourceFiles(files);
    const discoveredCount = DOMAIN_KEYS.reduce((acc, k) => acc + buckets[k].length, 0);

    if (discoveredCount === 0) {
      notChecked.push({ path: '.', domain: 'polyglotAppsec', reason: 'No supported polyglot source files discovered in target directory' });
      const domains = emptyDomains();
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: files.length, findings: [],
        notChecked, domains,
        scorecard: {
          packId: PACK_ID, verdict: 'NOT CHECKED', overallReadiness: 'NOT CHECKED', frameworks: [], domains,
          audiences: {
            'plain-english': { headline: buildPlainHeadline('NOT CHECKED', 0, 0, notChecked.length, 0), markdown: '' },
            auditor: { markdown: '', findingsDigest: null, corroboratedCount: 0, deduplicatedCount: 0 },
          },
        },
        complianceDossier: null, correlated: null, reports: {},
      };
    }

    const configs = buildDomainConfigs(ctx);
    const results = Object.fromEntries(DOMAIN_KEYS.map((k) => [k, runLanguageDomain(buckets[k], notChecked, configs[k])]));
    const domains = Object.fromEntries(DOMAIN_KEYS.map((k) => [k, results[k].status]));
    const codeFindings = DOMAIN_KEYS.flatMap((k) => results[k].findings);
    const correlatorInput = DOMAIN_KEYS.flatMap((k) => results[k].correlatorInput);
    const evaluatedFiles = DOMAIN_KEYS.reduce((acc, k) => acc + results[k].evaluated, 0);
    const evaluatedDomains = DOMAIN_KEYS.filter((k) => results[k].evaluated > 0).length;
    const staticStatus = domainStatusFrom(codeFindings, evaluatedFiles);

    const compliance = buildComplianceMapping(ctx, {
      correlatorInput, repoName, timestamp, staticStatus, evaluatedFiles, evaluatedDomains, findings: codeFindings,
    });
    const rollups = compliance.frameworkFindings;
    const findings = [...codeFindings]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0
      ? 'BLOCKED'
      : ((evaluatedFiles === 0 || notChecked.length > 0) ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));

    const plainHeadline = buildPlainHeadline(verdict, blockingCount, advisoryCount, notChecked.length, evaluatedFiles);
    const plainIntro = [
      `# Polyglot Application Security Summary — ${verdict}`, '', plainHeadline, '',
      `- **Go:** \`${domains.go}\` | **Rust:** \`${domains.rust}\` | **Java:** \`${domains.java}\``,
      `- **C# / .NET:** \`${domains.csharp}\` | **Python:** \`${domains.python}\` | **JS / TS:** \`${domains.jsTs}\``, '',
    ].join('\n');
    const scorecard = {
      packId: PACK_ID, verdict, overallReadiness: compliance.dossier ? compliance.dossier.overallStatus : verdict,
      audiences: {
        'plain-english': {
          headline: plainHeadline, markdown: `${plainIntro}${compliance.readinessMd}`,
          summary: { filesEvaluated: evaluatedFiles, blockingIssues: blockingCount, advisoryNotes: advisoryCount, notCheckedCount: notChecked.length },
        },
        auditor: {
          markdown: [compliance.correlatedMd, compliance.readinessMd].filter(Boolean).join('\n\n'),
          findingsDigest: compliance.correlated ? compliance.correlated.findingsDigest : null,
          corroboratedCount: compliance.correlated ? compliance.correlated.summary.corroboratedCount : 0,
          deduplicatedCount: compliance.correlated ? compliance.correlated.summary.deduplicatedCount : 0,
        },
      },
      frameworks: compliance.frameworkMatrix, domains,
    };

    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict,
      summary: {
        dir: targetDir, filesScanned: files.length, filesEvaluated: evaluatedFiles,
        totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length,
      },
      findings, rollups, notChecked, domains, scorecard,
    };
    const reports = typeof ctx.renderReport === 'function'
      ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: opts.audience || 'dual' })
      : {};
    return { ...canonical, filesScanned: files.length, complianceDossier: compliance.dossier, correlated: compliance.correlated, reports };
  },
});
