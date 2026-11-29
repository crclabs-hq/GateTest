'use strict';
/**
 * Sovereign Offline SAML 2.0 XML Metadata & SCIM Provisioning Security Auditor.
 * Zero-egress, O_NOFOLLOW bounded reads, four-state honesty, SARIF 2.1.0,
 * Markdown reporting, and Ed25519 DSSE v1 + in-toto Statement v1 attestations.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { standingFor } = require('./rule-standing');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const SSO_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/attestation/saml-scim-sso-audit/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SAML_XML_NAME_RE = /(?:saml|idp|sp|metadata).*\.xml$/i;
const SSO_JSON_NAME_RE = /(?:saml|scim|sso).*\.json$/i;
const DTD_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
const ENTITY_DESC_RE = /<\s*(?:[A-Za-z_][\w.-]*:)?EntityDescriptor\b/i;
const SHA1_XMLDSIG_RE = /xmldsig#(?:rsa-sha1|dsa-sha1|ecdsa-sha1|sha1)\b/i;
const SHA1_ALG_RE = /(?:^|#|[-_])sha-?1\b/i;
const ENV_REF_RE = /^(?:\$\{[A-Z0-9_]+\}|env:[A-Z0-9_]+)$/i;
const WEAK_TOKEN_RE = /(?:changeme|change_me|replace_me|replace|example|dummy|default|your[_-]?token|secret|password|12345|test[_-]?token|sample)/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const safeStrEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64.length > 0 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);

function openNoFollow(targetPath, isDir, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try { fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW | (isDir ? O_DIRECTORY : 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'ELOOP', reason: `${isDir ? 'symlinked directory' : 'symlink'} refused by O_NOFOLLOW` };
    return { ok: false, code: (err && err.code) || 'ERR_OPEN', reason: `open failed: ${(err && (err.code || err.message)) || 'unknown'}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (isDir) return st.isDirectory() ? { ok: true, realPath: fs.realpathSync(targetPath) } : { ok: false, code: 'ENOTDIR', reason: 'target is not a directory' };
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `file exceeds size ceiling (${st.size} > ${maxBytes} bytes)` };
    return { ok: true, buf: fs.readFileSync(fd), size: st.size };
  } finally { fs.closeSync(fd); }
}
const readRegularFileNoFollow = (filePath, maxBytes = MAX_FILE_BYTES) => openNoFollow(filePath, false, maxBytes);

function writeTextAtomicNoFollow(destPath, text) {
  const resolved = path.resolve(String(destPath));
  let checkFd;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) { const e = new Error(`Refusing non-regular output path: ${resolved}`); e.code = 'EINVAL'; throw e; }
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink refused by O_NOFOLLOW: ${resolved}`); e.code = 'ELOOP'; throw e; }
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) fs.closeSync(checkFd); }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(parent), `.gt-sso-audit-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(text, 'utf8')); fs.fsyncSync(fd); } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (uErr) { throw new Error(`Write failed (${err.message}); cleanup failed (${uErr.message})`); }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function isCleartextNonLocalHttp(rawUrl) {
  if (typeof rawUrl !== 'string' || !/^http:\/\//i.test(rawUrl.trim())) return false;
  try { return !LOCAL_HOSTS.has(new URL(rawUrl.trim()).hostname.toLowerCase()); } catch { return true; }
}
const XML_NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXmlEntities(value) {
  return String(value).replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g, (all, hex, dec, name) => {
    if (name) return XML_NAMED_ENTITIES[name];
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
  });
}
function xmlAttr(tagAttrs, attrName) {
  const target = attrName.toLowerCase();
  for (const m of String(tagAttrs || '').matchAll(/\b([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (m[1].toLowerCase() === target) return decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
  }
  return null;
}
function lineAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}
// A finding blocks only when its rule has proven standing in the ledger
// (website/app/data/rule-standing.json via rule-standing.js); otherwise advisory.
const ruleBlocks = (rule) => { const st = standingFor(rule, null); return Boolean(st && st.state === 'proven'); };
const pushFinding = (findings, rule, wantsBlock, file, line, message, remediation) => {
  const blocking = Boolean(wantsBlock) && ruleBlocks(rule);
  findings.push({ rule, severity: blocking ? 'error' : 'warning', level: blocking ? 'BLOCKING' : 'ADVISORY', file, line: line || 1, message, remediation });
};

function auditX509Material(rawCert, file, line, nowMs, findings) {
  const trimmed = typeof rawCert === 'string' ? rawCert.trim() : '';
  if (!trimmed) { pushFinding(findings, 'security:saml-cert-expired-or-missing', true, file, line, 'SAML signing certificate is empty or missing.', 'Provide a valid non-expired X.509 signing certificate (RSA >= 2048-bit, ECDSA, or Ed25519).'); return; }
  const pem = trimmed.includes('BEGIN CERTIFICATE') ? trimmed : `-----BEGIN CERTIFICATE-----\n${(trimmed.replace(/\s+/g, '').match(/.{1,64}/g) || []).join('\n')}\n-----END CERTIFICATE-----\n`;
  let cert;
  try { cert = new crypto.X509Certificate(pem); } catch (err) { pushFinding(findings, 'security:saml-cert-expired-or-missing', true, file, line, `Invalid X.509 signing certificate: ${err.message}`, 'Replace with a valid DER/PEM X.509 certificate.'); return; }
  const validToMs = Date.parse(cert.validTo);
  if (!Number.isFinite(validToMs) || validToMs <= nowMs) pushFinding(findings, 'security:saml-cert-expired-or-missing', true, file, line, `SAML X.509 signing certificate is expired (validTo: ${cert.validTo}).`, 'Rotate the SAML signing certificate and publish updated metadata.');
  const pub = cert.publicKey;
  if (pub && pub.asymmetricKeyType === 'rsa' && pub.asymmetricKeyDetails && pub.asymmetricKeyDetails.modulusLength < 2048) {
    pushFinding(findings, 'security:saml-cert-expired-or-missing', true, file, line, `SAML X.509 signing certificate uses weak RSA key size (${pub.asymmetricKeyDetails.modulusLength} bits < 2048).`, 'Re-issue the SAML signing certificate with RSA >= 2048 bits or ECDSA P-256.');
  }
}

function auditSamlXml(rel, rawText, nowMs, findings) {
  const stripped = rawText.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  const spRe = /<\s*(?:[A-Za-z_][\w.-]*:)?SPSSODescriptor\b([^>]*)>/gi;
  let m;
  while ((m = spRe.exec(stripped)) !== null) {
    const ln = lineAt(stripped, m.index);
    const wantSigned = xmlAttr(m[1], 'WantAssertionsSigned');
    const authnSigned = xmlAttr(m[1], 'AuthnRequestsSigned');
    if (!wantSigned || wantSigned.toLowerCase() !== 'true') pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', false, rel, ln, `SPSSODescriptor has WantAssertionsSigned="${wantSigned === null ? 'omitted' : wantSigned}" (must be "true").`, 'Set WantAssertionsSigned="true" on SPSSODescriptor.');
    if (!authnSigned || authnSigned.toLowerCase() !== 'true') pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', false, rel, ln, `SPSSODescriptor has AuthnRequestsSigned="${authnSigned === null ? 'omitted' : authnSigned}" (must be "true").`, 'Set AuthnRequestsSigned="true" on SPSSODescriptor.');
  }
  const epRe = /<\s*(?:[A-Za-z_][\w.-]*:)?(AssertionConsumerService|SingleSignOnService|SingleLogoutService)\b([^>]*)>/gi;
  while ((m = epRe.exec(stripped)) !== null) {
    const loc = xmlAttr(m[2], 'Location');
    if (loc && isCleartextNonLocalHttp(loc)) pushFinding(findings, 'tls-security:saml-weak-signature-or-http-acs', true, rel, lineAt(stripped, m.index), `${m[1]} uses cleartext HTTP Location "${loc}".`, 'Switch all non-localhost SAML endpoint Locations to HTTPS.');
  }
  const sha1Match = SHA1_XMLDSIG_RE.exec(stripped);
  if (sha1Match) pushFinding(findings, 'tls-security:saml-weak-signature-or-http-acs', true, rel, lineAt(stripped, sha1Match.index), `SAML metadata references deprecated SHA-1 XMLDSig algorithm (${sha1Match[0]}).`, 'Upgrade XMLDSig signing and digest algorithms to SHA-256 or stronger.');
  const kdRe = /<\s*(?:[A-Za-z_][\w.-]*:)?KeyDescriptor\b([^>]*)(?:\/>|>([\s\S]*?)<\/\s*(?:[A-Za-z_][\w.-]*:)?KeyDescriptor>)/gi;
  let signingDescriptors = 0;
  while ((m = kdRe.exec(stripped)) !== null) {
    const use = xmlAttr(m[1], 'use');
    if (use && use.toLowerCase() !== 'signing') continue;
    signingDescriptors += 1;
    const ln = lineAt(stripped, m.index);
    const certs = [...(m[2] || '').matchAll(/<\s*(?:[A-Za-z_][\w.-]*:)?X509Certificate\b[^>]*>([\s\S]*?)<\/\s*(?:[A-Za-z_][\w.-]*:)?X509Certificate>/gi)];
    if (!certs.length) pushFinding(findings, 'security:saml-signing-key-missing', true, rel, ln, 'KeyDescriptor use="signing" is missing an embedded <X509Certificate>.', 'Embed a valid non-expired <X509Certificate> inside KeyDescriptor use="signing".');
    else for (const c of certs) auditX509Material(c[1], rel, ln, nowMs, findings);
  }
  if (signingDescriptors === 0 && /<\s*(?:[A-Za-z_][\w.-]*:)?(?:IDPSSODescriptor|SPSSODescriptor)\b/i.test(stripped)) {
    pushFinding(findings, 'security:saml-signing-key-missing', true, rel, 1, 'SAML metadata descriptor has no KeyDescriptor use="signing" with an X.509 certificate.', 'Add a KeyDescriptor use="signing" containing a valid X.509 certificate.');
  }
}

function auditSamlConfig(rel, cfg, nowMs, findings) {
  if (!cfg || typeof cfg !== 'object') return;
  if (cfg.wantAssertionsSigned === false) pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', true, rel, 1, 'SAML configuration sets wantAssertionsSigned: false.', 'Set wantAssertionsSigned: true to reject unsigned SAML assertions.');
  if (cfg.authnRequestsSigned === false) pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', true, rel, 1, 'SAML configuration sets authnRequestsSigned: false.', 'Set authnRequestsSigned: true to sign outbound AuthnRequests.');
  if (cfg.validateInResponseTo === false) pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', true, rel, 1, 'SAML configuration sets validateInResponseTo: false (replay protection disabled).', 'Enable validateInResponseTo: true to defend against SAML assertion replay.');
  if (cfg.allowCreate === true && (cfg.wantAssertionsSigned !== true || cfg.authnRequestsSigned !== true)) pushFinding(findings, 'auth-bypass:saml-unsigned-assertions', true, rel, 1, 'SAML configuration enables allowCreate: true without full signature enforcement.', 'Require wantAssertionsSigned: true and authnRequestsSigned: true before allowing allowCreate.');
  for (const key of ['acsUrl', 'assertionConsumerServiceUrl', 'callbackUrl', 'ssoUrl', 'entryPoint', 'singleSignOnServiceUrl', 'sloUrl']) if (isCleartextNonLocalHttp(cfg[key])) pushFinding(findings, 'tls-security:saml-weak-signature-or-http-acs', true, rel, 1, `SAML config field "${key}" uses cleartext HTTP URL "${cfg[key]}".`, 'Use HTTPS for all non-localhost SAML endpoints.');
  for (const key of ['signatureAlgorithm', 'digestAlgorithm', 'signingAlgorithm']) if (typeof cfg[key] === 'string' && SHA1_ALG_RE.test(cfg[key])) pushFinding(findings, 'tls-security:saml-weak-signature-or-http-acs', true, rel, 1, `SAML config field "${key}" specifies weak SHA-1 algorithm "${cfg[key]}".`, 'Configure SHA-256 (rsa-sha256 / sha256) or stronger.');
  for (const key of ['cert', 'certificate', 'idpCert', 'x509Certificate']) if (Object.prototype.hasOwnProperty.call(cfg, key)) auditX509Material(cfg[key], rel, 1, nowMs, findings);
}
function auditScimConfig(rel, cfg, findings) {
  if (!cfg || typeof cfg !== 'object') return;
  for (const key of ['endpoint', 'baseUrl', 'scimUrl', 'scimEndpoint', 'url']) if (isCleartextNonLocalHttp(cfg[key])) pushFinding(findings, 'auth-bypass:scim-weak-bearer-or-unrestricted', true, rel, 1, `SCIM endpoint "${key}" uses cleartext HTTP ("${cfg[key]}").`, 'Enforce HTTPS (TLS 1.2+) for all SCIM provisioning endpoints.');
  for (const key of ['bearerToken', 'token', 'authToken', 'scimToken', 'apiToken']) {
    const val = typeof cfg[key] === 'string' ? cfg[key].trim() : '';
    if (val && !ENV_REF_RE.test(val) && (val.length < 24 || WEAK_TOKEN_RE.test(val))) pushFinding(findings, 'auth-bypass:scim-weak-bearer-or-unrestricted', true, rel, 1, `SCIM field "${key}" contains a hardcoded weak or placeholder bearer token (value redacted).`, 'Inject a high-entropy (>= 24 char) bearer token via secret manager or environment variable.');
  }
  if (cfg.allowAdminRoleProvisioning === true) pushFinding(findings, 'auth-bypass:scim-weak-bearer-or-unrestricted', true, rel, 1, 'SCIM configuration permits allowAdminRoleProvisioning: true.', 'Disable automatic admin role provisioning via SCIM.');
  if (!Array.isArray(cfg.allowedIpCidrs) || cfg.allowedIpCidrs.length === 0) pushFinding(findings, 'auth-bypass:scim-weak-bearer-or-unrestricted', false, rel, 1, 'SCIM configuration is missing non-empty allowedIpCidrs IP allowlist.', 'Restrict SCIM provisioning ingress to IdP egress CIDRs.');
  if (typeof cfg.tokenRotationDays === 'number' && cfg.tokenRotationDays > 90) pushFinding(findings, 'auth-bypass:scim-weak-bearer-or-unrestricted', false, rel, 1, `SCIM tokenRotationDays (${cfg.tokenRotationDays}) exceeds 90-day rotation ceiling.`, 'Set tokenRotationDays <= 90 and enforce automated SCIM credential rotation.');
}

function processFile(abs, rel, nowMs, state) {
  const base = path.basename(abs);
  const isXml = SAML_XML_NAME_RE.test(base);
  const isJson = SSO_JSON_NAME_RE.test(base);
  if (!isXml && !isJson) return;
  const readRes = readRegularFileNoFollow(abs, MAX_FILE_BYTES);
  if (!readRes.ok) { state.notChecked.push({ file: rel, reason: readRes.reason }); return; }
  if (readRes.buf.subarray(0, 512).includes(0)) return;
  const text = readRes.buf.toString('utf8');
  if (isXml) {
    if (DTD_RE.test(text)) { state.notChecked.push({ file: rel, reason: 'XML contains a DOCTYPE/ENTITY declaration; entity expansion is not performed and the file is not audited as text (no XML parser dependency)' }); return; }
    if (!ENTITY_DESC_RE.test(text)) return;
    state.filesAudited += 1; state.samlMetadataFiles += 1;
    auditSamlXml(rel, text, nowMs, state.findings);
    return;
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch (err) { state.notChecked.push({ file: rel, reason: `invalid JSON: ${err.message}` }); return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { state.notChecked.push({ file: rel, reason: 'expected JSON object' }); return; }
  const lower = base.toLowerCase();
  const hasScim = ['scim', 'scimUrl', 'scimEndpoint', 'bearerToken', 'scimToken', 'allowAdminRoleProvisioning', 'allowedIpCidrs', 'tokenRotationDays'].some((k) => k in parsed);
  const hasSaml = ['saml', 'wantAssertionsSigned', 'authnRequestsSigned', 'validateInResponseTo', 'allowCreate', 'acsUrl', 'callbackUrl', 'entryPoint', 'signatureAlgorithm', 'digestAlgorithm', 'idpCert', 'x509Certificate'].some((k) => k in parsed);
  if (lower.includes('scim') || hasScim) { state.scimConfigs += 1; auditScimConfig(rel, parsed.scim && typeof parsed.scim === 'object' ? parsed.scim : parsed, state.findings); }
  if (lower.includes('saml') || hasSaml || (lower.includes('sso') && !lower.includes('scim') && !hasScim)) { state.ssoConfigs += 1; auditSamlConfig(rel, parsed.saml && typeof parsed.saml === 'object' ? parsed.saml : parsed, nowMs, state.findings); }
  state.filesAudited += 1;
}

const computeDigest = (r) => sha256(canonicalJson({ status: r.status, summary: r.summary, findings: r.findings, notChecked: r.notChecked }));

function signDsse(report, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: path.basename(report.target || 'workspace') || 'workspace', digest: { sha256: report.digestSha256 } }],
    predicateType: SSO_AUDIT_PREDICATE_TYPE,
    predicate: { schemaVersion: report.schemaVersion, status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked, digestSha256: report.digestSha256 },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !publicKeyPem) return fail('Invalid DSSE envelope or missing public key');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Invalid DSSE payload or missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const sigOk = envelope.signatures.some((s) => s && typeof s === 'object' && safeStrEqual(s.keyid, expectedKeyId) && (() => { const sb = decodeStrictBase64(s.sig); return Boolean(sb && sb.length === 64 && crypto.verify(null, pae, pubKey, sb)); })());
  if (!sigOk) return fail('Ed25519 DSSE signature verification failed');
  let st;
  try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const p = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== SSO_AUDIT_PREDICATE_TYPE || !p || !VALID_STATUSES.has(p.status) || !Array.isArray(p.findings) || !Array.isArray(p.notChecked)) return fail('Invalid in-toto statement or predicate structure');
  const recomputed = computeDigest(p);
  const subjDigest = Array.isArray(st.subject) && st.subject[0] && st.subject[0].digest && st.subject[0].digest.sha256;
  if (!safeStrEqual(recomputed, p.digestSha256) || !safeStrEqual(recomputed, subjDigest)) return fail('Audit digest mismatch');
  return { ok: true, verified: true, keyId: expectedKeyId, status: p.status, digestSha256: recomputed, statement: st, reason: `Verified Ed25519 DSSE SAML/SCIM SSO audit attestation (${p.status})` };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest SAML 2.0 & SCIM Enterprise SSO Security Audit',
    `- **Status:** \`${report.status}\` | **Files Audited:** ${s.filesAudited} (SAML XML: ${s.samlMetadataFiles}, SSO JSON: ${s.ssoConfigs}, SCIM JSON: ${s.scimConfigs})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory | **Digest (SHA-256):** \`${report.digestSha256}\``,
  ];
  if (report.findings.length) lines.push('', '## Findings', ...report.findings.map((f) => `- **[${f.level}]** \`${f.rule}\` (${f.file}:${f.line}) — ${f.message}`));
  if (report.notChecked.length) lines.push('', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`));
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const seen = new Set();
  const rules = report.findings.filter((f) => !seen.has(f.rule) && seen.add(f.rule)).map((f) => ({ id: f.rule, shortDescription: { text: f.rule }, defaultConfiguration: { level: f.severity === 'error' ? 'error' : 'warning' } }));
  const results = report.findings.map((f) => ({ ruleId: f.rule, level: f.severity === 'error' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] }));
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'gatetest-sso-audit', informationUri: 'https://gatetest.io', rules } }, results }] };
}

function auditSamlScimSso(targetPath, opts = {}) {
  const nowMs = opts.nowIso ? Date.parse(String(opts.nowIso)) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid nowIso timestamp: ${opts.nowIso}`);
  const resolved = path.resolve(String(targetPath || '.'));
  const state = { filesAudited: 0, samlMetadataFiles: 0, ssoConfigs: 0, scimConfigs: 0, findings: [], notChecked: [] };
  let st = null;
  try { st = fs.lstatSync(resolved); } catch (err) { state.notChecked.push({ file: '.', reason: `target inaccessible: ${err.code || err.message}` }); }
  if (st && st.isSymbolicLink()) state.notChecked.push({ file: path.basename(resolved), reason: 'symlink refused by O_NOFOLLOW' });
  else if (st && st.isFile()) processFile(resolved, path.basename(resolved), nowMs, state);
  else if (st && st.isDirectory()) {
    const rootOpen = openNoFollow(resolved, true);
    if (!rootOpen.ok) state.notChecked.push({ file: '.', reason: rootOpen.reason });
    else {
      const visit = (absDir, ancestors) => {
        for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))) {
          const rel = [...ancestors, entry.name].join('/');
          const abs = path.join(absDir, entry.name);
          if (entry.isSymbolicLink()) { state.notChecked.push({ file: rel, reason: 'symlink refused by O_NOFOLLOW' }); continue; }
          if (entry.isDirectory()) {
            if (isExcludedDirAt(ancestors, entry.name)) continue;
            const sub = openNoFollow(abs, true);
            if (!sub.ok || !isContained(rootOpen.realPath, sub.realPath)) { state.notChecked.push({ file: rel, reason: sub.ok ? 'directory escapes root containment' : sub.reason }); continue; }
            visit(sub.realPath, [...ancestors, entry.name]);
          } else if (entry.isFile()) processFile(abs, rel, nowMs, state);
        }
      };
      visit(rootOpen.realPath, []);
    }
  }
  state.findings.sort((a, b) => `${a.file}|${a.line}|${a.rule}|${a.message}`.localeCompare(`${b.file}|${b.line}|${b.rule}|${b.message}`));
  state.notChecked.sort((a, b) => `${a.file}|${a.reason}`.localeCompare(`${b.file}|${b.reason}`));
  const blocking = state.findings.filter((f) => f.level === 'BLOCKING').length;
  const advisory = state.findings.filter((f) => f.level === 'ADVISORY').length;
  const status = state.filesAudited === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const summary = { filesAudited: state.filesAudited, samlMetadataFiles: state.samlMetadataFiles, ssoConfigs: state.ssoConfigs, scimConfigs: state.scimConfigs, blocking, advisory };
  const report = { schemaVersion: 1, predicateType: SSO_AUDIT_PREDICATE_TYPE, target: resolved, status, summary, findings: state.findings, notChecked: state.notChecked, digestSha256: '' };
  report.digestSha256 = computeDigest(report);
  let privPem = opts.privateKeyPem || null;
  if (!privPem && opts.signKeyPath) {
    const k = readRegularFileNoFollow(path.resolve(opts.signKeyPath), MAX_KEY_BYTES);
    if (!k.ok) { const e = new Error(`Signing key error: ${k.reason}`); e.code = k.code; throw e; }
    privPem = k.buf.toString('utf8');
  }
  if (privPem) report.dsse = signDsse(report, privPem);
  return report;
}

module.exports = { SSO_AUDIT_PREDICATE_TYPE, auditSamlScimSso, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow, writeTextAtomicNoFollow };
