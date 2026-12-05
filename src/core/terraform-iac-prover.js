'use strict';

/**
 * Unified Offline Multi-Cloud Terraform / HCL Security Prover.
 *
 * Uses `ast-hcl.js` as the single canonical HCL/JSON AST parser (zero duplicate
 * parsers), runs core AWS/generic rules + shared multi-cloud rules (AWS Neptune,
 * Azure, GCP, Alicloud) via `terraform-multicloud-rules.js` and
 * `terraform-absent-defaults.js`, and gates every blocking verdict through
 * `website/app/data/rule-standing.json` (`hasBlockingStanding`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDir } = require('./walk-excludes');
const { parseTerraformAst, getAttrValue } = require('./ast-hcl');
const { scanMultiCloud } = require('./terraform-multicloud-rules');
const {
  hasWildcard, providerForTarget, resolveStanding, makeMultiCloudFinding,
  classifyAttrEntry, parseHclBlocks, buildTerraformDirectoryContexts,
  checkSecurityGroupIngress, checkPolicyAttr,
} = require('./terraform-multicloud-adapter');

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXTENSIONS = new Set(['.tf', '.tfvars', '.hcl']);
const PUBLIC_S3_ACLS = new Set(['public-read', 'public-read-write', 'authenticated-read']);
const S3_PUBLIC_BLOCK_FLAGS = Object.freeze(['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets']);
const SECRET_ATTR_NAMES = new Set(['password', 'master_password', 'secret_key', 'api_key', 'private_key', 'admin_password', 'db_password', 'client_secret']);
const SENSITIVE_VAR_RE = /(?:^|_)(?:password|master_password|secret_key|api_key|private_key|client_secret|auth_token|access_token)$/i;

const TERRAFORM_PROVER_RULES = Object.freeze([
  Object.freeze({ id: 'tf-public-storage-exposure', cwe: 'CWE-284', provider: 'aws', defaultSeverity: 'error', title: 'Public cloud storage exposure', remediation: 'Enable all S3 Public Access Block flags and use private ACLs.' }),
  Object.freeze({ id: 'tf-open-security-group', cwe: 'CWE-284', provider: 'aws', defaultSeverity: 'error', title: 'World-open security group ingress on sensitive port', remediation: 'Restrict ingress CIDRs to trusted private ranges instead of 0.0.0.0/0 or ::/0.' }),
  Object.freeze({ id: 'tf-iam-wildcard-admin', cwe: 'CWE-269', provider: 'aws', defaultSeverity: 'error', title: 'IAM policy grants wildcard Action on wildcard Resource', remediation: 'Scope IAM Allow statements to least-privilege actions and specific resource ARNs.' }),
  Object.freeze({ id: 'tf-unencrypted-storage-or-public-db', cwe: 'CWE-311', provider: 'aws', defaultSeverity: 'error', title: 'Unencrypted storage or publicly accessible database', remediation: 'Set storage_encrypted = true / encrypted = true and publicly_accessible = false.' }),
  Object.freeze({ id: 'tf-hardcoded-secret', cwe: 'CWE-798', provider: 'generic', defaultSeverity: 'error', title: 'Hardcoded secret literal in Terraform configuration', remediation: 'Inject credentials from a secrets manager, random_password resource, or empty-default variable.' }),
  Object.freeze({ id: 'tf-imds-v1-allowed', cwe: 'CWE-918', provider: 'aws', defaultSeverity: 'error', title: 'Instance metadata service allows IMDSv1 (http_tokens = optional)', remediation: 'Require IMDSv2 by setting http_tokens = "required" inside metadata_options.' }),
]);

const RULE_BY_ID = new Map(TERRAFORM_PROVER_RULES.map((r) => [r.id, r]));
const isInsideRoot = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const isTerraformFileName = (name, exts = DEFAULT_EXTENSIONS) => exts.has(path.extname(name).toLowerCase()) || /\.tf\.json$/i.test(name);

function makeCoreFinding(ruleId, detail, standingOpts) {
  const m = RULE_BY_ID.get(ruleId);
  const st = resolveStanding(ruleId, 'terraform-iac-prover', false, standingOpts);
  return {
    ruleId, rule: ruleId, cwe: m.cwe, provider: detail.provider || m.provider,
    ...st, remediation: m.remediation, suggestion: m.remediation, ...detail,
  };
}

function summarizeReport(findings, extra) {
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED');
  return { verdict, status: verdict, ok: verdict === 'PASSED', ...extra, findings, summary: { total: findings.length, blocked, advisory } };
}

const notCheckedReport = (reason, extra = {}) => ({
  verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason, ...extra, findings: [], summary: { total: 0, blocked: 0, advisory: 0 },
});

function checkHardcodedSecretsInBlock(block, env, file, scopeName, provider, findings, standingOpts) {
  for (const [key, entry] of block.attrs || []) {
    const lower = key.toLowerCase();
    const isSensitive = SECRET_ATTR_NAMES.has(lower)
      || (block.type === 'variable' && lower === 'default' && typeof block.labels[0] === 'string' && SENSITIVE_VAR_RE.test(block.labels[0]));
    if (!isSensitive) continue;
    const classified = classifyAttrEntry(entry, env);
    if ((classified.kind === 'string' || classified.kind === 'heredoc') && !classified.hasInterpolation && typeof classified.value === 'string' && classified.value.trim().length > 0) {
      findings.push(makeCoreFinding('tf-hardcoded-secret', {
        file, line: classified.line, resource: scopeName, attribute: key, provider,
        message: `Hardcoded secret literal assigned to "${key}" in ${scopeName}`,
      }, standingOpts));
    }
  }
  for (const child of block.blocks || []) checkHardcodedSecretsInBlock(child, env, file, scopeName, provider, findings, standingOpts);
}

function inspectAwsStorageAndCompute(res, env, file, scopeName, findings, standingOpts) {
  const resType = res.type;
  if (resType === 'aws_db_instance' || resType === 'aws_rds_cluster' || resType === 'aws_ebs_volume') {
    const se = getAttrValue(res, 'storage_encrypted', env);
    const enc = getAttrValue(res, 'encrypted', env);
    const unenc = (se.value === false && se) || (enc.value === false && enc);
    if (unenc) {
      findings.push(makeCoreFinding('tf-unencrypted-storage-or-public-db', {
        file, line: unenc.line, resource: scopeName, provider: 'aws',
        message: `Storage/database resource "${scopeName}" disables encryption at rest`,
      }, standingOpts));
    }
    const pub = (resType === 'aws_db_instance' || resType === 'aws_rds_cluster') ? getAttrValue(res, 'publicly_accessible', env) : { found: false };
    if (pub.value === true) {
      findings.push(makeCoreFinding('tf-unencrypted-storage-or-public-db', {
        file, line: pub.line, resource: scopeName, provider: 'aws',
        message: `Database resource "${scopeName}" sets publicly_accessible = true`,
      }, standingOpts));
    }
  }
  if (resType === 'aws_instance' || resType === 'aws_launch_template') {
    for (const child of res.blocks || []) {
      const tokens = child.kind === 'metadata_options' ? getAttrValue(child, 'http_tokens', env) : { found: false };
      if (tokens.found && String(tokens.value || '').toLowerCase() === 'optional') {
        findings.push(makeCoreFinding('tf-imds-v1-allowed', {
          file, line: tokens.line, resource: scopeName, provider: 'aws',
          message: `Compute resource "${scopeName}" allows IMDSv1 (http_tokens = "optional")`,
        }, standingOpts));
      }
    }
  }
}

function inspectAwsResource(res, env, file, findings, standingOpts) {
  const resType = res.type;
  const scopeName = `resource.${resType}.${res.name}`;
  if (resType === 'aws_s3_bucket_public_access_block') {
    const disabled = S3_PUBLIC_BLOCK_FLAGS.map((k) => ({ k, a: getAttrValue(res, k, env) })).filter(({ a }) => a.value === false);
    if (disabled.length > 0) {
      findings.push(makeCoreFinding('tf-public-storage-exposure', {
        file, line: disabled[0].a.line, resource: scopeName, provider: 'aws',
        message: `S3 public access block "${scopeName}" disables ${disabled.map((d) => d.k).join(', ')}`,
      }, standingOpts));
    }
  }
  if (resType === 'aws_s3_bucket' || resType === 'aws_s3_bucket_acl') {
    const acl = getAttrValue(res, 'acl', env);
    if (acl.found && PUBLIC_S3_ACLS.has(String(acl.value || '').toLowerCase())) {
      findings.push(makeCoreFinding('tf-public-storage-exposure', {
        file, line: acl.line, resource: scopeName, provider: 'aws',
        message: `S3 bucket "${scopeName}" configures public ACL "${acl.value}"`,
      }, standingOpts));
    }
  }
  if (resType === 'aws_security_group') {
    for (const child of res.blocks || []) {
      if (child.kind === 'ingress') checkSecurityGroupIngress(child, env, file, scopeName, child.startLine, findings, makeCoreFinding, standingOpts);
    }
  }
  if ((resType === 'aws_security_group_rule' && String(getAttrValue(res, 'type', env).value || '').toLowerCase() === 'ingress')
    || resType === 'aws_vpc_security_group_ingress_rule') {
    checkSecurityGroupIngress(res, env, file, scopeName, res.startLine, findings, makeCoreFinding, standingOpts);
  }
  checkPolicyAttr(res, env, file, scopeName, findings, makeCoreFinding, standingOpts);
  inspectAwsStorageAndCompute(res, env, file, scopeName, findings, standingOpts);
}

function inspectIamPolicyDataBlock(dataBlock, env, file, findings, standingOpts) {
  if (dataBlock.type !== 'aws_iam_policy_document') return;
  const scopeName = `data.${dataBlock.type}.${dataBlock.name}`;
  for (const child of dataBlock.blocks || []) {
    if (child.kind !== 'statement') continue;
    const effAttr = getAttrValue(child, 'effect', env);
    const eff = effAttr.found ? String(effAttr.value || '').toLowerCase() : 'allow';
    const actions = getAttrValue(child, 'actions', env);
    const resources = getAttrValue(child, 'resources', env);
    if (eff === 'allow' && actions.found && resources.found && hasWildcard(actions.value) && hasWildcard(resources.value)) {
      findings.push(makeCoreFinding('tf-iam-wildcard-admin', {
        file, line: child.startLine, resource: scopeName, provider: 'aws',
        message: `IAM policy document "${scopeName}" allows wildcard action "*" on wildcard resource "*"`,
      }, standingOpts));
    }
  }
}

function scanTerraformSource(source, filePath = 'main.tf', opts = {}) {
  if (typeof source !== 'string') return notCheckedReport('Terraform source must be a string', { file: filePath, blocksParsed: 0 });
  const standingOpts = opts && (opts.ledger || opts.ledgerPath) ? { ledger: opts.ledger, ledgerPath: opts.ledgerPath } : {};
  const ast = (opts && opts.ast) || parseTerraformAst(source, /\.tf\.json$/i.test(filePath));
  const dirCtx = (opts && opts.directoryContext) || null;
  const findings = [];

  for (const block of ast.allBlocks || []) {
    const label0 = block.labels[0] || '';
    const scopeName = block.labels.length >= 2 ? `${block.type}.${label0}.${block.labels[1]}` : `${block.type}.${label0 || block.type}`;
    checkHardcodedSecretsInBlock(block, ast.env, filePath, scopeName, providerForTarget(label0), findings, standingOpts);
  }
  for (const res of ast.resources || []) {
    inspectAwsResource(res, ast.env, filePath, findings, standingOpts);
    for (const h of scanMultiCloud(res, ast.env, dirCtx)) {
      findings.push(makeMultiCloudFinding(h, filePath, res, standingOpts));
    }
  }
  for (const dataBlock of ast.dataBlocks || []) {
    inspectIamPolicyDataBlock(dataBlock, ast.env, filePath, findings, standingOpts);
  }
  return summarizeReport(findings, { file: filePath, blocksParsed: (ast.allBlocks || []).length });
}

/** Shared multi-file entry point used by `iac-policy-suite`, `cloud-iac-supply-chain`, and directory scans. */
function scanTerraformFiles(files, opts = {}) {
  const { parsedByPath, contextsByDir } = buildTerraformDirectoryContexts(files);
  const perFile = [];
  const findings = [];
  for (const f of files || []) {
    const rel = String((f && (f.relPath || f.file)) || 'main.tf').replace(/\\/g, '/');
    const ast = parsedByPath.get(rel);
    const dirCtx = contextsByDir.get(path.posix.dirname(rel)) || null;
    const res = scanTerraformSource(f && f.content, rel, { ...opts, ast, directoryContext: dirCtx });
    perFile.push(res);
    if (Array.isArray(res.findings)) findings.push(...res.findings);
  }
  return { perFile, findings };
}

function readContainedFileNoFollow(fullPath, canonicalRoot, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'not-regular-file' };
    if (stat.size > maxBytes) return { error: `exceeds-${maxBytes}-bytes` };
    if (!isInsideRoot(canonicalRoot, fs.realpathSync(fullPath))) return { error: 'realpath-escape' };
    return { content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { error: err && (err.code === 'ELOOP' ? 'symlink-refused' : err.code || err.message) };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function scanTerraformDirectory(rootDir, opts = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) return notCheckedReport('Directory path is required', { filesScanned: 0, skipped: [] });
  const maxBytes = typeof opts.maxFileBytes === 'number' && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const exts = opts.extensions instanceof Set ? opts.extensions : DEFAULT_EXTENSIONS;
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync(rootDir); } catch (err) {
    return notCheckedReport(`Cannot resolve directory: ${err.code || err.message}`, { filesScanned: 0, skipped: [] });
  }
  const collected = []; const skipped = []; const queue = [canonicalRoot];
  while (queue.length > 0) {
    const dir = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      skipped.push({ file: path.relative(canonicalRoot, dir) || '.', reason: err.code || err.message }); continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(canonicalRoot, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) { skipped.push({ file: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name)) continue;
        let realDir;
        try { realDir = fs.realpathSync(full); } catch (err) { skipped.push({ file: rel, reason: err.code || err.message }); continue; }
        if (!isInsideRoot(canonicalRoot, realDir)) { skipped.push({ file: rel, reason: 'realpath-escape' }); continue; }
        queue.push(realDir); continue;
      }
      if (!entry.isFile() || !isTerraformFileName(entry.name, exts)) continue;
      const readRes = readContainedFileNoFollow(full, canonicalRoot, maxBytes);
      if (readRes.error) { skipped.push({ file: rel, reason: readRes.error }); continue; }
      collected.push({ relPath: rel, content: readRes.content });
    }
  }
  if (collected.length === 0) return notCheckedReport('No Terraform/HCL files scanned in directory', { filesScanned: 0, skipped });
  const { findings } = scanTerraformFiles(collected, opts);
  return summarizeReport(findings, { filesScanned: collected.length, skipped });
}

module.exports = {
  parseHclBlocks,
  scanTerraformSource,
  scanTerraformFiles,
  scanTerraformDirectory,
  buildTerraformDirectoryContexts,
  TERRAFORM_PROVER_RULES,
};
