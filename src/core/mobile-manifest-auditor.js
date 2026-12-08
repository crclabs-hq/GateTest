'use strict';

/**
 * Offline Mobile App Security Manifest Auditor.
 * Audits Android (AndroidManifest.xml, network_security_config.xml) and
 * iOS/macOS (Info.plist, *.entitlements) with four-state honesty,
 * SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 attestations.
 */

const fs = require('node:fs'), path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');

const MOBILE_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/schemas/mobile-manifest-audit/v1';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);

const defRule = (rule, severity, title, remediation) => Object.freeze({ rule, severity, title, remediation });
const RULES = Object.freeze({
  'security:android-debuggable-or-backup': defRule('security:android-debuggable-or-backup', 'BLOCKING', 'Android manifest enables debuggable build or unencrypted backup', 'Set android:debuggable="false" and android:allowBackup="false" for release builds.'),
  'tls-security:mobile-cleartext-or-ats-bypass': defRule('tls-security:mobile-cleartext-or-ats-bypass', 'BLOCKING', 'Mobile transport config allows cleartext HTTP, user CAs in base-config, or ATS bypass', 'Enforce HTTPS-only transport, remove user CAs from base-config, and disable ATS arbitrary loads.'),
  'auth-bypass:android-exported-component-unprotected': defRule('auth-bypass:android-exported-component-unprotected', 'BLOCKING', 'Exported Android component lacks an android:permission guard', 'Set android:exported="false" or require an explicit android:permission on exported components.'),
  'security:ios-entitlements-unsafe': defRule('security:ios-entitlements-unsafe', 'BLOCKING', 'Apple entitlements enable debugger attachment, disable sandbox, or disable library validation', 'Disable get-task-allow and disable-library-validation, and keep app-sandbox enabled in releases.'),
});

function classifyManifestFile(baseName) {
  if (baseName === 'AndroidManifest.xml') return 'android-manifest';
  if (baseName === 'network_security_config.xml') return 'android-netsec';
  if (baseName === 'Info.plist') return 'ios-plist';
  if (baseName.endsWith('.entitlements')) return 'ios-entitlements';
  return null;
}

function readTextNoFollow(filePath, opts = {}) {
  const maxBytes = typeof opts === 'number' ? opts : (opts.maxBytes || MAX_MANIFEST_BYTES);
  const rootReal = typeof opts === 'object' && opts ? opts.rootReal : null;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' };
  } finally {
    try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ }
  }
}

function discoverManifests(targetPath) {
  const abs = path.resolve(targetPath), entries = [], notChecked = [];
  let st;
  try { st = fs.lstatSync(abs); } catch (err) {
    notChecked.push({ path: abs, code: (err && err.code) || 'ENOENT', reason: (err && err.message) || 'Target not found' });
    return { rootReal: null, entries, notChecked };
  }
  if (st.isSymbolicLink()) {
    notChecked.push({ path: path.basename(abs), code: 'SYMLINK_REJECTED', reason: 'Symlink target rejected (O_NOFOLLOW)' });
    return { rootReal: null, entries, notChecked };
  }
  if (st.isFile()) {
    const kind = classifyManifestFile(path.basename(abs));
    if (kind) entries.push({ absPath: abs, relPath: path.basename(abs), kind });
    return { rootReal: null, entries, notChecked };
  }
  if (!st.isDirectory()) {
    notChecked.push({ path: path.basename(abs), code: 'UNSUPPORTED_TARGET', reason: 'Target is neither file nor directory' });
    return { rootReal: null, entries, notChecked };
  }
  const rootReal = fs.realpathSync(abs);
  const walk = (dir, ancestors) => {
    let dirEntries;
    try { dirEntries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Directory unreadable' });
      return;
    }
    for (const e of dirEntries) {
      const full = path.join(dir, e.name), rel = ancestors.length ? `${ancestors.join('/')}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        if (classifyManifestFile(e.name)) notChecked.push({ path: rel, code: 'SYMLINK_REJECTED', reason: 'Symlink rejected (O_NOFOLLOW)' });
        continue;
      }
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name)) walk(full, [...ancestors, e.name]); continue; }
      if (e.isFile()) { const kind = classifyManifestFile(e.name); if (kind) entries.push({ absPath: full, relPath: rel, kind }); }
    }
  };
  walk(rootReal, []);
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { rootReal, entries, notChecked };
}

const stripXmlComments = (src) => String(src || '').replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
const lineAt = (src, idx) => src.slice(0, idx).split('\n').length;
const makeFinding = (rule, severity, file, line, message) => ({ rule, severity, file, line, message, remediation: RULES[rule].remediation });

function auditManifestContent(content, relPath, kind) {
  const clean = stripXmlComments(content), findings = [];
  if (kind === 'android-manifest') {
    for (const m of clean.matchAll(/\bandroid:debuggable\s*=\s*["']true["']/gi)) {
      findings.push(makeFinding('security:android-debuggable-or-backup', 'BLOCKING', relPath, lineAt(clean, m.index), 'AndroidManifest sets android:debuggable="true"'));
    }
    for (const m of clean.matchAll(/\bandroid:allowBackup\s*=\s*["']true["']/gi)) {
      findings.push(makeFinding('security:android-debuggable-or-backup', 'ADVISORY', relPath, lineAt(clean, m.index), 'AndroidManifest enables android:allowBackup="true"'));
    }
    for (const m of clean.matchAll(/\bandroid:usesCleartextTraffic\s*=\s*["']true["']/gi)) {
      findings.push(makeFinding('tls-security:mobile-cleartext-or-ats-bypass', 'BLOCKING', relPath, lineAt(clean, m.index), 'AndroidManifest enables android:usesCleartextTraffic="true"'));
    }
    for (const m of clean.matchAll(/<(activity|service|receiver|provider)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi)) {
      const tag = m[1].toLowerCase(), attrs = m[2] || '', body = m[3] || '';
      if (!/\bandroid:exported\s*=\s*["']true["']/i.test(attrs)) continue;
      if (/\bandroid:permission\s*=\s*["'][^"']+["']/i.test(attrs)) continue;
      if (tag === 'activity' && body.includes('android.intent.action.MAIN') && body.includes('android.intent.category.LAUNCHER')) continue;
      const nameMatch = /\bandroid:name\s*=\s*["']([^"']+)["']/i.exec(attrs);
      findings.push(makeFinding('auth-bypass:android-exported-component-unprotected', 'BLOCKING', relPath, lineAt(clean, m.index), `Exported <${tag}>${nameMatch ? ` "${nameMatch[1]}"` : ''} lacks android:permission`));
    }
  } else if (kind === 'android-netsec') {
    for (const m of clean.matchAll(/\bcleartextTrafficPermitted\s*=\s*["']true["']/gi)) {
      findings.push(makeFinding('tls-security:mobile-cleartext-or-ats-bypass', 'BLOCKING', relPath, lineAt(clean, m.index), 'network_security_config enables cleartextTrafficPermitted="true"'));
    }
    for (const blk of clean.matchAll(/<base-config\b[^>]*>[\s\S]*?<\/base-config>/gi)) {
      for (const cert of blk[0].matchAll(/<certificates\b[^>]*\bsrc\s*=\s*["']user["']/gi)) {
        findings.push(makeFinding('tls-security:mobile-cleartext-or-ats-bypass', 'BLOCKING', relPath, lineAt(clean, blk.index + cert.index), 'network_security_config trusts user certificates inside <base-config>'));
      }
    }
  } else if (kind === 'ios-plist') {
    for (const m of clean.matchAll(/<key>\s*(NSAllowsArbitraryLoads|NSExceptionAllowsInsecureHTTPLoads)\s*<\/key>\s*<true\s*\/>/gi)) {
      findings.push(makeFinding('tls-security:mobile-cleartext-or-ats-bypass', 'BLOCKING', relPath, lineAt(clean, m.index), `Info.plist enables ${m[1]} (ATS bypass)`));
    }
  } else if (kind === 'ios-entitlements') {
    for (const m of clean.matchAll(/<key>\s*(get-task-allow|com\.apple\.security\.cs\.disable-library-validation)\s*<\/key>\s*<true\s*\/>/gi)) {
      findings.push(makeFinding('security:ios-entitlements-unsafe', 'BLOCKING', relPath, lineAt(clean, m.index), `Entitlements enable unsafe ${m[1]}`));
    }
    for (const m of clean.matchAll(/<key>\s*(com\.apple\.security\.app-sandbox)\s*<\/key>\s*<false\s*\/>/gi)) {
      findings.push(makeFinding('security:ios-entitlements-unsafe', 'BLOCKING', relPath, lineAt(clean, m.index), `Entitlements disable ${m[1]}`));
    }
  }
  return findings;
}

function auditMobileManifests(targetOrOpts, opts = {}) {
  const target = typeof targetOrOpts === 'string' ? targetOrOpts : (targetOrOpts && targetOrOpts.target) || '.';
  const cfg = typeof targetOrOpts === 'object' && targetOrOpts ? targetOrOpts : opts;
  const { rootReal, entries, notChecked } = discoverManifests(target);
  const files = [], findings = [];
  let androidManifests = 0, iosPlists = 0, entitlements = 0;

  for (const item of entries) {
    const read = readTextNoFollow(item.absPath, { rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    files.push({ path: item.relPath, kind: item.kind, sha256: read.sha256, bytes: read.bytes });
    if (item.kind === 'android-manifest' || item.kind === 'android-netsec') androidManifests += 1;
    else if (item.kind === 'ios-plist') iosPlists += 1;
    else if (item.kind === 'ios-entitlements') entitlements += 1;
    findings.push(...auditManifestContent(read.content, item.relPath, item.kind));
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${files.length} mobile manifest(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blocking === 0)) {
    status = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or rejected` : 'No Android or iOS manifest or entitlements files found';
  } else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking mobile manifest finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory mobile manifest finding(s)`; }

  return {
    schemaVersion: '1.0.0', predicateType: MOBILE_AUDIT_PREDICATE_TYPE,
    generatedAt: cfg.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(target)), status, reason, files, findings, notChecked,
    summary: { filesAudited: files.length, androidManifests, iosPlists, entitlements, blocking, advisory },
  };
}

function formatMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    '# GateTest Mobile Manifest Security Audit', '',
    `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`,
    `- **Files Audited:** ${s.filesAudited || 0} (Android: ${s.androidManifests || 0}, iOS Plists: ${s.iosPlists || 0}, Entitlements: ${s.entitlements || 0})`,
    `- **Findings:** ${s.blocking || 0} blocking, ${s.advisory || 0} advisory`, '',
  ];
  if ((report.findings || []).length) {
    lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`);
    lines.push('');
  }
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Mobile Manifest Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.rule, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKING' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

const signDsse = (report, privateKeyPem, keyId) => signDsseStatement(report, privateKeyPem, {
  predicateType: MOBILE_AUDIT_PREDICATE_TYPE,
  keyId,
  buildSubjects: (r) => ((r.files || []).length ? r.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: r.target || 'mobile-manifests', digest: { sha256: sha256Hex(canonicalJson(r)) } }]),
});
const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: MOBILE_AUDIT_PREDICATE_TYPE, requireKeyIdMatch: false });
  if (!res.ok) return res;
  if (!VALID_STATUSES.has(res.report.status)) return { ok: false, valid: false, verified: false, status: 'tampered', reason: 'Statement missing valid mobile audit status' };
  return { ...res, auditStatus: res.report.status };
};

module.exports = { MOBILE_AUDIT_PREDICATE_TYPE, RULES, readTextNoFollow, auditManifestContent, auditMobileManifests, formatMarkdown, formatSarif, signDsse, verifyDsse };
