'use strict';

/**
 * Enterprise Cloud IaC, Database RLS & Polyglot Supply-Chain Audit Pack.
 * Zero-egress pack wrapping `terraform-iac-prover`, `k8s-iac-prover`,
 * `sql-migration-prover`, `pkg-supply-chain-prover`, and `compliance-correlator`
 * strictly via CoreContext with four-state honesty.
 */

const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup, excludeSoc2 } = require('../../src/core/report-renderer');

const PACK_ID = 'cloud-iac-supply-chain';
const PACK_VERSION = '1.0.0';
const DISCOVERY_EXTS = ['.tf', '.tfvars', '.hcl', '.yaml', '.yml', '.sql', '.json', '.txt', '.toml', '.mod'];
const TERRAFORM_EXTS = new Set(['.tf', '.tfvars', '.hcl']);
const K8S_EXTS = new Set(['.yaml', '.yml']);
const K8S_APIVERSION_RE = /^\s*apiVersion\s*:/m;
const K8S_KIND_RE = /^\s*kind\s*:/m;
const REQUIREMENTS_NAME_RE = /^requirements(?:[-_].+)?\.txt$/;
const CARGO_GIT_RE = /\bgit\s*=\s*["']([^"']+)["']/;
const CARGO_REV_RE = /\brev\s*=\s*["']([0-9a-f]{40})["']/i;
const CLEARTEXT_HTTP_RE = /\bhttp:\/\/[^\s"'`)]+/i;

const FRAMEWORK_DEFS = Object.freeze([
  ['SOC2', 'SOC 2 Type II (Trust Services Criteria)', [
    ['CC6.1', 'Logical Access & Infrastructure Isolation', ['terraform', 'kubernetes', 'sqlRls']],
    ['CC7.1', 'Cloud & Workload Security Configuration', ['terraform', 'kubernetes']],
    ['CC8.1', 'Change & Software Supply-Chain Integrity', ['sqlRls', 'supplyChain']],
  ]],
  ['ISO27001', 'ISO/IEC 27001:2022 (Annex A Controls)', [
    ['A.8.20', 'Network & Cloud Infrastructure Security', ['terraform', 'kubernetes']],
    ['A.8.3', 'Information Access & Row-Level Isolation', ['sqlRls']],
    ['A.8.8', 'Technical Vulnerability & Supply-Chain Hygiene', ['supplyChain']],
  ]],
  ['PCI-DSS-4.0', 'PCI DSS v4.0', [
    ['Req-1.2/2.2', 'Network Controls & Hardened Workload Config', ['terraform', 'kubernetes']],
    ['Req-3.5/7.2', 'Data Encryption & Database Access Control', ['terraform', 'sqlRls']],
    ['Req-6.3', 'Software Component & Supply-Chain Security', ['supplyChain']],
  ]],
  ['HIPAA', 'HIPAA Security Rule (45 CFR Part 164)', [
    ['164.312(a)', 'Access Control & Database Isolation', ['terraform', 'kubernetes', 'sqlRls']],
    ['164.312(e)', 'Storage & Transmission Protection', ['terraform']],
    ['164.308(a)(1)', 'Supply-Chain Risk Management', ['supplyChain']],
  ]],
  ['EU-CRA', 'EU Cyber Resilience Act', [
    ['Annex-I.1', 'Secure-by-Design Cloud & Container Defaults', ['terraform', 'kubernetes', 'sqlRls']],
    ['Annex-I.2', 'Dependency & Supply-Chain Integrity', ['supplyChain']],
  ]],
  ['EU-AI-ACT', 'EU AI Act (Regulation 2024/1689)', [
    ['Art-9', 'Infrastructure & Data Governance Risk Controls', ['terraform', 'sqlRls']],
    ['Art-15', 'Workload Robustness & Supply-Chain Security', ['kubernetes', 'supplyChain']],
  ]],
].filter(([id, name]) => excludeSoc2([{ id, name }]).length > 0));

const DOMAIN_SPECS = {
  terraform: {
    domain: 'terraform', coreName: 'terraform-iac-prover', fnName: 'scanTerraformSource', packRuleId: 'iac-terraform-security-misconfig',
    fallbackRule: 'tf-misconfig', basisPrefix: 'terraform-hcl', parseError: 'Terraform file could not be parsed',
    isBlocking: (h) => h.advisoryOnly !== true, defaultSuggestion: 'Harden Terraform resource configuration for least privilege and encryption.',
    extraFields: (h) => ({ resource: h.resource || null, provider: h.provider || null }),
  },
  kubernetes: {
    domain: 'kubernetes', coreName: 'k8s-iac-prover', fnName: 'scanK8sManifest', packRuleId: 'iac-kubernetes-workload-risk',
    fallbackRule: 'iac-k8s-risk', basisPrefix: 'k8s-yaml', parseError: 'Kubernetes manifest could not be parsed',
    isBlocking: (h) => h.advisoryOnly !== true, defaultSuggestion: 'Enforce runAsNonRoot, drop ALL capabilities, and avoid host mounts or plaintext secrets.',
    extraFields: (h) => ({ cis: h.cis || null }),
  },
  sqlRls: {
    domain: 'sqlRls', coreName: 'sql-migration-prover', fnName: 'scanSqlSource', packRuleId: 'iac-sql-rls-migration-gap',
    fallbackRule: 'sql-rls-gap', basisPrefix: 'sql-rls', parseError: 'SQL migration could not be tokenized',
    isBlocking: (h) => h.verdict === 'BLOCKED', defaultSuggestion: 'Enforce RLS, explicit SET search_path on SECURITY DEFINER, and least-privilege grants.',
  },
  supplyChain: {
    domain: 'supplyChain', coreName: 'pkg-supply-chain-prover', packRuleId: 'supply-chain-manifest-risk',
    fallbackRule: 'pkg-supply-chain-risk', basisPrefix: 'supply-chain', isBlocking: (h) => h.verdict === 'BLOCKED',
    defaultSuggestion: 'Pin dependencies to verified HTTPS registry versions and remove suspicious install hooks.',
    extraFields: (h) => ({ ecosystem: h.ecosystem || null }),
  },
};

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (relPath) => path.basename(String(relPath || '')).toLowerCase();
const extLower = (relPath) => path.extname(String(relPath || '')).toLowerCase();
const emptyDomains = () => ({ terraform: 'NOT CHECKED', kubernetes: 'NOT CHECKED', sqlRls: 'NOT CHECKED', supplyChain: 'NOT CHECKED' });
const rollupStatuses = (s) => (s.includes('BLOCKED') ? 'BLOCKED'
  : (s.includes('ADVISORY') ? 'ADVISORY' : (s.includes('NOT CHECKED') ? 'NOT CHECKED' : (s.length > 0 ? 'PASSED' : 'NOT CHECKED'))));

function makeFinding(fields) {
  const blocking = fields.blocking === true;
  return {
    ruleId: fields.ruleId, prover: fields.prover || PACK_ID, file: fields.file || 'cloud-iac-supply-chain.json',
    line: Number.isInteger(fields.line) && fields.line >= 1 ? fields.line : 1,
    message: fields.message, suggestion: fields.suggestion || null,
    standing: blocking ? 'blocking' : 'advisory', severity: blocking ? 'error' : 'warning',
    decision: { effect: blocking ? 'block' : 'warn', basis: fields.basis || (blocking ? 'pack-proven' : 'pack-advisory') },
    ...(fields.extra || {}),
  };
}

function classifySupplyChainKind(relPath) {
  const name = baseLower(relPath);
  if (name === 'package-lock.json') return 'lockfile';
  if (name === 'package.json' || name === 'composer.json' || name === 'pyproject.toml' || REQUIREMENTS_NAME_RE.test(name)) return 'core-manifest';
  return name === 'go.mod' ? 'go-mod' : (name === 'cargo.toml' ? 'cargo-toml' : null);
}

function classifyArtifacts(files) {
  const buckets = { terraform: [], kubernetes: [], sqlRls: [], supplyChain: [] };
  for (const file of files) {
    const ext = extLower(file.relPath);
    if (TERRAFORM_EXTS.has(ext) || String(file.relPath || '').toLowerCase().endsWith('.tf.json')) buckets.terraform.push(file);
    else if (K8S_EXTS.has(ext) && K8S_APIVERSION_RE.test(file.content) && K8S_KIND_RE.test(file.content)) buckets.kubernetes.push(file);
    else if (ext === '.sql') buckets.sqlRls.push(file);
    else { const scKind = classifySupplyChainKind(file.relPath); if (scKind) buckets.supplyChain.push({ ...file, scKind }); }
  }
  return buckets;
}

const summarizeDomainStatus = (findings, evaluated) => (findings.some((f) => f.decision.effect === 'block') ? 'BLOCKED'
  : (evaluated === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED')));
const emptyResult = () => ({ status: 'NOT CHECKED', findings: [], correlatorInput: [], evaluated: 0 });

function resolveStandingGate(ctx) {
  const suite = loadCore(ctx, 'iac-policy-suite');
  return suite && typeof suite.hasBlockingStanding === 'function' ? suite.hasBlockingStanding : () => false;
}

function recordHit(findings, correlatorInput, spec, file, hit, standingGate, standingOpts) {
  const origRule = hit.ruleId || hit.rule || spec.fallbackRule;
  const origModule = spec.domain === 'terraform' && String(origRule).startsWith('terraform:') ? 'terraform' : spec.coreName;
  const wantsBlock = spec.isBlocking(hit);
  const blocking = wantsBlock && Boolean(standingGate(origRule, origModule, standingOpts) || standingGate(spec.packRuleId, PACK_ID, standingOpts));
  findings.push(makeFinding({
    ruleId: spec.packRuleId, prover: spec.coreName, file: hit.file || file.relPath, line: hit.line || 1, blocking,
    basis: blocking ? 'ledger-proven' : (wantsBlock ? 'unproven-downgraded' : `${spec.basisPrefix}-advisory`),
    message: `[${origRule}] ${hit.message}`, suggestion: hit.remediation || hit.suggestion || spec.defaultSuggestion,
    extra: { originalRuleId: origRule, cwe: hit.cwe || null, ...(spec.extraFields ? spec.extraFields(hit) : {}) },
  }));
  correlatorInput.push({
    ruleId: origRule, file: hit.file || file.relPath, line: hit.line || 1, cwe: hit.cwe || null,
    severity: blocking ? 'high' : 'medium', standing: blocking ? 'BLOCKED' : 'ADVISORY', message: hit.message, tool: spec.coreName,
  });
}

function evaluateCoreDomain(ctx, files, spec, notChecked, standingGate, standingOpts) {
  if (files.length === 0) return emptyResult();
  const mod = loadCore(ctx, spec.coreName);
  if (!mod || typeof mod[spec.fnName] !== 'function') {
    notChecked.push({ path: files[0].relPath, domain: spec.domain, reason: `${spec.coreName} core module unavailable` });
    return emptyResult();
  }
  const findings = []; const correlatorInput = []; let evaluated = 0;
  if (spec.domain === 'terraform' && typeof mod.scanTerraformFiles === 'function') {
    const batch = mod.scanTerraformFiles(files, standingOpts);
    for (let idx = 0; idx < files.length; idx += 1) {
      const res = batch.perFile[idx];
      if (!res || res.verdict === 'NOT CHECKED') { notChecked.push({ path: files[idx].relPath, domain: spec.domain, reason: (res && res.reason) || spec.parseError }); continue; }
      evaluated += 1;
      for (const hit of res.findings || []) recordHit(findings, correlatorInput, spec, files[idx], hit, standingGate, standingOpts);
    }
    return { status: summarizeDomainStatus(findings, evaluated), findings, correlatorInput, evaluated };
  }
  for (const file of files) {
    const res = mod[spec.fnName](file.content, file.relPath, standingOpts);
    if (!res || res.verdict === 'NOT CHECKED') { notChecked.push({ path: file.relPath, domain: spec.domain, reason: (res && res.reason) || spec.parseError }); continue; }
    evaluated += 1;
    for (const hit of res.findings || []) recordHit(findings, correlatorInput, spec, file, hit, standingGate, standingOpts);
  }
  return { status: summarizeDomainStatus(findings, evaluated), findings, correlatorInput, evaluated };
}

function auditPolyglotLines(file, findings, correlatorInput, standingGate, standingOpts) {
  const isCargo = file.scKind === 'cargo-toml';
  const ecosystem = isCargo ? 'cargo' : 'go';
  const lines = String(file.content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/(?:#|\/\/).*$/, '').trim();
    if (!clean) continue;
    const httpMatch = CLEARTEXT_HTTP_RE.exec(clean);
    const gitMatch = !httpMatch && isCargo ? CARGO_GIT_RE.exec(clean) : null;
    if (!httpMatch && (!gitMatch || CARGO_REV_RE.test(clean))) continue;
    const message = httpMatch ? `${ecosystem} manifest references cleartext HTTP source (${httpMatch[0]})` : `Cargo.toml git dependency "${gitMatch[1]}" lacks a 40-char commit rev`;
    recordHit(findings, correlatorInput, DOMAIN_SPECS.supplyChain, file, {
      ruleId: 'pkg-unpinned-vcs-or-http-dep', cwe: 'CWE-829', verdict: 'BLOCKED', line: i + 1, ecosystem, message,
      remediation: 'Use pinned HTTPS registry versions or a 40-hex commit SHA rev.',
    }, standingGate, standingOpts);
  }
}

function evaluateSupplyChainDomain(ctx, manifestFiles, notChecked, standingGate, standingOpts) {
  if (manifestFiles.length === 0) return emptyResult();
  const pkgMod = loadCore(ctx, 'pkg-supply-chain-prover');
  if (!pkgMod || typeof pkgMod.scanPackageManifest !== 'function') {
    notChecked.push({ path: manifestFiles[0].relPath, domain: 'supplyChain', reason: 'pkg-supply-chain-prover core module unavailable' });
    return emptyResult();
  }
  const findings = []; const correlatorInput = []; let evaluated = 0;
  for (const file of manifestFiles) {
    if (file.scKind === 'go-mod' || file.scKind === 'cargo-toml') { evaluated += 1; auditPolyglotLines(file, findings, correlatorInput, standingGate, standingOpts); continue; }
    const res = file.scKind === 'lockfile' && typeof pkgMod.scanPackageLock === 'function'
      ? pkgMod.scanPackageLock(file.content, { filePath: file.relPath }) : pkgMod.scanPackageManifest(file.content, { filePath: file.relPath });
    if (!res || res.verdict === 'NOT CHECKED') { notChecked.push({ path: file.relPath, domain: 'supplyChain', reason: (res && res.reason) || 'Package manifest unparseable' }); continue; }
    evaluated += 1;
    for (const hit of res.findings || []) recordHit(findings, correlatorInput, DOMAIN_SPECS.supplyChain, file, hit, standingGate, standingOpts);
  }
  return { status: summarizeDomainStatus(findings, evaluated), findings, correlatorInput, evaluated };
}

function buildComplianceCorrelation(ctx, domains, correlatorInput, repoName, timestamp, findings) {
  const correlatorMod = loadCore(ctx, 'compliance-correlator');
  const correlated = correlatorMod && typeof correlatorMod.correlateComplianceFindings === 'function'
    ? correlatorMod.correlateComplianceFindings({ gatetestFindings: correlatorInput }, { subject: repoName, generatedAt: timestamp || undefined }) : null;
  const correlatedMd = correlated && correlatorMod && typeof correlatorMod.renderCorrelatedMarkdown === 'function' ? correlatorMod.renderCorrelatedMarkdown(correlated) : '';
  const frameworkMatrix = []; const frameworkFindings = [];
  for (const [id, name, controlRows] of FRAMEWORK_DEFS) {
    const controls = controlRows.map(([controlId, title, domainKeys]) => ({
      controlId, title, domainKeys: [...domainKeys], status: rollupStatuses(domainKeys.map((k) => domains[k])),
      blockingDomains: domainKeys.filter((k) => domains[k] === 'BLOCKED'), missingDomains: domainKeys.filter((k) => domains[k] === 'NOT CHECKED'),
    }));
    const blockedControls = controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
    const advisoryControls = controls.filter((c) => c.status === 'ADVISORY').map((c) => c.controlId);
    frameworkMatrix.push({
      id, name, status: rollupStatuses(controls.map((c) => c.status)), blockedControls, advisoryControls, controls,
      summary: { passed: controls.filter((c) => c.status === 'PASSED').length, blocked: blockedControls.length, advisory: advisoryControls.length, notChecked: controls.filter((c) => c.status === 'NOT CHECKED').length },
    });
    const impacted = [...blockedControls, ...advisoryControls];
    const rollup = impacted.length > 0 ? buildRollup({
      ruleId: 'compliance-framework-gap', prover: 'compliance-correlator', basis: 'compliance-control-mapping',
      message: `${id} (${name}) has Cloud IaC / RLS / supply-chain control gap(s): ${impacted.join(', ')}`,
      suggestion: `Remediate findings mapped to ${id} controls (${impacted.join(', ')}).`, extra: { frameworkId: id, blockedControls, advisoryControls },
    }, findings) : null;
    if (rollup) frameworkFindings.push(rollup);
  }
  const matrixMd = [
    '## Compliance Framework Control Matrix', '', '| Framework | Status | Blocked Controls | Advisory Controls |', '| --- | --- | --- | --- |',
    ...frameworkMatrix.map((fw) => `| ${fw.id} — ${fw.name} | \`${fw.status}\` | ${fw.blockedControls.join(', ') || '-'} | ${fw.advisoryControls.join(', ') || '-'} |`), '',
  ].join('\n');
  return { correlated, correlatedMd, frameworkMatrix, frameworkFindings, matrixMd };
}

function buildPlainHeadline(verdict, blockingCount, advisoryCount, notCheckedCount) {
  if (verdict === 'BLOCKED') return `Cloud IaC & supply-chain audit blocked: ${blockingCount} proven security issue(s) require remediation.`;
  if (verdict === 'NOT CHECKED') return `Verification incomplete: ${notCheckedCount} Cloud IaC, SQL RLS, or supply-chain check(s) could not be completed.`;
  return verdict === 'ADVISORY'
    ? `Advisory review required: 0 blocking issues found, with ${advisoryCount} advisory item(s).`
    : 'All evaluated Terraform, Kubernetes, SQL RLS, and package supply-chain checks passed with 0 blocking issues.';
}

module.exports = definePack({
  id: PACK_ID, version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim())
      || (typeof ctx.targetDir === 'string' && ctx.targetDir.trim()) || (typeof ctx.target === 'string' && ctx.target.trim()) || '';
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [],
        notChecked: [{ path: '.', domain: 'cloudIacSupplyChain', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }],
        domains: emptyDomains(), scorecard: null, correlated: null, reports: {},
      };
    }

    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-system');
    const timestamp = ctx.timestamp || opts.timestamp || null;
    const standingOpts = opts && (opts.ledger || opts.ledgerPath) ? { ledger: opts.ledger, ledgerPath: opts.ledgerPath } : {};
    const standingGate = resolveStandingGate(ctx);
    const notChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { extensions: DISCOVERY_EXTS, notChecked });
    const buckets = classifyArtifacts(files);
    const iacCount = buckets.terraform.length + buckets.kubernetes.length + buckets.sqlRls.length;
    const artifactCount = iacCount + buckets.supplyChain.length;
    if (artifactCount === 0) {
      notChecked.push({ path: '.', domain: 'cloudIacSupplyChain', reason: 'No Cloud IaC, SQL migration, or package supply-chain artifacts discovered' });
      const domains = emptyDomains();
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [], notChecked, domains, correlated: null, reports: {},
        reason: notChecked[0].reason,
        scorecard: {
          packId: PACK_ID, verdict: 'NOT CHECKED', overallReadiness: 'NOT CHECKED', frameworks: [], domains,
          audiences: {
            'plain-english': { headline: buildPlainHeadline('NOT CHECKED', 0, 0, notChecked.length), markdown: '' },
            auditor: { markdown: '', findingsDigest: null, corroboratedCount: 0, deduplicatedCount: 0 },
          },
        },
      };
    }

    const tf = evaluateCoreDomain(ctx, buckets.terraform, DOMAIN_SPECS.terraform, notChecked, standingGate, standingOpts);
    const k8s = evaluateCoreDomain(ctx, buckets.kubernetes, DOMAIN_SPECS.kubernetes, notChecked, standingGate, standingOpts);
    const sql = evaluateCoreDomain(ctx, buckets.sqlRls, DOMAIN_SPECS.sqlRls, notChecked, standingGate, standingOpts);
    const sc = evaluateSupplyChainDomain(ctx, buckets.supplyChain, notChecked, standingGate, standingOpts);
    const iacEvaluated = tf.evaluated + k8s.evaluated + sql.evaluated;
    if (iacEvaluated === 0) {
      notChecked.push({ path: '.', domain: 'cloudIac', reason: 'No Cloud IaC artifacts (Terraform, Kubernetes, or SQL RLS) discovered in target directory' });
    }
    const domains = { terraform: tf.status, kubernetes: k8s.status, sqlRls: sql.status, supplyChain: sc.status };
    const evaluatedFiles = iacEvaluated + sc.evaluated;
    const corrInput = [...tf.correlatorInput, ...k8s.correlatorInput, ...sql.correlatorInput, ...sc.correlatorInput];
    const codeFindings = [...tf.findings, ...k8s.findings, ...sql.findings, ...sc.findings];
    const compliance = buildComplianceCorrelation(ctx, domains, corrInput, repoName, timestamp, codeFindings);
    const findings = [...codeFindings]
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
    const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
    const advisoryCount = findings.length - blockingCount;
    const verdict = blockingCount > 0 ? 'BLOCKED' : (notChecked.length > 0 || evaluatedFiles === 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
    const plainHeadline = buildPlainHeadline(verdict, blockingCount, advisoryCount, notChecked.length);
    const plainIntro = [
      `# Cloud IaC, Database RLS & Supply-Chain Summary — ${verdict}`, '', plainHeadline, '',
      `- **Terraform HCL:** \`${domains.terraform}\` | **Kubernetes:** \`${domains.kubernetes}\``,
      `- **SQL RLS & Migrations:** \`${domains.sqlRls}\` | **Package Supply Chain:** \`${domains.supplyChain}\``, '',
    ].join('\n');
    const scorecard = {
      packId: PACK_ID, verdict, overallReadiness: rollupStatuses(compliance.frameworkMatrix.map((fw) => fw.status)), frameworks: compliance.frameworkMatrix, domains,
      audiences: {
        'plain-english': {
          headline: plainHeadline, markdown: `${plainIntro}${compliance.matrixMd}`,
          summary: { artifactsEvaluated: evaluatedFiles, blockingIssues: blockingCount, advisoryNotes: advisoryCount, notCheckedCount: notChecked.length },
        },
        auditor: {
          markdown: [compliance.correlatedMd, compliance.matrixMd].filter(Boolean).join('\n\n'),
          findingsDigest: compliance.correlated ? compliance.correlated.findingsDigest : null,
          corroboratedCount: compliance.correlated ? compliance.correlated.summary.corroboratedCount : 0,
          deduplicatedCount: compliance.correlated ? compliance.correlated.summary.deduplicatedCount : 0,
        },
      },
    };
    const canonical = {
      packId: PACK_ID, packVersion: PACK_VERSION, verdict, reason: verdict === 'NOT CHECKED' && notChecked[0] ? notChecked[0].reason : null,
      findings, rollups: compliance.frameworkFindings, notChecked, domains, scorecard,
      summary: { dir: targetDir, filesScanned: files.length, artifactsEvaluated: evaluatedFiles, iacArtifactsEvaluated: iacEvaluated, findingCount: findings.length, blockingCount, advisoryCount, notCheckedCount: notChecked.length },
    };
    const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: opts.audience || 'dual' }) : {};
    return { ...canonical, filesScanned: files.length, correlated: compliance.correlated, reports };
  },
});
