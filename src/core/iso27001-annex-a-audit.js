'use strict';
/** Offline Zero-Egress ISO/IEC 27001:2022 Annex A Technical-Control Evidence Auditor (O_NOFOLLOW I/O, SHA-256, SARIF 2.1.0, Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { isExcludedDirAt } = require('./walk-excludes');
const { standingFor } = require('./rule-standing');
const PKG_VERSION = require('../../package.json').version;

const ISO27001_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/iso27001-annex-a-audit/v1';
const DISCLAIMER = 'Technical evidence only. This is not an attestation, certification or assessment of legal or regulatory compliance.';
const NO_EVIDENCE_REASON = 'no evidence for this control found in the files read';
const MODULE_NAME = 'iso27001AnnexA';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
const ANNEX_A_CONTROLS = Object.freeze([
  Object.freeze({ controlId: 'A.8.2', ruleId: 'iso27001-a8-2-unrestricted-admin-rbac', title: 'Privileged access rights', cwe: 'CWE-269' }),
  Object.freeze({ controlId: 'A.8.15', ruleId: 'iso27001-a8-15-audit-logging-disabled', title: 'Logging', cwe: 'CWE-778' }),
  Object.freeze({ controlId: 'A.8.24', ruleId: 'iso27001-a8-24-weak-crypto-policy', title: 'Use of cryptography', cwe: 'CWE-327' }),
  Object.freeze({ controlId: 'A.8.31', ruleId: 'iso27001-a8-31-env-separation-violation', title: 'Separation of development, test and production environments', cwe: 'CWE-668' }),
  Object.freeze({ controlId: 'A.8.32', ruleId: 'iso27001-a8-32-missing-change-governance', title: 'Change management', cwe: 'CWE-284' }),
]);
const AUDITABLE_EXTS = new Set(['.yml', '.yaml', '.json', '.tf', '.tfvars', '.hcl', '.conf', '.cfg', '.ini', '.toml', '.env', '.properties', '.js', '.cjs', '.mjs', '.ts', '.py', '.sh']);
const SKIP_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);

const RBAC_WILDCARD_RE = /(?:["']?(?:Action|actions|verbs|permissions|privileges)["']?\s*[:=]\s*(?:\[\s*)?["']\*["']|\brole["']?\s*[:=]\s*["'](?:admin:\*|\*)["'])/i;
const RBAC_DENY_RE = /\beffect["']?\s*[:=]\s*["']?deny\b/i;
const CLUSTER_ADMIN_RE = /\bcluster-admin\b/i;
const BROAD_SUBJECT_RE = /\bname["']?\s*[:=]\s*["']?(?:system:authenticated|system:unauthenticated|system:serviceaccounts|default)["']?/i;
const AUDIT_LOG_OFF_RE = /(?:["']?(?:audit[_-]?log(?:ging|s)?|enable[_-]?audit[_-]?log(?:ging|s)?|auditLog(?:ging)?|auditEnabled|security[_-]?log(?:ging)?|cloudtrail[_-]?enabled)["']?\s*[:=]\s*["']?(?:false|off|disabled|none)["']?|["']?(?:logging|audit[_-]?policy)["']?\s*[:=]\s*["']?(?:disabled|off|false|none)["']?|\baccess_log\s+off\b)/i;
const WEAK_TLS_RE = /(?:^|[\s,:="'[])(?:SSLv[23]|TLSv1(?:\.[01])?|TLS_1_[01])(?:$|[\s,:="'\]+;])/i;
const TLS_NEGATE_RE = /\b(?:disable|deny|reject|forbid|exclude|block|no)[_-]?(?:tls|ssl|protocols?)/i;
const CIPHER_KEY_RE = /(?:["']?(?:ciphers?|cipher[_-]?(?:suite|list|policy)|ssl_ciphers)["']?\s*[:=\s])/i;
const WEAK_CIPHER_VAL_RE = /(?:^|[\s,:="'[])(?:RC4|DES|3DES|NULL|EXPORT|aNULL|eNULL)(?:$|[\s,:="'\]+;])/i;
const WEAK_HASH_RE = /(?:(?:(?:password|passwd|pwd|token|secret|credential|auth)(?:[_-]?(?:hash|digest|algo|algorithm))+|hash[_-]?(?:password|token))\s*[:=(]\s*["']?(?:md5|sha-?1)["']?|createHash\s*\(\s*["'](?:md5|sha1)["']\s*\)[^\n;]*(?:password|passwd|token|secret)|(?:password|passwd|token|secret)[^\n;]*createHash\s*\(\s*["'](?:md5|sha1)["']\s*\))/i;
const PROD_CTX_RE = /(?:^|[\s"'])(?:NODE_ENV|APP_ENV|ENVIRONMENT|ENV|STAGE)["']?\s*[:=]\s*["']?prod(?:uction)?\b/i;
const DEV_BYPASS_RE = /["']?(?:ALLOW_DEV_BYPASS|DEV_AUTH_BYPASS|DISABLE_AUTH_IN_PROD|BYPASS_PROD_AUTH)["']?\s*[:=]\s*["']?(?:true|1|yes)["']?/i;
const SHARED_ENV_HOST_RE = /(?:db|database|host|url|uri|dsn|endpoint|secret)[^\n]*\b(?:prod[-_.]?(?:dev|staging)|(?:dev|staging)[-_.]?prod|shared[-_.]?(?:prod|dev|staging))\b/i;
const NONPROD_IN_PROD_RE = /(?:db|database|host|url|uri|dsn|secret|redis)[^\n]*[:=][^\n]*(?:\b(?:dev|staging|nonprod)[-_.]?db\b|\bdb[-_.]?(?:dev|staging|nonprod)\b|\.(?:dev|staging|nonprod)\.internal\b)/i;
const ENV_KV_HOST_RE = /^\s*["']?(prod(?:uction)?|dev(?:elopment)?|staging)[_-]?(?:db|database|secret|redis)[_-]?(?:host|url|uri|dsn|key)?["']?\s*[:=]\s*["']?([^\s"',;#]+)["']?/i;
const CHANGE_BYPASS_RE = /(?:["']?(?:skip[_-]?checks|bypass[_-]?review|skip[_-]?approval|bypass[_-]?branch[_-]?protection|allow[_-]?force[_-]?push)["']?\s*[:=]\s*["']?true["']?|["']?(?:require[_-]?code[_-]?owner[_-]?reviews|enforce[_-]?admins)["']?\s*[:=]\s*["']?false["']?|["']?required[_-]?approving[_-]?review[_-]?count["']?\s*[:=]\s*0\b)/i;
const DEPLOY_STEP_RE = /\b(?:deploy|kubectl\s+apply|terraform\s+apply|helm\s+upgrade)\b/i;
const APPROVAL_GATE_RE = /(?:\benvironment\s*:|\b(?:required_reviewers|manual_approval|codeowners|approval_required|require_approval)\b)/i;

const RBAC_ROLE_KIND_RE = /^\s*kind\s*:\s*["']?(?:Cluster)?Role["']?\s*$/;
const AUDIT_LOG_ON_RE = /(?:["']?(?:audit[_-]?log(?:ging|s)?|enable[_-]?audit[_-]?log(?:ging|s)?|auditLog(?:ging)?|auditEnabled|security[_-]?log(?:ging)?|cloudtrail[_-]?enabled)["']?\s*[:=]\s*["']?(?:true|on|enabled)["']?|\baccess_log\s+\/\S+)/i;
const STRONG_TLS_RE = /(?:ssl_protocols|(?:min|minimum)[_-]?tls[_-]?version|tls[_-]?min[_-]?version|ssl[_-]?min[_-]?protocol[_-]?version)["']?\s*[:=\s]\s*["']?(?:TLSv?1[._]?[23]|TLS_1_[23])/i;
const STRONG_HASH_RE = /(?:password|passwd|pwd|token|secret|credential|auth)(?:[_-]?(?:hash|digest|algo|algorithm))+\s*[:=(]\s*["']?(?:argon2(?:id|i|d)?|bcrypt|scrypt|pbkdf2|sha-?(?:256|384|512))["']?/i;
const STRONG_CIPHER_RE = /\b(?:HIGH|AES(?:128|256)?|GCM|CHACHA20)\b/i;
const DEV_BYPASS_OFF_RE = /["']?(?:ALLOW_DEV_BYPASS|DEV_AUTH_BYPASS|DISABLE_AUTH_IN_PROD|BYPASS_PROD_AUTH)["']?\s*[:=]\s*["']?(?:false|0|no)["']?/i;
const CHANGE_GOV_ON_RE = /(?:["']?(?:require[_-]?code[_-]?owner[_-]?reviews|enforce[_-]?admins)["']?\s*[:=]\s*["']?true["']?|["']?required[_-]?approving[_-]?review[_-]?count["']?\s*[:=]\s*["']?[1-9]\d*|\brequired_reviewers\b|\bmanual_approval\b)/i;
const WORKFLOW_ENV_RE = /^\s*environment\s*:\s*\S+/i;

const sha256Hex = (d) => crypto.createHash('sha256').update(d).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: descriptor cleanup */ } } };
const safeEqualText = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const isAuditableFilename = (n) => {
  const l = n.toLowerCase();
  return !SKIP_FILES.has(l) && (l.startsWith('.env') || l === 'codeowners' || l === 'dockerfile' || AUDITABLE_EXTS.has(path.extname(l)));
};

function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  const resolved = path.resolve(filePath); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    if (rootPrefix !== null && rootPrefix !== undefined) {
      if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const resolvedRoot = path.resolve(rootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (real !== expected) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    return { ok: false, code, reason: code === 'ELOOP' ? 'symlink-refused' : `read-error:${code}` };
  } finally { closeQuiet(fd); }
}

function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return { ok: false, reason: 'Invalid output path' };
  const resolved = path.resolve(targetPath); const parentDir = path.dirname(resolved);
  let dirFd = null; let probeFd = null; let fd = null;
  try { fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 }); dirFd = fs.openSync(parentDir, RDONLY_NF); if (!fs.fstatSync(dirFd).isDirectory()) return { ok: false, reason: `Parent path is not a directory: ${parentDir}` }; }
  catch (err) { return { ok: false, reason: err && err.code === 'ELOOP' ? `Refused symlinked parent dir: ${parentDir}` : `Cannot access parent dir: ${err.message}` }; }
  finally { closeQuiet(dirFd); }
  try { probeFd = fs.openSync(resolved, RDONLY_NF); if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output file: ${resolved}` }; }
  catch (err) { if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output file: ${resolved}` }; if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output file: ${err.message}` }; }
  finally { closeQuiet(probeFd); }
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fd = fs.openSync(tmpPath, WR_EXCL_NF, 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, resolved);
    return { ok: true, path: resolved };
  } catch (err) {
    closeQuiet(fd);
    try { fs.unlinkSync(tmpPath); } catch (e) { void e; /* error-ok: temp cleanup */ }
    return { ok: false, reason: `Atomic write failed: ${err.message}` };
  }
}

function discoverAuditFiles(rootDir) {
  const files = []; const notChecked = []; const resolved = path.resolve(rootDir); let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    if (!fs.fstatSync(fd).isDirectory()) return { ok: false, files, notChecked: [{ path: resolved, reason: 'not-a-directory' }] };
  } catch (err) {
    return { ok: false, files, notChecked: [{ path: resolved, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}` }] };
  } finally { closeQuiet(fd); }
  const realRoot = fs.realpathSync(resolved); const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const walk = (curDir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); }
    catch (err) { notChecked.push({ path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` }); return; }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(curDir, entry.name); const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink-refused' }); continue; }
      if (entry.isDirectory()) { if (!isExcludedDirAt(full, entry.name)) walk(full, depth + 1); }
      else if (entry.isFile() && isAuditableFilename(entry.name)) files.push({ full, rel });
    }
  };
  walk(realRoot, 0);
  return { ok: true, realRoot, rootPrefix, files, notChecked };
}

/** BLOCKED only for a rule with proven standing in the rule-standing ledger (none today); otherwise ADVISORY. */
function severityFor(ruleId, ledger) {
  const stamp = standingFor(ruleId, MODULE_NAME, ledger ? { ledger } : {});
  return stamp && stamp.state === 'proven' ? 'BLOCKED' : 'ADVISORY';
}

const unquote = (v) => String(v).trim().replace(/^["']|["']$/g, '').trim();
const RBAC_RULE_KEY_RE = /^\s*-?\s*(verbs|resources|apiGroups)\s*:\s*(.*)$/;

/**
 * Parse one YAML document's RBAC rule lists (verbs, resources, apiGroups) in inline, multi-line flow and block form.
 * Returns the wildcard line (0 when none) and how many verb entries were read.
 */
function parseRoleRules(active, kindIdx) {
  let start = kindIdx; while (start > 0 && !/^\s*---\s*$/.test(active[start - 1].raw)) start -= 1;
  let end = kindIdx; while (end < active.length - 1 && !/^\s*---\s*$/.test(active[end + 1].raw)) end += 1;
  let wildcardLine = 0; let verbCount = 0;
  const take = (key, items, line) => {
    for (const it of items) {
      const v = unquote(it);
      if (v === '') continue;
      if (key === 'verbs') verbCount += 1;
      if (v === '*' && !wildcardLine) wildcardLine = line;
    }
  };
  for (let i = start; i <= end; i += 1) {
    const m = RBAC_RULE_KEY_RE.exec(active[i].raw);
    if (!m) continue;
    const key = m[1]; let rest = m[2].replace(/\s+#.*$/, '').trim();
    if (rest.startsWith('[')) {
      let j = i; while (!rest.includes(']') && j < end) { j += 1; rest += ` ${active[j].raw.trim()}`; }
      take(key, rest.slice(1, rest.indexOf(']') === -1 ? rest.length : rest.indexOf(']')).split(','), active[i].line);
    } else if (rest !== '') take(key, rest.split(','), active[i].line);
    else {
      const baseIndent = active[i].raw.search(/\S/);
      for (let j = i + 1; j <= end; j += 1) {
        const im = /^(\s*)-\s*(.*)$/.exec(active[j].raw);
        if (!im || im[1].length < baseIndent || /^[A-Za-z]+\s*:/.test(im[2])) break;
        take(key, [im[2].replace(/\s+#.*$/, '')], active[j].line);
      }
    }
  }
  return { wildcardLine, verbCount };
}

function evaluateFileControls(relPath, content, findings, evidence, ledger) {
  const active = content.split(/\r?\n/).map((raw, idx) => ({ line: idx + 1, raw, t: raw.trim() }))
    .filter((l) => l.t && !l.t.startsWith('#') && !l.t.startsWith('//') && !l.t.startsWith('/*') && !l.t.startsWith('*'));
  const activeText = active.map((l) => l.raw).join('\n');
  const add = (i, severity, line, message) => { const c = ANNEX_A_CONTROLS[i]; findings.push({ ruleId: c.ruleId, controlId: c.controlId, severity: severity === 'BLOCKED' ? severityFor(c.ruleId, ledger) : severity, cwe: c.cwe, file: relPath, line, message }); };
  const ev = (i, line, signal) => { const c = ANNEX_A_CONTROLS[i]; evidence.push({ controlId: c.controlId, file: relPath, line, signal }); };
  const isCodeowners = path.basename(relPath).toLowerCase() === 'codeowners';
  const isYaml = /\.ya?ml$/i.test(relPath);
  const isProdCtx = /\bprod(?:uction)?\b/i.test(relPath) || PROD_CTX_RE.test(activeText);
  const roleIdxs = []; let clusterAdminLine = 0; let broadSubjLine = 0; let changeBypassFound = false;
  const prodVals = new Map(); const nonProdVals = new Map();
  for (let i = 0; i < active.length; i += 1) {
    const { line, raw } = active[i];
    const win = active.slice(Math.max(0, i - 3), Math.min(active.length, i + 4)).map((l) => l.raw).join('\n');
    if (RBAC_WILDCARD_RE.test(raw) && !RBAC_DENY_RE.test(win)) add(0, 'BLOCKED', line, 'Unrestricted wildcard admin/RBAC permission ("*") without least-privilege scope (Annex A.8.2).');
    if (!clusterAdminLine && CLUSTER_ADMIN_RE.test(raw)) clusterAdminLine = line;
    if (!broadSubjLine && BROAD_SUBJECT_RE.test(raw)) broadSubjLine = line;
    if (AUDIT_LOG_OFF_RE.test(raw)) add(1, 'BLOCKED', line, 'Audit or access logging is explicitly disabled in configuration (Annex A.8.15).');
    if ((WEAK_TLS_RE.test(raw) && !TLS_NEGATE_RE.test(raw)) || (CIPHER_KEY_RE.test(raw) && WEAK_CIPHER_VAL_RE.test(raw)) || WEAK_HASH_RE.test(raw)) add(2, 'BLOCKED', line, 'Deprecated TLS protocol, weak cipher, or weak password/token hash algorithm configured (Annex A.8.24).');
    if ((isProdCtx && DEV_BYPASS_RE.test(raw)) || SHARED_ENV_HOST_RE.test(raw) || (isProdCtx && NONPROD_IN_PROD_RE.test(raw))) add(3, 'BLOCKED', line, 'Production configuration mixes non-production database/secret targets or enables dev bypass (Annex A.8.31).');
    const kv = ENV_KV_HOST_RE.exec(raw);
    if (kv && kv[2]) (/^prod/i.test(kv[1]) ? prodVals : nonProdVals).set(kv[2].trim().toLowerCase(), line);
    if (RBAC_ROLE_KIND_RE.test(raw)) roleIdxs.push(i);
    if (AUDIT_LOG_ON_RE.test(raw)) ev(1, line, 'audit/access logging enabled');
    if ((STRONG_TLS_RE.test(raw) && !WEAK_TLS_RE.test(raw)) || STRONG_HASH_RE.test(raw) || (CIPHER_KEY_RE.test(raw) && STRONG_CIPHER_RE.test(raw) && !WEAK_CIPHER_VAL_RE.test(raw))) ev(2, line, 'modern TLS floor, strong cipher list or strong password-hash algorithm configured');
    if (isProdCtx && DEV_BYPASS_OFF_RE.test(raw)) ev(3, line, 'dev bypass explicitly off in production context');
    if (CHANGE_GOV_ON_RE.test(raw) || (isYaml && WORKFLOW_ENV_RE.test(raw)) || (isCodeowners && /^\S+\s+@?\S+/.test(raw.trim()))) ev(4, line, 'review/approval gate configured');
    if (CHANGE_BYPASS_RE.test(raw)) { changeBypassFound = true; add(4, 'BLOCKED', line, 'Change-governance configuration explicitly disables review, CODEOWNERS, or CI checks (Annex A.8.32).'); }
  }
  let cleanRoleLine = 0; let wildcardRole = false;
  for (const idx of roleIdxs) {
    const info = parseRoleRules(active, idx);
    if (info.wildcardLine) { wildcardRole = true; add(0, 'BLOCKED', info.wildcardLine, 'Kubernetes Role/ClusterRole grants a wildcard ("*") in verbs, resources or apiGroups (Annex A.8.2).'); }
    else if (info.verbCount > 0 && !cleanRoleLine) cleanRoleLine = active[idx].line;
  }
  if (cleanRoleLine && !wildcardRole && !clusterAdminLine && !findings.some((f) => f.file === relPath && f.controlId === 'A.8.2')) ev(0, cleanRoleLine, 'Kubernetes RBAC Role/ClusterRole with explicit verbs and no wildcard in verbs, resources or apiGroups');
  if (clusterAdminLine && broadSubjLine) add(0, 'BLOCKED', broadSubjLine, 'Kubernetes cluster-admin role bound to broad subject (system:authenticated / default) (Annex A.8.2).');
  if (prodVals.size > 0 && nonProdVals.size > 0 && ![...prodVals.keys()].some((v) => nonProdVals.has(v))) ev(3, [...prodVals.values()][0], 'distinct production and non-production targets');
  for (const [val, line] of prodVals.entries()) { if (nonProdVals.has(val)) add(3, 'BLOCKED', line, `Production and non-production entries share identical target "${val}" (Annex A.8.31).`); }
  if (!changeBypassFound && /\bpush\b/i.test(activeText) && /\b(?:main|master)\b/.test(activeText) && DEPLOY_STEP_RE.test(activeText) && !APPROVAL_GATE_RE.test(activeText)) {
    add(4, 'ADVISORY', (active.find((l) => DEPLOY_STEP_RE.test(l.raw)) || active[0]).line, 'Auto-deployment on push to main lacks explicit approval, environment protection, or CODEOWNERS gate (Annex A.8.32).');
  }
}

function buildAnnexAControls(findings, evidence) {
  return ANNEX_A_CONTROLS.map((c) => {
    const matched = findings.filter((f) => f.controlId === c.controlId);
    const ev = evidence.filter((e) => e.controlId === c.controlId);
    const status = matched.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : (matched.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : (ev.length > 0 ? 'PASSED' : 'NOT CHECKED'));
    const first = ev[0];
    return { controlId: c.controlId, ruleId: c.ruleId, title: c.title, status, evidenceCount: ev.length, findingCount: matched.length, ...(status === 'NOT CHECKED' ? { reason: NO_EVIDENCE_REASON } : {}), ...(first && status === 'PASSED' ? { evidenceAt: `${first.file}:${first.line}` } : {}) };
  });
}

function renderMarkdown(report) {
  const lines = [
    `# ISO/IEC 27001:2022 Annex A Technical Evidence Report: ${report.verdict}`,
    `> ${DISCLAIMER}`,
    ...(report.partial ? [`> PARTIAL: ${report.partial}`] : []),
    `- Files audited: ${report.inspectedFiles.length} | Blocking: ${report.counts.blocking} | Advisory: ${report.counts.advisory} | Not checked: ${report.notChecked.length}`,
    `- Evidence SHA-256: \`${report.evidenceDigestSha256}\``, '', '## Annex A control evidence',
    ...report.annexAControls.map((c) => `- **${c.controlId}** (${c.title}): \`${c.status}\` (evidence items: ${c.evidenceCount}, findings: ${c.findingCount})${c.evidenceAt ? ` evidence at \`${c.evidenceAt}\`` : ''}${c.reason ? ` - ${c.reason}` : ''}`),
  ];
  if (report.findings.length > 0) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.severity}]** \`${f.ruleId}\` (${f.controlId}/${f.cwe}) — \`${f.file}:${f.line}\`: ${f.message}`));
  if (report.notChecked.length > 0) lines.push('', '## Not Checked', ...report.notChecked.map((nc) => `- \`${nc.path}\` (${nc.reason})`));
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.severity === 'BLOCKED' ? 'error' : 'warning';
    if (!rulesById.has(f.ruleId)) rulesById.set(f.ruleId, { id: f.ruleId, shortDescription: { text: `ISO 27001 ${f.controlId} rule ${f.ruleId}` }, defaultConfiguration: { level }, properties: { controlId: f.controlId, cwe: f.cwe } });
    return { ruleId: f.ruleId, level, message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: toPosix(f.file) }, region: { startLine: f.line > 0 ? f.line : 1 } } }], properties: { severity: f.severity, controlId: f.controlId, cwe: f.cwe } };
  });
  return { $schema: SARIF_SCHEMA, version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest ISO 27001 Annex A Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d) } }, results, properties: { disclaimer: DISCLAIMER, verdict: report.verdict, evidenceDigestSha256: report.evidenceDigestSha256, annexAControls: report.annexAControls, notCheckedCount: (report.notChecked || []).length } }] };
}

function signIso27001Report(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: report.subjectName || 'iso27001-annex-a-audit', digest: { sha256: report.evidenceDigestSha256 } }], predicateType: ISO27001_AUDIT_PREDICATE_TYPE, predicate: { disclaimer: DISCLAIMER, verdict: report.verdict, exitCode: report.exitCode, evidenceDigestSha256: report.evidenceDigestSha256, reportDigestSha256: report.reportDigestSha256, annexAControls: report.annexAControls, inspectedFiles: report.inspectedFiles, findings: report.findings, notChecked: report.notChecked } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || derivedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyIso27001Envelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`); expectedKeyId = opts.keyId || keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const candidates = opts.keyId ? envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId)) : envelope.signatures;
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = entry && typeof entry === 'object' ? decodeStrictBase64(entry.sig) : null;
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || expectedKeyId; break; }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== ISO27001_AUDIT_PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.annexAControls)) return fail('Invalid ISO 27001 audit predicate');
  if (!safeEqualText(pred.reportDigestSha256, sha256Hex(canonicalJson({ verdict: pred.verdict, evidenceDigestSha256: pred.evidenceDigestSha256, annexAControls: pred.annexAControls, findings: pred.findings, notChecked: pred.notChecked })))) return fail('Predicate reportDigestSha256 mismatch');
  const hasBlocking = Array.isArray(pred.findings) && pred.findings.some((f) => f && f.severity === 'BLOCKED');
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the technical-evidence disclaimer');
  if (pred.verdict === 'BLOCKED' && !hasBlocking) return fail('Predicate verdict contradicts findings/coverage');
  if (pred.verdict === 'PASSED' && (hasBlocking || !Array.isArray(pred.inspectedFiles) || pred.inspectedFiles.length === 0 || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0) || pred.annexAControls.some((c) => c.status !== 'PASSED'))) return fail('Predicate verdict contradicts findings/coverage');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, annexAControls: pred.annexAControls, statement, reason: `Verified Ed25519 DSSE ISO 27001 Annex A audit (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

function auditIso27001AnnexA(opts = {}) {
  const inspectedFiles = []; const findings = []; const evidence = []; const notChecked = []; const targets = [];
  let subjectName = 'iso27001-annex-a-audit';
  if (opts.dir) { subjectName = path.basename(path.resolve(opts.dir)) || subjectName; const disc = discoverAuditFiles(opts.dir); notChecked.push(...disc.notChecked); for (const f of disc.files) targets.push({ full: f.full, rel: f.rel, rootPrefix: disc.rootPrefix }); }
  for (const fp of Array.isArray(opts.files) ? opts.files : []) { const resolved = path.resolve(fp); targets.push({ full: resolved, rel: toPosix(path.basename(resolved)), rootPrefix: null }); }
  if (!opts.dir && targets.length === 0) notChecked.push({ path: '.', reason: 'no-targets-provided' });
  const seen = new Set();
  for (const t of targets) {
    if (seen.has(t.full)) continue;
    seen.add(t.full);
    const r = readRegularFileNoFollow(t.full, MAX_FILE_BYTES, t.rootPrefix);
    if (!r.ok) { notChecked.push({ path: t.rel, reason: r.reason }); continue; }
    evaluateFileControls(t.rel, r.content, findings, evidence, opts.ledger);
    inspectedFiles.push({ path: t.rel, bytes: r.bytes, sha256: r.sha256 });
  }
  if (inspectedFiles.length === 0 && notChecked.length === 0) notChecked.push({ path: '.', reason: 'no-auditable-files-found' });
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  notChecked.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));
  findings.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length; const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const annexAControls = buildAnnexAControls(findings, evidence);
  const uncovered = annexAControls.filter((c) => c.status === 'NOT CHECKED').length;
  const hasEvidence = evidence.length > 0 || findings.length > 0;
  const partialReason = uncovered > 0 || notChecked.length > 0 ? `${uncovered} of ${annexAControls.length} controls NOT CHECKED, ${notChecked.length} file(s) not read` : null;
  const verdict = blocking > 0 ? 'BLOCKED' : (!hasEvidence ? 'NOT CHECKED' : (advisory > 0 || partialReason ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const evidenceDigestSha256 = sha256Hex(canonicalJson({ files: inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })), notChecked }));
  const reportDigestSha256 = sha256Hex(canonicalJson({ verdict, evidenceDigestSha256, annexAControls, findings, notChecked }));
  const report = { schemaVersion: 1, disclaimer: DISCLAIMER, standard: 'ISO/IEC 27001:2022 Annex A', subjectName, verdict, exitCode, ...(partialReason && verdict !== 'NOT CHECKED' ? { partial: partialReason } : {}), evidence, evidenceDigestSha256, reportDigestSha256, counts: { blocking, advisory, notChecked: notChecked.length }, annexAControls, inspectedFiles, findings, notChecked };
  report.markdown = renderMarkdown(report);
  report.dsse = opts.privateKeyPem ? signIso27001Report(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = { DISCLAIMER, ISO27001_AUDIT_PREDICATE_TYPE, ANNEX_A_CONTROLS, auditIso27001AnnexA, toSarif, renderMarkdown, signIso27001Report, verifyIso27001Envelope, readRegularFileNoFollow, atomicWriteNoFollow };
