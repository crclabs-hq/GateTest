'use strict';

/**
 * Deterministic, zero-egress SOC 2 evidence collectors and safe file I/O.
 *
 * Security invariants:
 * - Every file open uses O_NOFOLLOW + fstatSync regular-file & size checks.
 * - Policy manifest paths enforce realpath containment inside baseDir and
 *   constant-time SHA-256 verification via crypto.timingSafeEqual.
 * - Host evidence `auto` mode is strictly read-only and zero-egress; any
 *   unreadable or absent source is recorded as NOT CHECKED with its reason.
 * - Excludes WALK_EXCLUDES plus test/fixture/demo directories so fixture
 *   files never pollute real repository audits.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { gitSync } = require('./hosted-mode');
const { isExcludedDirAt } = require('./walk-excludes');
const { getComplianceMapping, hasExplicitMapping } = require('./compliance-mappings');
const { TSC_CRITERIA, criterionById } = require('./soc2-tsc-catalog');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_DEPTH = 6;
const MAX_WALK_FILES = 15000;
const DEFAULT_LIVE_AUDIT_PATH = '/var/lib/gatetest/audit/latest.json';
const RDONLY_NF = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const WR_EXCL_NF = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const AUDIT_FIXTURE_DIRS = new Set([
  'tests', 'test', '__tests__', 'fixtures', 'demos', 'demo',
  'benchmarks', 'corpus', 'reliability-corpus', 'arena-scaffold', '.playwright-mcp',
]);

const LOCKFILE_NAMES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'cargo.lock', 'go.sum', 'poetry.lock', 'uv.lock', 'gemfile.lock',
]);

const WEAK_TLS_RE = /(?:^|[\s,:="'[])(?:SSLv[23]|TLSv?1(?:\.[01])?|TLS_1_[01])(?:$|[\s,:="'\]+;])/i;
const TLS_OFF_RE = /(?:^|\s)tls\s+off(?:$|[\s;#}])/i;
const TLS_NEGATE_RE = /\b(?:disable|deny|reject|forbid|exclude|block|no)[_-]?(?:tls|ssl|protocols?)/i;
const AUDIT_LOG_OFF_RE = /(?:["']?(?:audit[_-]?log(?:ging|s)?|auditLog(?:ging)?|auditEnabled)["']?\s*[:=]\s*["']?(?:false|off|disabled|none)["']?|\baccess_log\s+off\b)/i;
const CHANGE_BYPASS_RE = /(?:["']?(?:skip[_-]?checks|bypass[_-]?review|bypass[_-]?branch[_-]?protection|allow[_-]?force[_-]?push)["']?\s*[:=]\s*["']?true["']?|["']?required[_-]?approving[_-]?review[_-]?count["']?\s*[:=]\s*0\b)/i;
const SYSTEMD_HARDEN_RE = /^\s*(?:NoNewPrivileges|ProtectSystem|ProtectHome|PrivateTmp|DynamicUser|User|CapabilityBoundingSet|RestrictAddressFamilies|SystemCallFilter)\s*=/i;
const TLS_POSITIVE_RE = /(?:ssl_protocols\s+[^\n]*TLSv1\.[23]|protocols\s+tls1\.[23]|tls\s+(?:internal|\{|(?!off(?:$|[\s;#}]))[^\s#]+)|https:\/\/|^\s*[a-z0-9.-]+\.(?:com|io|org|net|ai)\s*\{)/i;
const PASS_MODULE_STATUSES = new Set(['passed', 'pass', 'ok']);

const WORKFLOW_PREFIXES = Object.freeze([
  '.merjax/workflows/',
  '.gluecron/workflows/', // retired-ok: legacy CI workflow directory name
  '.github/workflows/',
]);

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
const closeQuiet = (fd) => {
  if (fd !== null) {
    try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: descriptor cleanup */ }
  }
};

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function openRegularNoFollow(filePath, rootPrefix) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  }
  const resolved = path.resolve(filePath);
  let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { closeQuiet(fd); return { ok: false, code: 'NOTFILE', reason: 'not-regular-file' }; }
    if (rootPrefix !== null && rootPrefix !== undefined) {
      if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) { closeQuiet(fd); return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const resolvedRoot = path.resolve(rootPrefix);
      let realRoot;
      try { realRoot = fs.realpathSync(resolvedRoot); } catch { closeQuiet(fd); return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) { closeQuiet(fd); return { ok: false, code: 'EACCES', reason: 'path-escape-refused' }; }
      const rel = path.relative(resolvedRoot, resolved);
      const expected = (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? path.join(realRoot, rel) : resolved;
      if (real !== expected) { closeQuiet(fd); return { ok: false, code: 'ELOOP', reason: 'symlink-refused' }; }
    }
    return { ok: true, fd, st };
  } catch (err) {
    closeQuiet(fd);
    const code = (err && err.code) || 'EIO';
    return { ok: false, code, reason: code === 'ELOOP' ? 'symlink-refused' : `read-error:${code}` };
  }
}

function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES, rootPrefix = null) {
  const opened = openRegularNoFollow(filePath, rootPrefix);
  if (!opened.ok) return opened;
  try {
    if (opened.st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large' };
    const buf = fs.readFileSync(opened.fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    return { ok: false, code, reason: `read-error:${code}` };
  } finally { closeQuiet(opened.fd); }
}

function hashRegularFileNoFollow(filePath, rootPrefix = null) {
  const opened = openRegularNoFollow(filePath, rootPrefix);
  if (!opened.ok) return opened;
  try {
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0; let total = 0;
    while ((bytesRead = fs.readSync(opened.fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    return { ok: true, bytes: total, sha256: hash.digest('hex') };
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    return { ok: false, code, reason: `read-error:${code}` };
  } finally { closeQuiet(opened.fd); }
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

function classifyRepoFile(rel) {
  const lower = rel.toLowerCase();
  const base = path.basename(lower);
  const signals = [];
  if (lower === 'security.md' || lower === 'docs/security.md' || lower === '.github/security.md') signals.push('security-policy');
  if (lower === 'codeowners' || lower === '.github/codeowners' || lower === 'docs/codeowners') signals.push('codeowners');
  if (WORKFLOW_PREFIXES.some((p) => lower.startsWith(p)) && (lower.endsWith('.yml') || lower.endsWith('.yaml'))) signals.push('ci-workflows');
  if (LOCKFILE_NAMES.has(base) && !lower.includes('/')) signals.push('lockfile');
  if (base === 'caddyfile' || base.startsWith('caddyfile.') || (base.includes('nginx') && base.endsWith('.conf')) || (base.includes('tls') && base.endsWith('.conf'))) signals.push('tls-proxy-config');
  if (base.endsWith('.service') && (lower.startsWith('infra/') || lower.startsWith('scripts/'))) signals.push('systemd-hardening');
  if ((lower.startsWith('infra/') || lower.startsWith('scripts/') || lower.startsWith('docs/')) && (base.includes('backup') || base.includes('restore') || base.includes('litestream') || base.startsWith('dr-'))) signals.push('backup-dr');
  if (base === '.env.example' || base === '.env.production.example') signals.push('env-template');
  if (lower.startsWith('infra/auditd/') || base.includes('audit-log') || base.includes('audit_log') || base.includes('audit-box') || base.includes('security-posture')) signals.push('audit-logging');
  if ((lower.startsWith('infra/') || lower.startsWith('src/core/') || lower.startsWith('config/') || lower.startsWith('scripts/')) && (base.includes('nftables') || base.includes('firewall') || base.includes('rbac') || base.includes('permission') || base.includes('auth'))) signals.push('rbac-auth');
  if (base === 'privacy.md' || lower.includes('/legal/privacy') || lower.startsWith('legal/privacy') || lower.startsWith('docs/legal/privacy')) signals.push('privacy-notice');
  if (lower === 'deploy.md' || lower.startsWith('docs/ops/') || lower.startsWith('docs/deploy/') || base.includes('incident') || base.includes('runbook')) signals.push('runbook-ir');
  if ((base.endsWith('.timer') && (lower.startsWith('infra/') || lower.startsWith('scripts/'))) || lower.startsWith('infra/lgtm/') || ((lower.startsWith('infra/') || lower.startsWith('scripts/')) && (base.includes('health') || base.includes('probe') || base.includes('watchdog') || base.includes('monitor')))) signals.push('capacity-monitoring');
  if (lower === '.gatetest.json' || lower === '.gitleaks.toml' || lower.startsWith('.githooks/') || lower.startsWith('.husky/') || base.includes('dependency-audit')) signals.push('dependency-audit');
  return signals;
}

function inspectConfigLines(rel, content, matchedSignals, exceptions) {
  const lines = content.split(/\r?\n/);
  let hasSystemdHardening = false;
  let hasTlsPositive = false;
  let hasTlsWeakOrOff = false;
  const isTls = matchedSignals.includes('tls-proxy-config');
  const isSystemd = matchedSignals.includes('systemd-hardening');
  const isWorkflowOrGov = matchedSignals.includes('ci-workflows') || matchedSignals.includes('codeowners') || rel.toLowerCase().endsWith('.yml') || rel.toLowerCase().endsWith('.yaml') || rel.toLowerCase().endsWith('.json');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    const lineNo = i + 1;
    if (isTls && ((WEAK_TLS_RE.test(raw) && !TLS_NEGATE_RE.test(raw)) || TLS_OFF_RE.test(raw))) {
      hasTlsWeakOrOff = true;
      exceptions.push({ ruleId: 'soc2-weak-tls-protocol', criteria: ['CC6.7', 'CC6.6'], file: rel, line: lineNo, message: 'Deprecated SSL/TLS protocol (SSLv2/SSLv3/TLS 1.0/1.1) or disabled TLS (tls off) configured in proxy/TLS file.' });
    }
    if (isTls && !TLS_OFF_RE.test(raw) && TLS_POSITIVE_RE.test(raw)) hasTlsPositive = true;
    if (isSystemd && SYSTEMD_HARDEN_RE.test(raw)) hasSystemdHardening = true;
    if ((isTls || isWorkflowOrGov || matchedSignals.includes('audit-logging')) && AUDIT_LOG_OFF_RE.test(raw)) {
      exceptions.push({ ruleId: 'soc2-audit-logging-disabled', criteria: ['CC7.1', 'CC4.1'], file: rel, line: lineNo, message: 'Audit or access logging is explicitly disabled in configuration.' });
    }
    if (isWorkflowOrGov && CHANGE_BYPASS_RE.test(raw)) {
      exceptions.push({ ruleId: 'soc2-change-governance-bypass', criteria: ['CC8.1', 'CC5.2'], file: rel, line: lineNo, message: 'Change-governance configuration explicitly bypasses review, branch protection, or checks.' });
    }
  }
  return { hasSystemdHardening, hasTlsPositive: hasTlsPositive && !hasTlsWeakOrOff };
}

function collectRepoEvidence(rootDir) {
  const evidence = [];
  const exceptions = [];
  const notChecked = [];
  const inspectedFiles = [];
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    return { ok: false, realRoot: null, evidence, exceptions, notChecked: [{ source: 'repo', path: '.', reason: 'no-target-directory-provided' }], inspectedFiles };
  }
  const resolved = path.resolve(rootDir);
  let fd = null;
  try {
    fd = fs.openSync(resolved, RDONLY_NF);
    if (!fs.fstatSync(fd).isDirectory()) {
      return { ok: false, realRoot: null, evidence, exceptions, notChecked: [{ source: 'repo', path: resolved, reason: 'not-a-directory' }], inspectedFiles };
    }
  } catch (err) {
    const reason = err && err.code === 'ELOOP' ? 'symlink-refused' : `dir-error:${(err && err.code) || 'EIO'}`;
    return { ok: false, realRoot: null, evidence, exceptions, notChecked: [{ source: 'repo', path: resolved, reason }], inspectedFiles };
  } finally {
    closeQuiet(fd);
  }
  const realRoot = fs.realpathSync(resolved);
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  let walked = 0;
  let truncated = false;
  const walk = (curDir, ancestors, depth) => {
    if (depth > MAX_WALK_DEPTH || truncated) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ source: 'repo', path: toPosix(path.relative(realRoot, curDir) || '.'), reason: `readdir-error:${(err && err.code) || 'EIO'}` });
      return;
    }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      if (walked >= MAX_WALK_FILES) { truncated = true; return; }
      const full = path.join(curDir, entry.name);
      const rel = toPosix(path.relative(realRoot, full));
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (AUDIT_FIXTURE_DIRS.has(entry.name) || isExcludedDirAt(ancestors, entry.name)) continue;
        walk(full, [...ancestors, entry.name], depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      walked += 1;
      const signals = classifyRepoFile(rel);
      if (signals.length === 0) continue;
      const isLockOnly = signals.length === 1 && signals[0] === 'lockfile';
      if (isLockOnly) {
        const h = hashRegularFileNoFollow(full, rootPrefix);
        if (!h.ok) { notChecked.push({ source: 'repo', path: rel, reason: h.reason }); continue; }
        inspectedFiles.push({ path: rel, bytes: h.bytes, sha256: h.sha256 });
        evidence.push({ source: 'repo-static', signal: 'lockfile', path: rel, sha256: h.sha256, detail: `Pinned dependency lockfile (${h.bytes} bytes)` });
        continue;
      }
      const r = readRegularFileNoFollow(full, MAX_FILE_BYTES, rootPrefix);
      if (!r.ok) { notChecked.push({ source: 'repo', path: rel, reason: r.reason }); continue; }
      inspectedFiles.push({ path: rel, bytes: r.bytes, sha256: r.sha256 });
      const check = inspectConfigLines(rel, r.content, signals, exceptions);
      for (const sig of signals) {
        if (sig === 'systemd-hardening' && !check.hasSystemdHardening) continue;
        if (sig === 'tls-proxy-config' && !check.hasTlsPositive) continue;
        evidence.push({ source: 'repo-static', signal: sig, path: rel, sha256: r.sha256, detail: `Verified ${sig} artifact` });
      }
    }
  };
  walk(realRoot, [], 0);
  if (truncated) notChecked.push({ source: 'repo', path: '.', reason: `walk-limit-reached:${MAX_WALK_FILES}` });
  inspectedFiles.sort((a, b) => cmpStr(a.path, b.path));
  return { ok: true, realRoot, rootPrefix, evidence, exceptions, notChecked, inspectedFiles };
}

function evaluatePolicyManifest(manifestPath, opts = {}) {
  const evidence = [], exceptions = [], notChecked = [];
  const fail = (p, reason) => ({ ok: false, provided: true, evidence, exceptions, notChecked: [{ source: 'policy-manifest', path: String(p), reason }] });
  if (!manifestPath) return { ok: true, provided: false, evidence, exceptions, notChecked };
  if (PATH_TRAVERSAL_RE.test(String(manifestPath))) return fail(manifestPath, 'path-traversal-refused');
  const readRes = readRegularFileNoFollow(manifestPath, MAX_FILE_BYTES);
  if (!readRes.ok) return fail(manifestPath, readRes.reason);
  let parsed;
  try { parsed = JSON.parse(readRes.content); } catch (err) { return fail(manifestPath, `invalid-json:${err.message}`); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.artifacts)) return fail(manifestPath, 'manifest-missing-artifacts-array');
  const manifestDir = path.dirname(fs.realpathSync(path.resolve(manifestPath)));
  const manifestPrefix = manifestDir.endsWith(path.sep) ? manifestDir : `${manifestDir}${path.sep}`;
  const rawBase = typeof parsed.baseDir === 'string' && parsed.baseDir.trim() ? parsed.baseDir : '.';
  if (PATH_TRAVERSAL_RE.test(rawBase) || path.isAbsolute(rawBase) || rawBase.includes('\0')) return fail(rawBase, 'invalid-base-dir');
  const candidate = path.resolve(manifestDir, rawBase);
  let baseReal; let baseFd = null;
  try {
    baseFd = fs.openSync(candidate, RDONLY_NF);
    if (!fs.fstatSync(baseFd).isDirectory()) throw Object.assign(new Error('not-dir'), { code: 'ENOTDIR' });
    baseReal = fs.realpathSync(candidate);
  } catch (err) {
    return fail(rawBase, err && err.code === 'ELOOP' ? 'symlink-base-dir-refused' : `invalid-base-dir:${(err && err.code) || 'EIO'}`);
  } finally { closeQuiet(baseFd); }
  if ((baseReal !== manifestDir && !baseReal.startsWith(manifestPrefix)) || baseReal !== candidate) return fail(rawBase, 'symlink-base-dir-refused');
  const basePrefix = baseReal.endsWith(path.sep) ? baseReal : `${baseReal}${path.sep}`;
  const nowMs = (opts.now instanceof Date ? opts.now : new Date()).getTime();
  for (let idx = 0; idx < parsed.artifacts.length; idx += 1) {
    const item = parsed.artifacts[idx];
    const id = String((item && item.id) || `artifact-${idx + 1}`);
    const criteria = Array.isArray(item && item.criteria) ? item.criteria.filter((c) => Boolean(criterionById(c))) : [];
    if (criteria.length === 0) {
      notChecked.push({ source: 'policy-manifest', path: id, reason: 'no-valid-tsc-criteria' });
      continue;
    }
    const relPath = typeof item.path === 'string' ? item.path.trim() : '';
    if (!relPath || path.isAbsolute(relPath) || PATH_TRAVERSAL_RE.test(relPath) || relPath.includes('\0')) {
      exceptions.push({ ruleId: 'policy-artifact-missing', criteria, file: relPath || id, line: 1, message: `Policy artifact "${id}" has invalid or escaping path "${relPath}".` });
      continue;
    }
    const targetFull = path.resolve(baseReal, relPath);
    if (!targetFull.startsWith(basePrefix)) {
      exceptions.push({ ruleId: 'policy-artifact-missing', criteria, file: relPath, line: 1, message: `Policy artifact "${id}" escapes manifest base directory.` });
      continue;
    }
    const hashRes = hashRegularFileNoFollow(targetFull, basePrefix);
    if (!hashRes.ok) {
      exceptions.push({ ruleId: 'policy-artifact-missing', criteria, file: relPath, line: 1, message: `Policy artifact "${id}" unreadable or symlink refused (${hashRes.reason}).` });
      continue;
    }
    const declaredSha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(declaredSha) || !safeEqualText(hashRes.sha256, declaredSha)) {
      exceptions.push({ ruleId: 'policy-hash-mismatch', criteria, file: relPath, line: 1, message: `Policy artifact "${id}" SHA-256 mismatch (declared ${declaredSha.slice(0, 12) || 'invalid'}, actual ${hashRes.sha256.slice(0, 12)}).` });
      continue;
    }
    const expMs = Date.parse(String(item.expiresAt || ''));
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      exceptions.push({ ruleId: 'policy-expired', criteria, file: relPath, line: 1, message: `Policy artifact "${id}" is expired or missing valid expiresAt (${String(item.expiresAt || 'missing')}).` });
      continue;
    }
    evidence.push({
      source: 'policy-manifest',
      id,
      title: String(item.title || id),
      path: toPosix(relPath),
      sha256: hashRes.sha256,
      expiresAt: new Date(expMs).toISOString(),
      owner: String(item.owner || 'unassigned'),
      criteria,
      detail: `Verified SHA-256 policy attestation (expires ${new Date(expMs).toISOString()})`,
    });
  }
  return { ok: true, provided: true, manifestSha256: readRes.sha256, evidence, exceptions, notChecked };
}

function ingestHostChecksObject(parsed, sourceLabel, evidence, exceptions, notChecked) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.checks)) {
    notChecked.push({ source: sourceLabel, path: sourceLabel, reason: 'host-evidence-missing-checks-array' });
    return false;
  }
  for (const ch of parsed.checks) {
    if (!ch || typeof ch !== 'object') continue;
    const checkId = String(ch.id || 'unnamed-check');
    const explicit = Array.isArray(ch.criteria) ? ch.criteria.filter((c) => Boolean(criterionById(c))) : [];
    const criteria = explicit.length > 0 ? explicit : TSC_CRITERIA.filter((c) => c.hostChecks.includes(checkId)).map((c) => c.id);
    const status = String(ch.status || '').toLowerCase();
    const ref = String(ch.evidenceRef || ch.path || sourceLabel);
    const detail = String(ch.detail || ch.message || checkId);
    if (status === 'passed' || status === 'evidenced') {
      if (criteria.length > 0) evidence.push({ source: sourceLabel, checkId, path: ref, criteria, detail });
    } else if (status === 'failed' || status === 'exception') {
      exceptions.push({ ruleId: `host-check-failed:${checkId}`, criteria: criteria.length > 0 ? criteria : ['CC7.1'], file: ref, line: 1, message: `Host check "${checkId}" failed: ${detail}` });
    } else {
      notChecked.push({ source: sourceLabel, path: ref, reason: String(ch.reason || `host-check-not-checked:${checkId}`) });
    }
  }
  return true;
}

function collectHostEvidence(hostEvidenceOpt, repoRoot, opts = {}) {
  const evidence = [], exceptions = [], notChecked = [];
  if (!hostEvidenceOpt) return { ok: true, mode: 'none', git: null, fileSha256: null, evidence, exceptions, notChecked };
  if (hostEvidenceOpt === 'auto') {
    let gitInfo = null;
    if (repoRoot) {
      try {
        const gitOpts = { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], hosted: Boolean(opts.hosted) };
        gitInfo = { head: gitSync(['rev-parse', 'HEAD'], gitOpts).trim(), branch: gitSync(['rev-parse', '--abbrev-ref', 'HEAD'], gitOpts).trim() };
      } catch (err) {
        notChecked.push({ source: 'host-evidence:auto', path: '.git', reason: `git-unavailable:${err && err.code ? err.code : 'not-a-git-repo'}` });
      }
    }
    const livePath = opts.liveAuditPath || DEFAULT_LIVE_AUDIT_PATH;
    const liveRes = readRegularFileNoFollow(livePath, MAX_FILE_BYTES);
    if (liveRes.ok) {
      try { ingestHostChecksObject(JSON.parse(liveRes.content), 'host-evidence:auto', evidence, exceptions, notChecked); }
      catch (err) { notChecked.push({ source: 'host-evidence:auto', path: livePath, reason: `invalid-json:${err.message}` }); }
    } else {
      notChecked.push({ source: 'host-evidence:auto', path: livePath, reason: `live-host-audit-unavailable:${liveRes.reason}` });
    }
    return { ok: true, mode: 'auto', git: gitInfo, fileSha256: liveRes.ok ? liveRes.sha256 : null, evidence, exceptions, notChecked };
  }
  const fail = (reason, fileSha256 = null) => {
    notChecked.push({ source: 'host-evidence:file', path: String(hostEvidenceOpt), reason });
    return { ok: false, mode: 'file', git: null, fileSha256, evidence, exceptions, notChecked };
  };
  if (PATH_TRAVERSAL_RE.test(String(hostEvidenceOpt))) return fail('path-traversal-refused');
  const fileRes = readRegularFileNoFollow(hostEvidenceOpt, MAX_FILE_BYTES);
  if (!fileRes.ok) return fail(fileRes.reason);
  let parsed;
  try { parsed = JSON.parse(fileRes.content); } catch (err) { return fail(`invalid-json:${err.message}`, fileRes.sha256); }
  const valid = ingestHostChecksObject(parsed, 'host-evidence:file', evidence, exceptions, notChecked);
  return { ok: valid, mode: 'file', git: null, fileSha256: fileRes.sha256, evidence, exceptions, notChecked };
}

function isBlockingScanCheck(chk, threshold) {
  if (!chk || chk.passed || chk.suppressed || chk.overriddenBy || chk.verdictSource === 'model') return false;
  const sev = typeof chk.severity === 'string' ? chk.severity.toLowerCase() : '';
  if (sev !== 'error' && sev !== 'critical') return false;
  return (typeof chk.confidence === 'number' ? chk.confidence : 1.0) >= (typeof threshold === 'number' ? threshold : 0.7);
}

function ingestScanJson(scanJsonPath) {
  const evidence = [], exceptions = [], notChecked = [];
  if (!scanJsonPath) return { ok: true, provided: false, fileSha256: null, evidence, exceptions, notChecked };
  const fail = (reason, fileSha256 = null) => {
    notChecked.push({ source: 'scan-json', path: String(scanJsonPath), reason });
    return { ok: false, provided: true, fileSha256, evidence, exceptions, notChecked };
  };
  if (PATH_TRAVERSAL_RE.test(String(scanJsonPath))) return fail('path-traversal-refused');
  const readRes = readRegularFileNoFollow(scanJsonPath, 10 * 1024 * 1024);
  if (!readRes.ok) return fail(readRes.reason);
  let summary;
  try { summary = JSON.parse(readRes.content); } catch (err) { return fail(`invalid-json:${err.message}`, readRes.sha256); }
  if (!summary || typeof summary !== 'object' || Array.isArray(summary) || !Array.isArray(summary.results)) {
    return fail('scan-json-missing-results-array', readRes.sha256);
  }
  const untrusted = [];
  if (summary.nothingChecked) untrusted.push('nothingChecked');
  if (summary.interrupted) untrusted.push('interrupted');
  if (summary.budgetLimited) untrusted.push('budgetLimited');
  if (summary.reportOnly) untrusted.push('reportOnly');
  if (String(summary.gateStatus || '').trim().toUpperCase().replace(/[\s-]+/g, '_') === 'NOT_CHECKED') untrusted.push('gateStatus:NOT_CHECKED');
  const summaryUntrusted = untrusted.length > 0;
  if (summaryUntrusted) notChecked.push({ source: 'scan-json', path: String(scanJsonPath), reason: `scan-summary-untrusted:${untrusted.join(',')}` });
  const threshold = typeof summary.confidenceThreshold === 'number' ? summary.confidenceThreshold : undefined;
  const baseName = toPosix(path.basename(scanJsonPath));
  for (const modRes of summary.results) {
    if (!modRes || typeof modRes !== 'object') {
      notChecked.push({ source: 'scan-json', path: baseName, reason: 'scan-module-malformed' });
      continue;
    }
    if (!hasExplicitMapping(modRes.module)) continue;
    const validCriteria = getComplianceMapping(modRes.module).soc2.filter((id) => Boolean(criterionById(id)));
    if (validCriteria.length === 0) continue;
    const modStatus = typeof modRes.status === 'string' ? modRes.status.trim().toLowerCase() : '';
    const modPath = `${baseName}#${modRes.module}`;
    if (!Array.isArray(modRes.checks)) {
      const reason = modRes.checks === undefined && modStatus && !PASS_MODULE_STATUSES.has(modStatus)
        ? `scan-module-incomplete:${modStatus}`
        : 'scan-module-malformed-checks';
      notChecked.push({ source: 'scan-json', path: modPath, reason });
      continue;
    }
    const blockingChecks = modRes.checks.filter((chk) => isBlockingScanCheck(chk, threshold));
    if (blockingChecks.length > 0) {
      for (const chk of blockingChecks) {
        exceptions.push({
          ruleId: `scan-blocking:${modRes.module}`,
          criteria: validCriteria,
          file: toPosix(chk.file || scanJsonPath),
          line: Number.isInteger(chk.line) && chk.line > 0 ? chk.line : 1,
          message: String(chk.message || chk.name || `Blocking finding from ${modRes.module}`),
        });
      }
    } else if (!PASS_MODULE_STATUSES.has(modStatus) || modRes.passed === false) {
      const tag = modRes.passed === false ? 'passed-false' : (modStatus || 'missing-status');
      notChecked.push({ source: 'scan-json', path: modPath, reason: `scan-module-incomplete:${tag}` });
    } else if (!summaryUntrusted) {
      evidence.push({ source: 'scan-json', module: modRes.module, path: baseName, criteria: validCriteria, detail: `GateTest module "${modRes.module}" ran with 0 blocking findings` });
    }
  }
  return { ok: true, provided: true, fileSha256: readRes.sha256, evidence, exceptions, notChecked };
}

module.exports = {
  MAX_FILE_BYTES,
  DEFAULT_LIVE_AUDIT_PATH,
  sha256Hex,
  cmpStr,
  toPosix,
  safeEqualText,
  readRegularFileNoFollow,
  hashRegularFileNoFollow,
  atomicWriteNoFollow,
  collectRepoEvidence,
  evaluatePolicyManifest,
  collectHostEvidence,
  ingestScanJson,
};
