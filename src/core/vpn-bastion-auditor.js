'use strict';

/**
 * Offline WireGuard, OpenVPN, IPsec & Zero-Trust Bastion VPN Posture Auditor.
 * Zero-egress deterministic engine with four-state honesty and Ed25519 DSSE v1 signing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');
const { writeFileAtomic } = require('./atomic-write');

const VPN_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/attestations/vpn-bastion-posture/v1';
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const PLACEHOLDER_RE = /^(?:<[^>]+>|\$\{?[\w.-]+\}?|file:|\/|REPLACE|CHANGE|REDACTED|EXAMPLE)/i;
const OVPN_WEAK_CIPHERS = new Set(['BF-CBC', 'DES-EDE3-CBC', 'DES-CBC', 'AES-128-CBC', 'RC2-CBC', 'CAST5-CBC', 'NONE']);
const OVPN_WEAK_AUTH = new Set(['MD5', 'SHA1', 'SHA', 'NONE']);
const IPSEC_WEAK_TOKENS = new Set(['3des', 'des', 'md5', 'sha1', 'modp768', 'modp1024', 'null']);
const CANDIDATE_FILE_RE = /^(?:wg[^/]*|openvpn[^/]*|ipsec|swanctl)\.conf$|\.ovpn$/i;

const RULE_META = Object.freeze({
  'security:vpn-plaintext-private-key': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-798', title: 'Plaintext VPN private key committed in configuration' }),
  'security:vpn-overbroad-allowed-ips': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-284', title: 'Overbroad VPN routing or client-to-client lateral movement enabled' }),
  'tls-security:vpn-weak-cipher-or-auth': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-327', title: 'Weak VPN cipher, digest, DH group, or legacy TLS/IKEv1 protocol' }),
  'security:vpn-missing-preshared-or-mfa': Object.freeze({ severity: 'ADVISORY', cwe: 'CWE-308', title: 'Missing VPN preshared key or TLS control-channel authentication' }),
});

const codedError = (msg, code) => Object.assign(new Error(msg), { code });
const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);

const readFileNoFollow = (filePath, label = 'file', maxBytes = MAX_CONFIG_BYTES, rootPrefix = null) => {
  const resolved = typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0') ? path.resolve(filePath) : String(filePath);
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, rootPrefix === undefined || rootPrefix === null ? null : normDarwin(rootPrefix));
  if (r.ok) return { path: resolved, content: r.content };
  if (r.reason === 'symlink-refused') throw codedError(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
  if (r.reason === 'not-regular-file') throw codedError(`${label} must be a regular file: ${resolved}`, 'EINVAL');
  if (r.reason === 'file-too-large') throw codedError(`${label} exceeds size limit (${r.size} > ${maxBytes} bytes)`, 'EFBIG');
  if (r.reason === 'path-escape-refused') throw codedError(`${label} escapes root directory: ${resolved}`, 'EACCES');
  throw codedError(`Failed to read ${label} (${r.code || 'EIO'}): ${resolved}`, r.code || 'EIO');
};

const writeFileAtomicNoFollow = (destPath, content, labelOrOpts = 'output') => {
  const o = labelOrOpts && typeof labelOrOpts === 'object' ? labelOrOpts : { label: typeof labelOrOpts === 'string' && labelOrOpts.trim() ? labelOrOpts : 'output' };
  const rootOpt = {};
  for (const k of ['realRoot', 'rootReal', 'rootDir']) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) { rootOpt.realRoot = o[k]; break; }
  return writeFileAtomic(destPath, content, {
    mode: o.mode !== undefined ? o.mode : 0o644, dirMode: o.dirMode !== undefined ? o.dirMode : 0o755,
    ensureDir: o.ensureDir !== undefined ? o.ensureDir : true, label: o.label || 'output', ...rootOpt,
  });
};

function classifyVpnConfig(baseName, content) {
  if (/^wg[^/]*\.conf$/i.test(baseName)) return /^\s*\[(?:Interface|Peer)\]\s*$/im.test(content) ? 'wireguard' : null;
  if (/\.ovpn$/i.test(baseName) || /^openvpn[^/]*\.conf$/i.test(baseName)) return 'openvpn';
  if (/^(?:ipsec|swanctl)\.conf$/i.test(baseName)) return 'ipsec';
  return null;
}

function collectVpnConfigs(targetPath) {
  const resolved = path.resolve(String(targetPath));
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) throw codedError(`Symlink target refused: ${resolved}`, 'ELOOP');
  const results = [];
  if (stat.isFile()) {
    const base = path.basename(resolved);
    if (!CANDIDATE_FILE_RE.test(base)) return results;
    const { content } = readFileNoFollow(resolved, 'VPN config');
    const kind = classifyVpnConfig(base, content);
    if (kind) results.push({ relPath: base, kind, content });
    return results;
  }
  if (!stat.isDirectory()) throw codedError(`Target must be a file or directory: ${resolved}`, 'EINVAL');
  const walk = (dir, ancestors) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); continue; }
      if (!entry.isFile() || !CANDIDATE_FILE_RE.test(entry.name)) continue;
      const { content } = readFileNoFollow(full, 'VPN config', MAX_CONFIG_BYTES, resolved);
      const kind = classifyVpnConfig(entry.name, content);
      if (kind) results.push({ relPath: [...ancestors, entry.name].join('/'), kind, content });
    }
  };
  walk(resolved, []);
  return results;
}

function auditWireGuard(relPath, content, emit) {
  let section = null;
  let peerStartLine = 0;
  let peerHasPsk = false;
  const flushPeer = () => {
    if (section === 'peer' && !peerHasPsk) emit('security:vpn-missing-preshared-or-mfa', relPath, peerStartLine, 'WireGuard [Peer] is missing PresharedKey for post-quantum symmetric defense-in-depth.', '[Peer] (missing PresharedKey)');
  };
  content.split(/\r?\n/).forEach((raw, idx) => {
    const lineNum = idx + 1;
    const clean = raw.replace(/#.*$/, '').trim();
    if (!clean) return;
    const secMatch = /^\[([A-Za-z]+)\]$/.exec(clean);
    if (secMatch) {
      flushPeer();
      section = secMatch[1].toLowerCase();
      if (section === 'peer') { peerStartLine = lineNum; peerHasPsk = false; }
      return;
    }
    const kv = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.+)$/.exec(clean);
    if (!kv) return;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    if (key === 'privatekey' && val && !PLACEHOLDER_RE.test(val)) emit('security:vpn-plaintext-private-key', relPath, lineNum, 'WireGuard PrivateKey committed in plaintext; load from a restricted key file via PostUp.', 'PrivateKey = <redacted>');
    else if (key === 'allowedips') {
      const overbroad = val.split(',').map((s) => s.trim()).filter((c) => c === '0.0.0.0/0' || c === '::/0');
      if (overbroad.length > 0) emit('security:vpn-overbroad-allowed-ips', relPath, lineNum, `WireGuard peer AllowedIPs grants unrestricted full-tunnel route (${overbroad.join(', ')}).`, `AllowedIPs = ${overbroad.join(', ')}`);
    } else if (key === 'presharedkey' && section === 'peer' && val) peerHasPsk = true;
  });
  flushPeer();
}

function auditOpenVpn(relPath, content, emit) {
  let hasTlsAuth = false;
  let inlineTag = null;
  let inlineStartLine = 0;
  let inlineHasBody = false;
  const flushInline = () => {
    if (inlineTag && inlineHasBody) emit('security:vpn-plaintext-private-key', relPath, inlineStartLine, `OpenVPN inline <${inlineTag}> key material committed in configuration; reference an external restricted key file.`, `<${inlineTag}><redacted></${inlineTag}>`);
    inlineTag = null;
    inlineHasBody = false;
  };
  content.split(/\r?\n/).forEach((raw, idx) => {
    const lineNum = idx + 1;
    const trimmed = raw.trim();
    if (inlineTag) {
      if (trimmed.toLowerCase() === `</${inlineTag}>`) { flushInline(); return; }
      if (trimmed && !trimmed.startsWith('#') && !trimmed.startsWith(';') && !PLACEHOLDER_RE.test(trimmed)) inlineHasBody = true;
      return;
    }
    const openTag = /^<(key|secret|tls-crypt|tls-crypt-v2|tls-auth)>$/i.exec(trimmed);
    if (openTag) {
      const tag = openTag[1].toLowerCase();
      if (tag.startsWith('tls-')) hasTlsAuth = true;
      else { inlineTag = tag; inlineStartLine = lineNum; inlineHasBody = false; }
      return;
    }
    const clean = trimmed.replace(/[#;].*$/, '').trim();
    if (!clean) return;
    const [dirRaw, ...args] = clean.split(/\s+/);
    const dir = dirRaw.toLowerCase();
    if (dir === 'secret' && args.length > 0 && !/^(?:<[^>]+>|\$\{?[\w.-]+\}?)$/i.test(args[0])) emit('security:vpn-plaintext-private-key', relPath, lineNum, 'OpenVPN static secret key directive committed in configuration; use TLS with external key files.', 'secret <redacted>');
    else if (dir === 'client-to-client') emit('security:vpn-overbroad-allowed-ips', relPath, lineNum, 'OpenVPN client-to-client allows lateral movement between clients on a segmented bastion.', 'client-to-client');
    else if (dir === 'cipher' || dir === 'data-ciphers' || dir === 'data-ciphers-fallback') {
      const weak = args.join(':').split(':').map((t) => t.trim().toUpperCase()).filter((t) => OVPN_WEAK_CIPHERS.has(t));
      if (weak.length > 0) emit('tls-security:vpn-weak-cipher-or-auth', relPath, lineNum, `OpenVPN weak cipher configured (${weak.join(', ')}); enforce AES-256-GCM or CHACHA20-POLY1305.`, `${dir} ${weak.join(':')}`);
    } else if (dir === 'auth' && args[0] && OVPN_WEAK_AUTH.has(args[0].toUpperCase())) emit('tls-security:vpn-weak-cipher-or-auth', relPath, lineNum, `OpenVPN weak HMAC digest "${args[0]}"; enforce SHA256 or SHA384.`, `auth ${args[0]}`);
    else if (dir === 'tls-version-min' && args[0] && /^(?:1\.0|1\.1)$/.test(args[0])) emit('tls-security:vpn-weak-cipher-or-auth', relPath, lineNum, `OpenVPN legacy tls-version-min ${args[0]}; require TLS 1.2 or 1.3.`, `tls-version-min ${args[0]}`);
    else if (dir === 'tls-crypt' || dir === 'tls-crypt-v2' || dir === 'tls-auth') hasTlsAuth = true;
  });
  flushInline();
  if (!hasTlsAuth) emit('security:vpn-missing-preshared-or-mfa', relPath, 1, 'OpenVPN configuration lacks tls-crypt or tls-auth control-channel authentication.', 'missing tls-crypt / tls-auth');
}

function auditIpsec(relPath, content, emit) {
  content.split(/\r?\n/).forEach((raw, idx) => {
    const clean = raw.replace(/#.*$/, '').trim();
    const kv = /^([a-z_][a-z0-9_]*)\s*=\s*(.+)$/i.exec(clean);
    if (!kv) return;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim().replace(/[;,\s]+$/, '');
    if ((key === 'keyexchange' && /^ikev1$/i.test(val)) || (key === 'version' && val === '1')) {
      emit('tls-security:vpn-weak-cipher-or-auth', relPath, idx + 1, 'Legacy IKEv1 protocol enabled; enforce IKEv2.', `${key}=${val}`);
    } else if (key === 'ike' || key === 'esp' || key === 'proposals' || key === 'esp_proposals') {
      const weak = [...new Set(val.toLowerCase().split(/[-,\s!]+/).filter((t) => IPSEC_WEAK_TOKENS.has(t)))];
      if (weak.length > 0) emit('tls-security:vpn-weak-cipher-or-auth', relPath, idx + 1, `IPsec ${key} proposal includes weak cryptography (${weak.join(', ')}); use AEAD with ECP384/MODP3072+.`, `${key}=${weak.join(',')}`);
    }
  });
}

function formatMarkdown(report) {
  const s = report.summary || { filesAudited: 0, wireguardConfigs: 0, openvpnConfigs: 0, ipsecConfigs: 0, blocking: 0, advisory: 0 };
  const lines = [
    '# GateTest Sovereign VPN & Bastion Posture Report', '',
    `- **Status:** ${report.status} | **Files Audited:** ${s.filesAudited} (WireGuard: ${s.wireguardConfigs}, OpenVPN: ${s.openvpnConfigs}, IPsec: ${s.ipsecConfigs})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory${report.targetDigestSha256 ? ` | **Digest:** \`${report.targetDigestSha256}\`` : ''}`,
  ];
  if (report.error) lines.push(`- **Reason:** ${report.error}`);
  lines.push('');
  if (!report.findings || report.findings.length === 0) lines.push(report.status === 'PASSED' ? 'All offline VPN & zero-trust bastion posture checks passed.' : 'No VPN posture findings recorded.');
  else {
    lines.push('| Severity | Rule | CWE | Location | Evidence | Details |', '|---|---|---|---|---|---|');
    for (const f of report.findings) lines.push(`| ${f.severity} | \`${f.rule}\` | ${f.cwe} | \`${f.file}:${f.line}\` | \`${f.evidence}\` | ${f.message} |`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const usedRules = [...new Set((report.findings || []).map((f) => f.rule))];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest VPN Bastion Auditor', informationUri: 'https://gatetest.io', rules: usedRules.map((rule) => ({ id: rule, shortDescription: { text: (RULE_META[rule] && RULE_META[rule].title) || rule }, properties: { cwe: RULE_META[rule] ? RULE_META[rule].cwe : null } })) } },
      results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: `${f.message} [${f.evidence}]` }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
    }],
  };
}

const signDsse = (report, privateKeyPem, opts = {}) => {
  const digest = report && typeof report === 'object'
    ? (report.targetDigestSha256 || sha256Hex(canonicalJson({ status: report.status, summary: report.summary, findings: report.findings })))
    : '';
  return signDsseStatement(report, privateKeyPem, {
    predicateType: VPN_AUDIT_PREDICATE_TYPE,
    buildSubjects: (r) => [{ name: String(opts.subjectName || path.basename(r.target || 'vpn-posture')), digest: { sha256: digest } }],
    buildPredicate: (r) => ({ timestamp: opts.issuedAt || new Date().toISOString(), status: r.status, targetDigestSha256: digest, summary: r.summary, findings: r.findings }),
  });
};

const verifyDsse = (dsseEnvelope, publicKeyPem) => {
  const res = verifyDsseStatement(dsseEnvelope, publicKeyPem, { predicateType: VPN_AUDIT_PREDICATE_TYPE });
  if (!res.ok) return { ...res, keyId: null, targetDigestSha256: null, statement: null };
  if (!VALID_STATUSES.has(res.predicate.status)) {
    return { verified: false, ok: false, valid: false, status: 'tampered', keyId: null, targetDigestSha256: null, statement: null, reason: 'Invalid audit predicate or status' };
  }
  return { ...res, status: res.predicate.status, targetDigestSha256: res.predicate.targetDigestSha256 || null, reason: `Verified Ed25519 DSSE VPN bastion audit (${res.predicate.status})` };
};

function auditVpnPosture(targetPath, opts = {}) {
  const resolved = path.resolve(String(targetPath || '.'));
  const emptySummary = { filesAudited: 0, wireguardConfigs: 0, openvpnConfigs: 0, ipsecConfigs: 0, blocking: 0, advisory: 0 };
  let configs;
  try { configs = collectVpnConfigs(resolved); } catch (err) {
    return { status: 'NOT CHECKED', target: resolved, targetDigestSha256: null, error: err.message || String(err), errorCode: err.code || 'ERR_READ_TARGET', summary: emptySummary, findings: [], dsse: null };
  }
  if (configs.length === 0) return { status: 'NOT CHECKED', target: resolved, targetDigestSha256: null, error: 'No WireGuard, OpenVPN, or IPsec/StrongSwan configuration files found.', errorCode: 'ERR_NO_VPN_CONFIGS', summary: emptySummary, findings: [], dsse: null };
  const findings = [];
  const emit = (rule, file, line, message, evidence) => { const m = RULE_META[rule]; findings.push({ rule, severity: m.severity, cwe: m.cwe, file, line, message, evidence }); };
  let wireguardConfigs = 0;
  let openvpnConfigs = 0;
  let ipsecConfigs = 0;
  const digests = [];
  for (const cfg of configs) {
    digests.push({ file: cfg.relPath, kind: cfg.kind, sha256: sha256Hex(cfg.content) });
    if (cfg.kind === 'wireguard') { wireguardConfigs += 1; auditWireGuard(cfg.relPath, cfg.content, emit); }
    else if (cfg.kind === 'openvpn') { openvpnConfigs += 1; auditOpenVpn(cfg.relPath, cfg.content, emit); }
    else if (cfg.kind === 'ipsec') { ipsecConfigs += 1; auditIpsec(cfg.relPath, cfg.content, emit); }
  }
  const blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED');
  const report = { status, target: resolved, targetDigestSha256: sha256Hex(canonicalJson(digests)), error: null, errorCode: null, summary: { filesAudited: configs.length, wireguardConfigs, openvpnConfigs, ipsecConfigs, blocking, advisory }, findings, dsse: null };
  const signKeyPem = opts.signKeyPem || opts.privateKeyPem || null;
  if (signKeyPem) report.dsse = signDsse(report, signKeyPem, opts);
  return report;
}

module.exports = { VPN_AUDIT_PREDICATE_TYPE, MAX_KEY_BYTES, auditVpnPosture, formatMarkdown, formatSarif, signDsse, verifyDsse, readFileNoFollow, writeFileAtomicNoFollow };
