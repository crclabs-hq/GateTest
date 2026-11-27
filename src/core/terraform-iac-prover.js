'use strict';

/**
 * Deterministic Offline Terraform / HCL Cloud IaC Security Prover.
 *
 * Linear-time iterative HCL parser and 6 high-precision cloud-IaC provers
 * with zero external deps, zero network calls, and TOCTOU-free O_NOFOLLOW
 * directory traversal. Verdicts: PASSED | BLOCKED | ADVISORY | NOT CHECKED.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDir } = require('./walk-excludes');

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXTENSIONS = new Set(['.tf', '.tfvars', '.hcl']);
const SENSITIVE_PORTS = Object.freeze([22, 3389, 5432, 3306, 6379, 27017]);
const PUBLIC_S3_ACLS = new Set(['public-read', 'public-read-write', 'authenticated-read']);
const S3_PUBLIC_BLOCK_FLAGS = Object.freeze(['block_public_acls', 'block_public_policy', 'ignore_public_acls', 'restrict_public_buckets']);
const SECRET_ATTR_NAMES = new Set(['password', 'master_password', 'secret_key', 'api_key', 'private_key', 'admin_password', 'db_password', 'client_secret']);
const SENSITIVE_VAR_RE = /(?:^|_)(?:password|master_password|secret_key|api_key|private_key|client_secret|auth_token|access_token)$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TERRAFORM_PROVER_RULES = Object.freeze([
  Object.freeze({ id: 'tf-public-storage-exposure', cwe: 'CWE-284', verdict: 'BLOCKED', severity: 'error', title: 'Public cloud storage exposure', remediation: 'Enable all S3 Public Access Block flags, use private ACLs, and disable public blob access.' }),
  Object.freeze({ id: 'tf-open-security-group', cwe: 'CWE-284', verdict: 'BLOCKED', severity: 'error', title: 'World-open security group ingress on sensitive port', remediation: 'Restrict ingress CIDRs to trusted private ranges instead of 0.0.0.0/0 or ::/0.' }),
  Object.freeze({ id: 'tf-iam-wildcard-admin', cwe: 'CWE-269', verdict: 'BLOCKED', severity: 'error', title: 'IAM policy grants wildcard Action on wildcard Resource', remediation: 'Scope IAM Allow statements to least-privilege actions and specific resource ARNs.' }),
  Object.freeze({ id: 'tf-unencrypted-storage-or-public-db', cwe: 'CWE-311', verdict: 'BLOCKED', severity: 'error', title: 'Unencrypted storage or publicly accessible database', remediation: 'Set storage_encrypted = true / encrypted = true and publicly_accessible = false.' }),
  Object.freeze({ id: 'tf-hardcoded-secret', cwe: 'CWE-798', verdict: 'BLOCKED', severity: 'error', title: 'Hardcoded secret literal in Terraform configuration', remediation: 'Inject credentials from a secrets manager, random_password resource, or empty-default variable.' }),
  Object.freeze({ id: 'tf-imds-v1-allowed', cwe: 'CWE-918', verdict: 'BLOCKED', severity: 'error', title: 'Instance metadata service allows IMDSv1 (http_tokens = optional)', remediation: 'Require IMDSv2 by setting http_tokens = "required" inside metadata_options.' }),
]);

const RULE_BY_ID = new Map(TERRAFORM_PROVER_RULES.map((r) => [r.id, r]));
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isIdentStart = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
const isIdentChar = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '-';
const isWorldCidr = (v) => (typeof v === 'string' ? v === '0.0.0.0/0' || v === '::/0' : Array.isArray(v) && v.some((c) => c === '0.0.0.0/0' || c === '::/0'));
const hasWildcard = (v) => (typeof v === 'string' ? v === '*' || v === '*:*' : Array.isArray(v) && v.some((x) => x === '*' || x === '*:*'));
const isInsideRoot = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);

const makeFinding = (ruleId, detail) => {
  const m = RULE_BY_ID.get(ruleId);
  return { ruleId, rule: ruleId, cwe: m.cwe, verdict: m.verdict, severity: m.severity, remediation: m.remediation, ...detail };
};

function summarizeReport(findings, extra) {
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED';
  return { verdict, status: verdict, ok: verdict === 'PASSED', ...extra, findings, summary: { total: findings.length, blocked, advisory } };
}

const notCheckedReport = (reason, extra = {}) => ({
  verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason, ...extra, findings: [], summary: { total: 0, blocked: 0, advisory: 0 },
});

function skipWsAndComments(src, st, stopAtNewline = false) {
  const len = src.length;
  while (st.pos < len) {
    const ch = src[st.pos];
    if (ch === ' ' || ch === '\t' || ch === '\r' || (!stopAtNewline && ch === ',')) { st.pos += 1; continue; }
    if (ch === '\n') { if (stopAtNewline) break; st.pos += 1; st.line += 1; continue; }
    if (ch === '#' || (ch === '/' && src[st.pos + 1] === '/')) {
      const nl = src.indexOf('\n', st.pos);
      if (nl < 0) { st.pos = len; break; }
      st.pos = stopAtNewline ? nl : nl + 1;
      if (!stopAtNewline) st.line += 1;
      continue;
    }
    if (ch === '/' && src[st.pos + 1] === '*') {
      const close = src.indexOf('*/', st.pos + 2);
      const end = close < 0 ? len : close + 2;
      for (let k = st.pos; k < end; k += 1) if (src[k] === '\n') st.line += 1;
      st.pos = end;
      continue;
    }
    break;
  }
}

function readQuotedString(src, st) {
  const start = st.pos;
  const len = src.length;
  const stack = ['s'];
  let hasInterpolation = false;
  st.pos += 1;
  while (st.pos < len && stack.length > 0) {
    const ch = src[st.pos];
    if (stack[stack.length - 1] === 's') {
      if (ch === '\\') { if (st.pos + 1 < len && src[st.pos + 1] === '\n') st.line += 1; st.pos = Math.min(len, st.pos + 2); continue; }
      if (ch === '$' && src[st.pos + 1] === '$' && src[st.pos + 2] === '{') { st.pos += 3; continue; }
      if (ch === '$' && src[st.pos + 1] === '{') { hasInterpolation = true; stack.push(1); st.pos += 2; continue; }
      if (ch === '"') { stack.pop(); st.pos += 1; continue; }
      if (ch === '\n') { st.line += 1; st.pos += 1; break; }
      st.pos += 1;
      continue;
    }
    if (ch === '"') stack.push('s');
    else if (ch === '{') stack[stack.length - 1] += 1;
    else if (ch === '}') { stack[stack.length - 1] -= 1; if (stack[stack.length - 1] === 0) stack.pop(); }
    else if (ch === '\n') st.line += 1;
    st.pos += 1;
  }
  const raw = src.slice(start, st.pos);
  let value = raw.length >= 2 && raw.endsWith('"') ? raw.slice(1, -1) : raw.slice(1);
  if (!hasInterpolation && raw.endsWith('"')) {
    try { value = JSON.parse(raw); } catch { /* retain raw slice for non-JSON HCL escapes */ }
  }
  return { raw, value, hasInterpolation };
}

function tryReadHeredoc(src, st) {
  if (src[st.pos] !== '<' || src[st.pos + 1] !== '<') return null;
  const m = /^<<(-)?([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/.exec(src.slice(st.pos, st.pos + 96));
  if (!m) return null;
  const start = st.pos; const marker = m[2];
  st.pos += m[0].length; st.line += 1;
  const bodyStart = st.pos; let bodyEnd = src.length;
  while (st.pos < src.length) {
    const nl = src.indexOf('\n', st.pos);
    const lineEnd = nl < 0 ? src.length : nl;
    const hit = src.slice(st.pos, lineEnd).replace(/\r$/, '').trim() === marker;
    if (hit) bodyEnd = st.pos;
    st.pos = nl < 0 ? src.length : nl + 1;
    if (nl >= 0) st.line += 1;
    if (hit) break;
  }
  const value = src.slice(bodyStart, bodyEnd);
  return { kind: 'heredoc', raw: src.slice(start, st.pos).trim(), value, hasInterpolation: /(?:^|[^$])\$\{/.test(value) };
}

function readBalanced(src, st, openCh, closeCh) {
  const start = st.pos; let depth = 0;
  while (st.pos < src.length) {
    const ch = src[st.pos];
    if (ch === '"') { readQuotedString(src, st); continue; }
    if (ch === '<' && src[st.pos + 1] === '<' && tryReadHeredoc(src, st)) continue;
    if (ch === '#' || (ch === '/' && (src[st.pos + 1] === '/' || src[st.pos + 1] === '*'))) { skipWsAndComments(src, st, false); continue; }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) { depth -= 1; st.pos += 1; if (depth === 0) return src.slice(start, st.pos); continue; }
    else if (ch === '\n') st.line += 1;
    st.pos += 1;
  }
  return src.slice(start, st.pos);
}

function splitTopLevel(str, seps) {
  const out = []; const st = { pos: 0, line: 1 };
  let start = 0; let bDepth = 0; let cDepth = 0; let pDepth = 0;
  while (st.pos < str.length) {
    const ch = str[st.pos];
    if (ch === '"') { readQuotedString(str, st); continue; }
    if (ch === '#' || (ch === '/' && (str[st.pos + 1] === '/' || str[st.pos + 1] === '*'))) {
      const before = st.pos; skipWsAndComments(str, st, false);
      if (st.pos === before) st.pos += 1;
      continue;
    }
    if (ch === '[') bDepth += 1; else if (ch === ']') bDepth -= 1;
    else if (ch === '{') cDepth += 1; else if (ch === '}') cDepth -= 1;
    else if (ch === '(') pDepth += 1; else if (ch === ')') pDepth -= 1;
    else if (seps.includes(ch) && bDepth === 0 && cDepth === 0 && pDepth === 0) {
      const piece = str.slice(start, st.pos).trim();
      if (piece) out.push(piece);
      start = st.pos + 1;
    }
    st.pos += 1;
  }
  const tail = str.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function parseHclValue(raw, depth = 0) {
  if (typeof raw !== 'string' || depth > 14) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s === 'true' || s === 'false') return s === 'true';
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"')) {
    const st = { pos: 0, line: 1 }; const q = readQuotedString(s, st);
    if (st.pos === s.length) return q.value;
  }
  if (/^jsonencode\s*\(/.test(s) && s.endsWith(')')) return parseHclValue(s.slice(s.indexOf('(') + 1, -1), depth + 1);
  if (s.startsWith('[') && s.endsWith(']')) return splitTopLevel(s.slice(1, -1), ',').map((v) => parseHclValue(v, depth + 1)).filter((v) => v !== undefined);
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const entry of splitTopLevel(s.slice(1, -1), ',\n')) {
      const cleaned = entry.trim();
      if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) continue;
      let key; let idx = 0;
      if (cleaned[0] === '"') { const st = { pos: 0, line: 1 }; key = readQuotedString(cleaned, st).value; idx = st.pos; }
      else { const m = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(cleaned); if (!m) continue; key = m[1]; idx = m[1].length; }
      while (idx < cleaned.length && (cleaned[idx] === ' ' || cleaned[idx] === '\t')) idx += 1;
      if ((cleaned[idx] !== '=' && cleaned[idx] !== ':') || FORBIDDEN_KEYS.has(key)) continue;
      const val = parseHclValue(cleaned.slice(idx + 1), depth + 1);
      if (val !== undefined) obj[key] = val;
    }
    return obj;
  }
  return undefined;
}

function readAttrExpr(src, st) {
  skipWsAndComments(src, st, true);
  if (st.pos >= src.length) return { kind: 'expr', raw: '', value: undefined, hasInterpolation: false };
  const ch = src[st.pos];
  if (ch === '<' && src[st.pos + 1] === '<') { const hd = tryReadHeredoc(src, st); if (hd) return hd; }
  if (ch === '"') {
    const q = readQuotedString(src, st);
    const savedPos = st.pos; const savedLine = st.line;
    skipWsAndComments(src, st, true);
    if (st.pos >= src.length || src[st.pos] === '\n' || src[st.pos] === '}') {
      return { kind: 'string', raw: q.raw, value: q.value, hasInterpolation: q.hasInterpolation };
    }
    st.pos = savedPos; st.line = savedLine;
  }
  if (ch === '[' || ch === '{') {
    const raw = readBalanced(src, st, ch, ch === '[' ? ']' : '}');
    return { kind: ch === '[' ? 'list' : 'map', raw, value: parseHclValue(raw), hasInterpolation: false };
  }
  const start = st.pos;
  while (st.pos < src.length) {
    const c = src[st.pos];
    if (c === '\n' || c === '\r' || c === '}' || c === '#' || (c === '/' && (src[st.pos + 1] === '/' || src[st.pos + 1] === '*'))) break;
    if (c === '"') { readQuotedString(src, st); continue; }
    if (c === '(' || c === '[' || c === '{') { readBalanced(src, st, c, c === '(' ? ')' : c === '[' ? ']' : '}'); continue; }
    st.pos += 1;
  }
  const raw = src.slice(start, st.pos).trim();
  if (raw === 'true' || raw === 'false') return { kind: 'boolean', raw, value: raw === 'true', hasInterpolation: false };
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return { kind: 'number', raw, value: Number(raw), hasInterpolation: false };
  const parsed = /^jsonencode\s*\(/.test(raw) ? parseHclValue(raw) : undefined;
  return { kind: parsed !== undefined ? 'call' : 'expr', raw, value: parsed !== undefined ? parsed : raw, hasInterpolation: false };
}

function readIdent(src, st) {
  const start = st.pos;
  while (st.pos < src.length && isIdentChar(src[st.pos])) st.pos += 1;
  return src.slice(start, st.pos);
}

/** Linear-time iterative HCL/Terraform block parser with exact 1-based line numbers. */
function parseHclBlocks(source) {
  if (typeof source !== 'string' || !source) return [];
  const root = { type: '__root__', labels: [], line: 1, endLine: 1, attributes: {}, blocks: [] };
  const stack = [root]; const st = { pos: 0, line: 1 };
  while (st.pos < source.length) {
    skipWsAndComments(source, st, false);
    if (st.pos >= source.length) break;
    const ch = source[st.pos];
    if (ch === '}') { st.pos += 1; if (stack.length > 1) stack.pop().endLine = st.line; continue; }
    const keyLine = st.line;
    let key;
    if (isIdentStart(ch)) key = readIdent(source, st);
    else if (ch === '"') key = readQuotedString(source, st).value;
    else { if (ch === '\n') st.line += 1; st.pos += 1; continue; }
    skipWsAndComments(source, st, true);
    if (st.pos < source.length && source[st.pos] === '=' && source[st.pos + 1] !== '=') {
      st.pos += 1;
      const expr = readAttrExpr(source, st);
      if (!FORBIDDEN_KEYS.has(key)) stack[stack.length - 1].attributes[key] = { ...expr, line: keyLine };
      continue;
    }
    const labels = []; let opened = false;
    while (st.pos < source.length) {
      skipWsAndComments(source, st, true);
      if (st.pos >= source.length) break;
      const c = source[st.pos];
      if (c === '"') labels.push(readQuotedString(source, st).value);
      else if (isIdentStart(c)) labels.push(readIdent(source, st));
      else if (c === '{') { st.pos += 1; opened = true; break; }
      else break;
    }
    if (opened) {
      const block = { type: key, labels, line: keyLine, endLine: keyLine, attributes: {}, blocks: [] };
      stack[stack.length - 1].blocks.push(block);
      stack.push(block);
    }
  }
  return root.blocks;
}

function isSensitivePortSpec(attrs) {
  const proto = hasOwn(attrs, 'protocol') ? String(attrs.protocol.value) : hasOwn(attrs, 'ip_protocol') ? String(attrs.ip_protocol.value) : '';
  if (proto === '-1' || proto.toLowerCase() === 'all') return true;
  const fromPort = hasOwn(attrs, 'from_port') && typeof attrs.from_port.value === 'number' ? attrs.from_port.value : null;
  const toPort = hasOwn(attrs, 'to_port') && typeof attrs.to_port.value === 'number' ? attrs.to_port.value : null;
  if (fromPort === null || toPort === null) return false;
  if (fromPort === 0 && toPort === 65535) return true;
  const lo = Math.min(fromPort, toPort); const hi = Math.max(fromPort, toPort);
  return SENSITIVE_PORTS.some((p) => p >= lo && p <= hi);
}

function checkSecurityGroupIngress(attrs, file, resource, fallbackLine, findings) {
  const cidrAttr = ['cidr_blocks', 'ipv6_cidr_blocks', 'cidr_ipv4', 'cidr_ipv6'].map((k) => (hasOwn(attrs, k) ? attrs[k] : null)).find((a) => a && isWorldCidr(a.value));
  if (!cidrAttr || !isSensitivePortSpec(attrs)) return;
  findings.push(makeFinding('tf-open-security-group', { file, line: cidrAttr.line || fallbackLine, resource, message: `Security group "${resource}" exposes sensitive port(s) to 0.0.0.0/0 or ::/0` }));
}

function parsePolicyDocument(attr) {
  if (!attr) return null;
  if (attr.value && typeof attr.value === 'object') return attr.value;
  if (typeof attr.value !== 'string') return null;
  const text = attr.value.trim();
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch {
    try { return JSON.parse(text.replace(/\$\{[^}]*\}/g, '__TF_REF__')); } catch { return null; }
  }
}

function checkPolicyAttr(attr, file, resource, findings) {
  const doc = parsePolicyDocument(attr);
  if (!doc || typeof doc !== 'object' || !doc.Statement) return;
  const stmts = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
  if (stmts.some((s) => s && typeof s === 'object' && String(s.Effect || '').toLowerCase() === 'allow' && hasWildcard(s.Action) && hasWildcard(s.Resource))) {
    findings.push(makeFinding('tf-iam-wildcard-admin', { file, line: attr.line, resource, message: `IAM policy on "${resource}" grants Allow with Action "*" on Resource "*"` }));
  }
}

function checkHardcodedSecretsInBlock(block, file, scopeName, findings) {
  for (const key of Object.keys(block.attributes)) {
    const attr = block.attributes[key]; const lower = key.toLowerCase();
    const isSensitive = SECRET_ATTR_NAMES.has(lower) || (block.type === 'variable' && lower === 'default' && typeof block.labels[0] === 'string' && SENSITIVE_VAR_RE.test(block.labels[0]));
    if (isSensitive && (attr.kind === 'string' || attr.kind === 'heredoc') && !attr.hasInterpolation && typeof attr.value === 'string' && attr.value.trim().length > 0) {
      findings.push(makeFinding('tf-hardcoded-secret', { file, line: attr.line, resource: scopeName, attribute: key, message: `Hardcoded secret literal assigned to "${key}" in ${scopeName}` }));
    }
  }
  for (const child of block.blocks) checkHardcodedSecretsInBlock(child, file, scopeName, findings);
}

function inspectBlock(block, file, findings) {
  const resType = block.labels[0] || '';
  const scopeName = block.labels.length >= 2 ? `${block.type}.${resType}.${block.labels[1]}` : `${block.type}.${resType || block.type}`;
  const attrs = block.attributes;
  checkHardcodedSecretsInBlock(block, file, scopeName, findings);

  if (block.type === 'resource') {
    if (resType === 'aws_s3_bucket_public_access_block') {
      const disabled = S3_PUBLIC_BLOCK_FLAGS.filter((k) => hasOwn(attrs, k) && attrs[k].value === false);
      if (disabled.length > 0) findings.push(makeFinding('tf-public-storage-exposure', { file, line: attrs[disabled[0]].line, resource: scopeName, message: `S3 public access block "${scopeName}" disables ${disabled.join(', ')}` }));
    }
    if ((resType === 'aws_s3_bucket' || resType === 'aws_s3_bucket_acl') && hasOwn(attrs, 'acl') && PUBLIC_S3_ACLS.has(String(attrs.acl.value || '').toLowerCase())) {
      findings.push(makeFinding('tf-public-storage-exposure', { file, line: attrs.acl.line, resource: scopeName, message: `S3 bucket "${scopeName}" configures public ACL "${attrs.acl.value}"` }));
    }
    if (resType === 'azurerm_storage_account') {
      const pubAttr = (hasOwn(attrs, 'allow_nested_items_to_be_public') && attrs.allow_nested_items_to_be_public.value === true && attrs.allow_nested_items_to_be_public)
        || (hasOwn(attrs, 'allow_blob_public_access') && attrs.allow_blob_public_access.value === true && attrs.allow_blob_public_access);
      if (pubAttr) findings.push(makeFinding('tf-public-storage-exposure', { file, line: pubAttr.line, resource: scopeName, message: `Azure storage account "${scopeName}" allows public blob/nested item access` }));
    }
    if (resType === 'aws_security_group') {
      for (const child of block.blocks) if (child.type === 'ingress') checkSecurityGroupIngress(child.attributes, file, scopeName, child.line, findings);
    }
    if ((resType === 'aws_security_group_rule' && hasOwn(attrs, 'type') && String(attrs.type.value).toLowerCase() === 'ingress') || resType === 'aws_vpc_security_group_ingress_rule') {
      checkSecurityGroupIngress(attrs, file, scopeName, block.line, findings);
    }
    if (hasOwn(attrs, 'policy')) checkPolicyAttr(attrs.policy, file, scopeName, findings);
    if (resType === 'aws_db_instance' || resType === 'aws_rds_cluster' || resType === 'aws_ebs_volume') {
      const unenc = (hasOwn(attrs, 'storage_encrypted') && attrs.storage_encrypted.value === false && attrs.storage_encrypted)
        || (hasOwn(attrs, 'encrypted') && attrs.encrypted.value === false && attrs.encrypted);
      if (unenc) findings.push(makeFinding('tf-unencrypted-storage-or-public-db', { file, line: unenc.line, resource: scopeName, message: `Storage/database resource "${scopeName}" disables encryption at rest` }));
      if ((resType === 'aws_db_instance' || resType === 'aws_rds_cluster') && hasOwn(attrs, 'publicly_accessible') && attrs.publicly_accessible.value === true) {
        findings.push(makeFinding('tf-unencrypted-storage-or-public-db', { file, line: attrs.publicly_accessible.line, resource: scopeName, message: `Database resource "${scopeName}" sets publicly_accessible = true` }));
      }
    }
    if (resType === 'aws_instance' || resType === 'aws_launch_template') {
      for (const child of block.blocks) {
        if (child.type === 'metadata_options' && hasOwn(child.attributes, 'http_tokens') && String(child.attributes.http_tokens.value || '').toLowerCase() === 'optional') {
          findings.push(makeFinding('tf-imds-v1-allowed', { file, line: child.attributes.http_tokens.line, resource: scopeName, message: `Compute resource "${scopeName}" allows IMDSv1 (http_tokens = "optional")` }));
        }
      }
    }
  } else if (block.type === 'data' && resType === 'aws_iam_policy_document') {
    for (const child of block.blocks) {
      if (child.type !== 'statement') continue;
      const eff = hasOwn(child.attributes, 'effect') ? String(child.attributes.effect.value || '').toLowerCase() : 'allow';
      if (eff === 'allow' && hasOwn(child.attributes, 'actions') && hasOwn(child.attributes, 'resources') && hasWildcard(child.attributes.actions.value) && hasWildcard(child.attributes.resources.value)) {
        findings.push(makeFinding('tf-iam-wildcard-admin', { file, line: child.line, resource: scopeName, message: `IAM policy document "${scopeName}" allows wildcard action "*" on wildcard resource "*"` }));
      }
    }
  }
}

function scanTerraformSource(source, filePath = 'main.tf') {
  if (typeof source !== 'string') return notCheckedReport('Terraform source must be a string', { file: filePath, blocksParsed: 0 });
  const blocks = parseHclBlocks(source); const findings = [];
  for (const block of blocks) inspectBlock(block, filePath, findings);
  return summarizeReport(findings, { file: filePath, blocksParsed: blocks.length });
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
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* descriptor already closed */ } }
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
  const findings = []; const skipped = []; let filesScanned = 0; const queue = [canonicalRoot];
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
      if (!entry.isFile() || !exts.has(path.extname(entry.name).toLowerCase())) continue;
      const readRes = readContainedFileNoFollow(full, canonicalRoot, maxBytes);
      if (readRes.error) { skipped.push({ file: rel, reason: readRes.error }); continue; }
      filesScanned += 1;
      for (const f of scanTerraformSource(readRes.content, rel).findings) findings.push(f);
    }
  }
  if (filesScanned === 0) return notCheckedReport('No Terraform/HCL files scanned in directory', { filesScanned: 0, skipped });
  return summarizeReport(findings, { filesScanned, skipped });
}

module.exports = { parseHclBlocks, scanTerraformSource, scanTerraformDirectory, TERRAFORM_PROVER_RULES };
