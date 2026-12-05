'use strict';

/**
 * Shared Terraform multi-cloud standing & AST adapter helpers for
 * `src/core/terraform-iac-prover.js` (keeps single AST source in `ast-hcl.js`
 * and enforces `rule-standing.json` via `hasBlockingStanding`).
 */

const path = require('node:path');
const { parseTerraformAst, getAttrValue, evalHclExpr, isWorldCidr } = require('./ast-hcl');
const { directoryContext } = require('./terraform-absent-defaults');
const { hasBlockingStanding } = require('./rule-standing-gate');

const INTERP_RE = /(?:^|[^$])\$\{/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_PORTS = Object.freeze([22, 3389, 5432, 3306, 6379, 27017]);
const hasWildcard = (v) => (typeof v === 'string' ? v === '*' || v === '*:*' : Array.isArray(v) && v.some((x) => x === '*' || x === '*:*'));

const MULTICLOUD_CWE = Object.freeze({
  'gcp-storage-public-iam': 'CWE-284',
  'gcp-sql-open-network': 'CWE-284',
  'gcp-sql-public-ip': 'CWE-284',
  'gcp-sql-no-ssl': 'CWE-319',
  'gcp-gke-legacy-abac': 'CWE-285',
  'gcp-gke-basic-auth': 'CWE-287',
  'gcp-gke-public-nodes': 'CWE-284',
  'gcp-gke-open-master': 'CWE-284',
  'gcp-firewall-open-admin': 'CWE-284',
  'azure-storage-public-blob': 'CWE-284',
  'azure-storage-http-allowed': 'CWE-319',
  'azure-storage-weak-tls': 'CWE-326',
  'azure-storage-public-network': 'CWE-284',
  'azure-sql-firewall-open': 'CWE-284',
  'azure-nsg-open-admin': 'CWE-284',
  'azure-keyvault-no-purge-protection': 'CWE-693',
  'azure-aks-no-rbac': 'CWE-285',
  'alicloud-oss-public-acl': 'CWE-284',
  'alicloud-rds-open-security-ips': 'CWE-284',
  'alicloud-sg-open-admin': 'CWE-284',
  'aws-neptune-unencrypted': 'CWE-311',
  'aws-neptune-no-iam-auth': 'CWE-306',
});

function providerForTarget(resType, ruleSuffix) {
  const r = String(ruleSuffix || '').toLowerCase();
  const t = String(resType || '').toLowerCase();
  if (r.startsWith('aws-neptune') || t.startsWith('aws_neptune')) return 'neptune';
  if (r.startsWith('azure-') || t.startsWith('azurerm')) return 'azure';
  if (r.startsWith('gcp-') || t.startsWith('google_')) return 'gcp';
  if (r.startsWith('alicloud-') || t.startsWith('alicloud_')) return 'alicloud';
  if (t.startsWith('aws_') || t === 'aws') return 'aws';
  return 'generic';
}

function resolveStanding(ruleId, moduleName, forceAdvisory, standingOpts) {
  const blocks = !forceAdvisory && hasBlockingStanding(ruleId, moduleName, standingOpts);
  return {
    verdict: blocks ? 'BLOCKED' : 'ADVISORY',
    standing: blocks ? 'BLOCKED' : 'ADVISORY',
    severity: blocks ? 'error' : 'warning',
    advisoryOnly: forceAdvisory === true,
  };
}

function makeMultiCloudFinding(hit, file, res, standingOpts) {
  const ruleId = `terraform:${hit.id}`;
  const st = resolveStanding(ruleId, 'terraform', hit.advisory === true, standingOpts);
  return {
    ruleId, rule: ruleId, cwe: MULTICLOUD_CWE[hit.id] || 'CWE-284',
    provider: providerForTarget(res.type, hit.id), ...st,
    file, line: hit.line || res.startLine || 1, resource: `resource.${res.type}.${res.name}`,
    message: hit.message, remediation: hit.suggestion || null, suggestion: hit.suggestion || null,
  };
}

function classifyAttrEntry(entry, env) {
  const raw = String(entry.docRaw || entry.raw || '').trim();
  const value = 'jsonValue' in entry ? entry.jsonValue : evalHclExpr(raw, env);
  if (/^<<-?[A-Za-z_]\w*/.test(raw)) {
    const valStr = typeof value === 'string' ? value : '';
    return { kind: 'heredoc', raw, value: valStr, hasInterpolation: INTERP_RE.test(valStr), line: entry.line };
  }
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return { kind: 'string', raw, value: typeof value === 'string' ? value : raw.slice(1, -1), hasInterpolation: INTERP_RE.test(raw), line: entry.line };
  }
  if (raw === 'true' || raw === 'false') return { kind: 'boolean', raw, value: raw === 'true', hasInterpolation: false, line: entry.line };
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return { kind: 'number', raw, value: Number(raw), hasInterpolation: false, line: entry.line };
  if (raw.startsWith('[')) return { kind: 'list', raw, value, hasInterpolation: false, line: entry.line };
  if (raw.startsWith('{')) return { kind: 'map', raw, value, hasInterpolation: false, line: entry.line };
  if (/^jsonencode\s*\(/.test(raw)) return { kind: 'call', raw, value, hasInterpolation: false, line: entry.line };
  return { kind: 'expr', raw, value: value !== undefined ? value : raw, hasInterpolation: false, line: entry.line };
}

function adaptAstBlock(block, env) {
  const attributes = {};
  for (const [k, entry] of block.attrs || []) {
    if (!FORBIDDEN_KEYS.has(k)) attributes[k] = classifyAttrEntry(entry, env);
  }
  const blocks = (block.blocks || []).map((b) => adaptAstBlock({ ...b, type: b.kind }, env));
  return { type: block.type || block.kind, labels: block.labels || [], line: block.startLine, endLine: block.endLine || block.startLine, attributes, blocks };
}

/** Canonical block view derived directly from `ast-hcl.js` (zero duplicate HCL parser). */
function parseHclBlocks(source) {
  if (typeof source !== 'string' || !source) return [];
  const ast = parseTerraformAst(source, false);
  return (ast.allBlocks || []).map((b) => adaptAstBlock(b, ast.env));
}

/** Parse Terraform files once and build per-directory contexts for multi-cloud absent-default rules. */
function buildTerraformDirectoryContexts(files) {
  const parsedByPath = new Map();
  const astsByDir = new Map();
  for (const f of files || []) {
    if (!f || typeof f.content !== 'string') continue;
    const rel = String(f.relPath || f.file || 'main.tf').replace(/\\/g, '/');
    const ast = parseTerraformAst(f.content, /\.tf\.json$/i.test(rel));
    parsedByPath.set(rel, ast);
    const dir = path.posix.dirname(rel);
    if (!astsByDir.has(dir)) astsByDir.set(dir, []);
    astsByDir.get(dir).push(ast);
  }
  const contextsByDir = new Map();
  for (const [dir, asts] of astsByDir) contextsByDir.set(dir, directoryContext(asts));
  return { parsedByPath, contextsByDir };
}

function isSensitivePortSpec(node, env) {
  const protoVal = getAttrValue(node, 'protocol', env).value ?? getAttrValue(node, 'ip_protocol', env).value;
  const proto = protoVal !== undefined ? String(protoVal) : '';
  if (proto === '-1' || proto.toLowerCase() === 'all') return true;
  const fromPort = getAttrValue(node, 'from_port', env).value;
  const toPort = getAttrValue(node, 'to_port', env).value;
  if (typeof fromPort !== 'number' || typeof toPort !== 'number') return false;
  if (fromPort === 0 && toPort === 65535) return true;
  const lo = Math.min(fromPort, toPort); const hi = Math.max(fromPort, toPort);
  return SENSITIVE_PORTS.some((p) => p >= lo && p <= hi);
}

function checkSecurityGroupIngress(node, env, file, resource, fallbackLine, findings, makeCoreFinding, standingOpts) {
  const cidrAttr = ['cidr_blocks', 'ipv6_cidr_blocks', 'cidr_ipv4', 'cidr_ipv6']
    .map((k) => getAttrValue(node, k, env))
    .find((a) => a.found && isWorldCidr(a.value));
  if (!cidrAttr || !isSensitivePortSpec(node, env)) return;
  findings.push(makeCoreFinding('tf-open-security-group', {
    file, line: cidrAttr.line || fallbackLine, resource, provider: 'aws',
    message: `Security group "${resource}" exposes sensitive port(s) to 0.0.0.0/0 or ::/0`,
  }, standingOpts));
}

function parsePolicyDocument(rawVal) {
  if (rawVal && typeof rawVal === 'object') return rawVal;
  if (typeof rawVal !== 'string') return null;
  const text = rawVal.trim();
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch (firstErr) {
    void firstErr;
    try { return JSON.parse(text.replace(/\$\{[^}]*\}/g, '__TF_REF__')); } catch (secondErr) {
      void secondErr;
      return null;
    }
  }
}

function checkPolicyAttr(res, env, file, resource, findings, makeCoreFinding, standingOpts) {
  const policyAttr = getAttrValue(res, 'policy', env);
  if (!policyAttr.found) return;
  const doc = parsePolicyDocument(policyAttr.value);
  if (!doc || typeof doc !== 'object' || !doc.Statement) return;
  const stmts = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
  if (stmts.some((s) => s && typeof s === 'object' && String(s.Effect || '').toLowerCase() === 'allow' && hasWildcard(s.Action) && hasWildcard(s.Resource))) {
    findings.push(makeCoreFinding('tf-iam-wildcard-admin', {
      file, line: policyAttr.line, resource, provider: 'aws',
      message: `IAM policy on "${resource}" grants Allow with Action "*" on Resource "*"`,
    }, standingOpts));
  }
}

module.exports = {
  MULTICLOUD_CWE,
  hasWildcard,
  providerForTarget,
  resolveStanding,
  makeMultiCloudFinding,
  classifyAttrEntry,
  parseHclBlocks,
  buildTerraformDirectoryContexts,
  checkSecurityGroupIngress,
  checkPolicyAttr,
};
