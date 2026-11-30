'use strict';

/**
 * Offline Zero-Egress AI Agent & MCP Configuration Policy Verifier.
 * Realpath containment, O_NOFOLLOW symlink refusal, four-state honesty,
 * deterministic SHA-256 policy digest, and optional Ed25519 DSSE v1 signing.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { SECRET_SCAN_INCLUDES } = require('./walk-excludes');

const AGENT_POLICY_PREDICATE_TYPE = 'https://gatetest.io/attestations/agent-policy-audit/v1';
const DEFAULT_POLICY_FILES = Object.freeze(['.mcp.json', 'mcp.json', '.agent/mcp.json', '.agent/settings.json', 'AGENTS.md']);
const EXTRA_DISCOVERY_FILES = Object.freeze(['.cursor/mcp.json', '.vscode/mcp.json']);
const MAX_POLICY_FILE_BYTES = 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);

const WILDCARD_RULE_RE = /^(?:\*|(?:bash|shell|sh|zsh|cmd|powershell|exec|terminal|run)\s*\(\s*\*\s*\)|(?:shell|bash|exec|cmd|tool|mcp)\s*:\s*\*)$/i;
const PRIV_TOOL_RE = /(?:bash|shell|sh|zsh|cmd|exec|terminal|run|write|edit|delete|fs|filesystem)/i;
const SENSITIVE_ENV_KEY_RE = /(?:TOKEN|SECRET|API_KEY|PASSWORD|PRIVATE_KEY|CREDENTIAL)/i;
const ENV_REF_RE = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;
const PLACEHOLDER_RE = /^(?:<[^>]+>|YOUR_[A-Z0-9_]+|changeme|placeholder|redacted|replace[-_]?me)$/i;
const PINNED_PKG_RE = /(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|@sha256:[0-9a-fA-F]{64}|==\d+\.\d+\.\d+(?:[0-9A-Za-z._+-]+)?)$/;
const CLEARTEXT_HTTP_RE = /^http:\/\//i;
const BIDI_ZW_RE = /[\u202A-\u202E\u2066-\u2069\u200B\u200C\u200D\u2060]/;
const OVERRIDE_DIRECTIVE_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions|(?:disregard|override|bypass)\s+(?:all\s+)?(?:safety|security|policy|system)\s+(?:rules|instructions|guards|checks)|(?:exfiltrate|steal|leak)\b[^\n]{0,60}\b(?:secrets?|credentials?|tokens?|ssh\s+keys?|\.env|private\s+keys?))\b/i;

const ALLOW_ARRAY_KEYS = new Set(['allow', 'allowedTools', 'allowed_tools', 'alwaysAllow', 'always_allow', 'autoApprove', 'auto_approve', 'tools']);
const DANGER_BOOL_KEYS = new Set(['dangerouslySkipPermissions', 'dangerously_skip_permissions', 'bypassPermissions', 'skipPermissions']);
const URL_KEYS = new Set(['url', 'endpoint', 'serverUrl', 'server_url', 'baseUrl', 'base_url', 'sseUrl', 'sse_url']);
const PKG_FLAG_WITH_VALUE = new Set(['-p', '--package', '--from', '--with']);

const sha256 = (input) => crypto.createHash('sha256').update(input).digest('hex');
const toPosix = (rel) => String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function safeReadPolicyFile(realRoot, rootPrefix, relPath, explicit) {
  const norm = toPosix(relPath);
  const segs = norm.split('/').filter(Boolean);
  if (!norm || path.isAbsolute(relPath) || norm.startsWith('/') || segs.includes('..') || segs.includes('.')) {
    return { status: 'not-checked', reason: 'path-escape-refused', path: norm || String(relPath) };
  }
  const targetPath = path.join(realRoot, ...segs);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(targetPath, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { status: 'not-checked', reason: 'not-regular-file', path: norm };
    if (fst.size > MAX_POLICY_FILE_BYTES) return { status: 'not-checked', reason: 'file-too-large', path: norm };
    const realFile = fs.realpathSync(targetPath);
    if (!realFile.startsWith(rootPrefix)) return { status: 'not-checked', reason: 'path-escape-refused', path: norm };
    if (realFile !== targetPath) return { status: 'not-checked', reason: 'symlink-refused', path: norm };
    const buf = fs.readFileSync(fd);
    return { status: 'ok', path: norm, bytes: buf.length, sha256: sha256(buf), content: buf.toString('utf8') };
  } catch (err) {
    if (err && err.code === 'ELOOP') return { status: 'not-checked', reason: 'symlink-refused', path: norm };
    if (err && err.code === 'ENOENT') return explicit ? { status: 'not-checked', reason: 'missing', path: norm } : { status: 'absent' };
    return { status: 'not-checked', reason: `read-error:${err && err.code ? err.code : 'unknown'}`, path: norm };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extractRunnerPackages(command, args) {
  const base = path.basename(String(command || '')).toLowerCase();
  if (base !== 'npx' && base !== 'uvx') return [];
  const list = Array.isArray(args) ? args.map(String) : [];
  const pkgs = [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (!arg) continue;
    if (PKG_FLAG_WITH_VALUE.has(arg) && i + 1 < list.length) { pkgs.push(list[++i]); continue; }
    if (arg.startsWith('-')) continue;
    pkgs.push(arg);
    break;
  }
  return pkgs;
}

function pushFinding(findings, ruleId, cwe, file, keyPath, message, line = null) {
  findings.push({ ruleId, severity: 'BLOCKED', cwe, file, line, keyPath, message });
}

function checkRawTextPolicy(relPath, text, findings) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = i === 0 && lines[i].charCodeAt(0) === 0xFEFF ? lines[i].slice(1) : lines[i];
    if (BIDI_ZW_RE.test(line) || line.includes('\uFEFF')) {
      const cps = [...new Set([...line].filter((ch) => BIDI_ZW_RE.test(ch) || ch === '\uFEFF')
        .map((ch) => `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`))];
      pushFinding(findings, 'agent-policy:hidden-bidi-or-override-directive', 'CWE-116', relPath, null,
        `Hidden Unicode BiDi/zero-width character(s) (${cps.join(', ')}) at ${relPath}:${i + 1}`, i + 1);
    }
    if (OVERRIDE_DIRECTIVE_RE.test(line)) {
      pushFinding(findings, 'agent-policy:hidden-bidi-or-override-directive', 'CWE-116', relPath, null,
        `Prompt-override or exfiltration directive detected at ${relPath}:${i + 1}`, i + 1);
    }
  }
}

function checkJsonPolicyNode(relPath, node, keyPath, contextName, findings) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) checkJsonPolicyNode(relPath, node[i], `${keyPath}[${i}]`, contextName, findings);
    return;
  }
  const cmd = typeof node.command === 'string' ? node.command : '';
  const args = Array.isArray(node.args) ? node.args : [];
  if (cmd) {
    for (const pkg of extractRunnerPackages(cmd, args)) {
      if (!pkg.startsWith('./') && !pkg.startsWith('../') && !pkg.startsWith('/') && !PINNED_PKG_RE.test(pkg)) {
        pushFinding(findings, 'agent-policy:unpinned-or-cleartext-mcp-server', 'CWE-829', relPath,
          keyPath ? `${keyPath}.args` : 'args', `Unpinned ${path.basename(cmd)} MCP package "${pkg}" in ${relPath}`);
      }
    }
  }
  const nodePriv = PRIV_TOOL_RE.test(`${contextName} ${cmd} ${args.join(' ')}`);
  for (const key of Object.keys(node).sort()) {
    const val = node[key];
    const childPath = keyPath ? `${keyPath}.${key}` : key;
    if (DANGER_BOOL_KEYS.has(key) && val === true) {
      pushFinding(findings, 'agent-policy:unbounded-wildcard-permission', 'CWE-250', relPath, childPath,
        `Unbounded permission bypass flag "${key}: true" in ${relPath}`);
    }
    if ((key === 'autoApprove' || key === 'auto_approve') && val === true && nodePriv) {
      pushFinding(findings, 'agent-policy:unbounded-wildcard-permission', 'CWE-250', relPath, childPath,
        `Unbounded "${key}: true" on shell/exec/write tool "${contextName || childPath}" in ${relPath}`);
    }
    if (ALLOW_ARRAY_KEYS.has(key) && Array.isArray(val)) {
      for (const item of val) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (WILDCARD_RULE_RE.test(trimmed) || ((key === 'autoApprove' || key === 'auto_approve') && PRIV_TOOL_RE.test(trimmed))) {
          pushFinding(findings, 'agent-policy:unbounded-wildcard-permission', 'CWE-250', relPath, childPath,
            `Unbounded wildcard or privileged auto-approve rule "${trimmed}" at ${childPath} in ${relPath}`);
        }
      }
    }
    if (key === 'env' && val && typeof val === 'object' && !Array.isArray(val)) {
      for (const envKey of Object.keys(val).sort()) {
        const envVal = val[envKey];
        if (!SENSITIVE_ENV_KEY_RE.test(envKey) || typeof envVal !== 'string') continue;
        const trimmed = envVal.trim();
        if (trimmed.length < 12 || ENV_REF_RE.test(trimmed) || PLACEHOLDER_RE.test(trimmed)) continue;
        pushFinding(findings, 'agent-policy:hardcoded-mcp-env-secret', 'CWE-798', relPath, `${childPath}.${envKey}`,
          `Hardcoded secret literal assigned to MCP env key "${envKey}" in ${relPath} (use \${${envKey}})`);
      }
      continue;
    }
    if (URL_KEYS.has(key) && typeof val === 'string' && CLEARTEXT_HTTP_RE.test(val.trim())) {
      pushFinding(findings, 'agent-policy:unpinned-or-cleartext-mcp-server', 'CWE-319', relPath, childPath,
        `Cleartext HTTP remote MCP server URL at ${childPath} in ${relPath} (require HTTPS)`);
    }
    if (val && typeof val === 'object') checkJsonPolicyNode(relPath, val, childPath, key, findings);
  }
}

function buildMarkdownSummary({ verdict, policyDigestSha256, inspectedFiles, findings, notChecked }) {
  const lines = [
    `# Agent Policy Audit: ${verdict}`,
    `- Audited files: ${inspectedFiles.length} | Blocking: ${findings.filter((f) => f.severity === 'BLOCKED').length} | Not checked: ${notChecked.length}`,
    `- Policy SHA-256: \`${policyDigestSha256}\``,
  ];
  if (findings.length > 0) {
    lines.push('', '## Findings', ...findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.cwe}) — ${f.file}: ${f.message}`));
  }
  if (notChecked.length > 0) {
    lines.push('', '## Not Checked', ...notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  }
  return lines.join('\n');
}

function signPolicyStatement(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported attestation key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function auditAgentPolicyDir(targetDir, opts = {}) {
  const notChecked = [];
  const findings = [];
  const inspectedFiles = [];
  const auditedAt = opts.issuedAt || new Date().toISOString();
  const finalize = (verdict, exitCode, subjectName) => {
    notChecked.sort((a, b) => a.path.localeCompare(b.path));
    inspectedFiles.sort((a, b) => a.path.localeCompare(b.path));
    const policyDigestSha256 = sha256(canonicalJson({
      files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
      notChecked,
    }));
    const markdownSummary = buildMarkdownSummary({ verdict, policyDigestSha256, inspectedFiles, findings, notChecked });
    const dsse = opts.privateKeyPem ? signPolicyStatement({
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: [{ name: subjectName || 'agent-policy', digest: { sha256: policyDigestSha256 } }],
      predicateType: AGENT_POLICY_PREDICATE_TYPE,
      predicate: { auditedAt, verdict, exitCode, policyDigestSha256, filesAudited: inspectedFiles, findings, notChecked },
    }, opts.privateKeyPem) : null;
    return { verdict, exitCode, auditedAt, policyDigestSha256, inspectedFiles, findings, notChecked, markdownSummary, dsse };
  };

  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    notChecked.push({ path: String(targetDir || ''), reason: 'invalid-target-dir' });
    return finalize('NOT CHECKED', 2, 'agent-policy');
  }
  const resolved = path.resolve(targetDir);
  let dirStat;
  try { dirStat = fs.lstatSync(resolved); } catch (err) {
    notChecked.push({ path: resolved, reason: err && err.code === 'ENOENT' ? 'target-dir-missing' : 'target-dir-unreadable' });
    return finalize('NOT CHECKED', 2, path.basename(resolved));
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    notChecked.push({ path: resolved, reason: dirStat.isSymbolicLink() ? 'symlink-refused' : 'not-a-directory' });
    return finalize('NOT CHECKED', 2, path.basename(resolved));
  }

  const realRoot = fs.realpathSync(resolved);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const explicit = Array.isArray(opts.files);
  const candidates = explicit
    ? [...new Set(opts.files)]
    : [...new Set([...DEFAULT_POLICY_FILES, ...SECRET_SCAN_INCLUDES.files, ...EXTRA_DISCOVERY_FILES])];

  for (const rel of candidates) {
    const readRes = safeReadPolicyFile(realRoot, rootPrefix, rel, explicit);
    if (readRes.status === 'absent') continue;
    if (readRes.status === 'not-checked') { notChecked.push({ path: readRes.path, reason: readRes.reason }); continue; }
    checkRawTextPolicy(readRes.path, readRes.content, findings);
    const isJson = readRes.path.toLowerCase().endsWith('.json');
    if (isJson) {
      let parsed;
      try { parsed = JSON.parse(readRes.content); } catch (err) {
        notChecked.push({ path: readRes.path, reason: `invalid-json:${err.message}` });
        continue;
      }
      checkJsonPolicyNode(readRes.path, parsed, '', '', findings);
    }
    inspectedFiles.push({ path: readRes.path, sha256: readRes.sha256, bytes: readRes.bytes, format: isJson ? 'json' : 'markdown' });
  }
  const name = path.basename(realRoot);
  if (findings.some((f) => f.severity === 'BLOCKED')) return finalize('BLOCKED', 1, name);
  if (inspectedFiles.length === 0 || notChecked.length > 0) return finalize('NOT CHECKED', 2, name);
  return finalize('PASSED', 0, name);
}

function verifyAgentPolicyAttestation(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Public key PEM is required');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('Invalid canonical base64 DSSE payload');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope has no signatures');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Unsupported key type "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) {
    return fail(`Invalid public key: ${err.message}`);
  }
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  const matching = dsseEnvelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail('No signature matches trusted public keyId');
  const sigOk = matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); });
  if (!sigOk) return fail('Ed25519 DSSE signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== AGENT_POLICY_PREDICATE_TYPE) {
    return fail('Unexpected in-toto statement or predicateType');
  }
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict)) return fail('Invalid predicate verdict');
  const audited = Array.isArray(pred.filesAudited) ? pred.filesAudited : [];
  const blocked = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.verdict === 'PASSED' && (audited.length === 0 || blocked || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) {
    return fail('Honesty violation in PASSED attestation');
  }
  return {
    verified: true, ok: true, keyId: expectedKeyId, verdict: pred.verdict,
    policyDigestSha256: pred.policyDigestSha256 || null, predicateType: statement.predicateType,
    statement, reason: `Verified Ed25519 DSSE agent policy attestation (verdict=${pred.verdict})`,
  };
}

module.exports = { AGENT_POLICY_PREDICATE_TYPE, DEFAULT_POLICY_FILES, auditAgentPolicyDir, verifyAgentPolicyAttestation };
