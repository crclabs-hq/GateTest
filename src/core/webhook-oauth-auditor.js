'use strict';
/** Offline Zero-Dependency OAuth2/OIDC & Webhook Security Auditor (SHA-256, four-state, SARIF 2.1.0, Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const WEBHOOK_OAUTH_PREDICATE_TYPE = 'https://gatetest.io/schemas/webhook-oauth-audit/v1';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const OAUTH_FILE_RE = /^(?:(?:oauth|oidc)[^/]*|openid-configuration)\.json$/i;
const WEBHOOK_FILE_RE = /^webhooks?[^/]*\.json$/i;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const WEAK_HMAC_RE = /^(?:none|md5|sha-?1|hmac-?md5|hmac-?sha-?1)$/i;
const ASYM_ALG_RE = /^(?:(?:RS|PS|ES)\d+|EdDSA)$/i;
const SYM_HMAC_ALG_RE = /^HS(?:256|384|512)$/i;
const RULES = Object.freeze({
  'auth-bypass:oauth-wildcard-or-http-redirect-uri': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-601', description: 'OAuth2/OIDC redirect URI uses wildcard, javascript:/data: scheme, or cleartext non-loopback http://.' },
  'auth-bypass:oauth-implicit-or-ropc-grant': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-287', description: 'OAuth2 config enables legacy implicit/password grant or bare token response without PKCE S256.' },
  'auth-bypass:oidc-weak-signing-alg': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-327', description: 'OIDC config permits alg "none" or mixes HS256 with asymmetric/public verification flows.' },
  'webhook-payload:unsigned-or-cleartext-endpoint': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-345', description: 'Webhook endpoint uses cleartext http://, disables/omits signature verification, or uses MD5/SHA1 HMAC.' },
  'webhook-payload:missing-replay-window': { standing: 'ADVISORY', severity: 'warning', cwe: 'CWE-294', description: 'Signed webhook endpoint omits replay protection (timestampHeader / maxSkewSeconds / toleranceSeconds).' },
});

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const byAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toStrList = (v) => (Array.isArray(v) ? v : (typeof v === 'string' ? [v] : [])).filter((x) => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* error-ok: best-effort close */ void e; } } };
const isContainedInRoot = (root, target) => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
const classifyFileName = (name) => (OAUTH_FILE_RE.test(name) ? 'oauth' : (WEBHOOK_FILE_RE.test(name) ? 'webhook' : null));
const makeFinding = (ruleId, file, message) => ({ ruleId, standing: RULES[ruleId].standing, severity: RULES[ruleId].severity, cwe: RULES[ruleId].cwe, file, message });
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64'); return buf.toString('base64') === b64 ? buf : null;
};
const safeStrEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8'); const y = Buffer.from(b, 'utf8'); return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Atomically read a regular file via O_RDONLY | O_NOFOLLOW + fstatSync (zero TOCTOU). */
function readRegularFileNoFollow(filePath, maxBytes = 4 * 1024 * 1024) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) return { ok: false, reason: 'invalid-path' };
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    const buf = fs.readFileSync(fd); return { ok: true, content: buf.toString('utf8'), bytes: st.size, sha256: sha256(buf) };
  } catch (err) {
    const code = (err && err.code) || 'EIO'; return { ok: false, reason: code === 'ELOOP' ? 'symlink-rejected' : code };
  } finally { closeQuiet(fd); }
}

/** Atomically write a regular file using O_CREAT | O_EXCL | O_NOFOLLOW + rename. */
function atomicWriteNoFollow(targetPath, content) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '' || targetPath.includes('\0')) return { ok: false, reason: 'invalid-output-path' };
  let probeFd = null;
  try {
    probeFd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(probeFd).isFile()) return { ok: false, reason: `Refused non-regular output path: ${targetPath}` };
  } catch (err) {
    if (err && err.code === 'ELOOP') return { ok: false, reason: `Refused symlinked output path: ${targetPath}` };
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Cannot inspect output path (${err && err.code}): ${targetPath}` };
  } finally { closeQuiet(probeFd); }
  try { fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 }); } catch (err) { return { ok: false, reason: `Cannot create output directory: ${err.message}` }; }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o644);
    fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmpPath, targetPath); return { ok: true };
  } catch (err) {
    closeQuiet(fd); try { fs.unlinkSync(tmpPath); } catch (e) { /* error-ok: best-effort tmp unlink */ void e; }
    return { ok: false, reason: `Atomic write failed for ${targetPath}: ${err.message}` };
  }
}

function isLoopbackHttpUri(uri) {
  try { const h = new URL(uri).hostname.toLowerCase(); return h === '::1' || h === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(h); }
  catch (e) { /* error-ok: malformed URI treated as non-loopback */ void e; return false; }
}

function auditOauthUnit(obj, file, findings, ctxPrefix = '') {
  if (!isObj(obj)) return;
  const tag = ctxPrefix ? `${ctxPrefix}: ` : '';
  for (const uri of [...toStrList(obj.redirect_uris), ...toStrList(obj.redirectUris), ...toStrList(obj.redirect_uri), ...toStrList(obj.redirectUri), ...toStrList(obj.callback_urls), ...toStrList(obj.callbackUrls)]) {
    if (uri.includes('*')) findings.push(makeFinding('auth-bypass:oauth-wildcard-or-http-redirect-uri', file, `${tag}Wildcard OAuth redirect URI "${uri}" permits open redirect`));
    else if (/^(?:javascript|data):/i.test(uri)) findings.push(makeFinding('auth-bypass:oauth-wildcard-or-http-redirect-uri', file, `${tag}Unsafe scheme in OAuth redirect URI "${uri}"`));
    else if (/^http:\/\//i.test(uri) && !isLoopbackHttpUri(uri)) findings.push(makeFinding('auth-bypass:oauth-wildcard-or-http-redirect-uri', file, `${tag}Cleartext non-loopback http:// redirect URI "${uri}"`));
  }
  const legacyGrants = [...new Set([...toStrList(obj.grant_types), ...toStrList(obj.grantTypes), ...toStrList(obj.grant_types_supported)].map((g) => g.toLowerCase()).filter((g) => g === 'implicit' || g === 'password'))];
  if (legacyGrants.length > 0) findings.push(makeFinding('auth-bypass:oauth-implicit-or-ropc-grant', file, `${tag}Legacy OAuth2 grant enabled (${legacyGrants.join(', ')}); require authorization_code with PKCE S256`));
  const pkceMethods = [...toStrList(obj.code_challenge_methods_supported), ...toStrList(obj.codeChallengeMethodsSupported), ...toStrList(obj.code_challenge_method), ...toStrList(obj.codeChallengeMethod), ...toStrList(obj.pkceMethod), ...toStrList(obj.pkce)].map((m) => m.toUpperCase());
  const respTypes = [...toStrList(obj.response_types), ...toStrList(obj.responseTypes), ...toStrList(obj.response_types_supported)];
  if (respTypes.some((rt) => rt.toLowerCase().split(/\s+/).includes('token')) && !pkceMethods.includes('S256')) {
    findings.push(makeFinding('auth-bypass:oauth-implicit-or-ropc-grant', file, `${tag}OAuth2 response_types includes bare "token" without PKCE S256`));
  }
  const algs = [...toStrList(obj.id_token_signing_alg_values_supported), ...toStrList(obj.token_endpoint_auth_signing_alg_values_supported), ...toStrList(obj.id_token_signed_response_alg), ...toStrList(obj.idTokenSigningAlg), ...toStrList(obj.signing_alg), ...toStrList(obj.signingAlg)];
  if (algs.some((a) => a.toLowerCase() === 'none')) findings.push(makeFinding('auth-bypass:oidc-weak-signing-alg', file, `${tag}OIDC signing algorithm "none" disables token signature verification`));
  const symAlgs = algs.filter((a) => SYM_HMAC_ALG_RE.test(a));
  const authMethods = toStrList(obj.token_endpoint_auth_methods_supported).map((m) => m.toLowerCase());
  const isPublic = Boolean(obj.jwks_uri || obj.jwksUri || obj.public === true || obj.publicClient === true || String(obj.token_endpoint_auth_method || '').toLowerCase() === 'none' || authMethods.includes('none'));
  if (symAlgs.length > 0 && (algs.some((a) => ASYM_ALG_RE.test(a)) || isPublic)) {
    findings.push(makeFinding('auth-bypass:oidc-weak-signing-alg', file, `${tag}Symmetric signing algorithm "${symAlgs[0]}" enabled alongside asymmetric/public OIDC flow`));
  }
}

function auditWebhookEndpoint(ep, file, idx, findings) {
  if (!isObj(ep)) return;
  const label = String(ep.id || ep.name || ep.url || ep.endpoint || `endpoint[${idx}]`);
  const rawUrl = String(ep.url || ep.endpoint || ep.targetUrl || ep.target_url || '').trim();
  if (/^http:\/\//i.test(rawUrl)) findings.push(makeFinding('webhook-payload:unsigned-or-cleartext-endpoint', file, `Webhook "${label}" uses cleartext http:// URL "${rawUrl}"`));
  else if (rawUrl !== '' && !/^https:\/\//i.test(rawUrl)) findings.push(makeFinding('webhook-payload:unsigned-or-cleartext-endpoint', file, `Webhook "${label}" uses non-HTTPS URL "${rawUrl}"`));
  const verifyFlag = ep.verifySignature ?? ep.verify_signature ?? ep.requireSignature;
  const sigObj = isObj(ep.signature) ? ep.signature : {};
  const sigHeader = String(ep.signatureHeader || ep.signature_header || sigObj.header || '').trim();
  const sigAlg = String(ep.signingAlgorithm || ep.signing_algorithm || ep.hmacAlgorithm || ep.algorithm || sigObj.algorithm || '').trim();
  if (verifyFlag === false) { findings.push(makeFinding('webhook-payload:unsigned-or-cleartext-endpoint', file, `Webhook "${label}" disables signature verification`)); return; }
  if (!sigHeader || !sigAlg) { findings.push(makeFinding('webhook-payload:unsigned-or-cleartext-endpoint', file, `Webhook "${label}" omits signatureHeader or signingAlgorithm`)); return; }
  if (WEAK_HMAC_RE.test(sigAlg)) { findings.push(makeFinding('webhook-payload:unsigned-or-cleartext-endpoint', file, `Webhook "${label}" uses weak signing algorithm "${sigAlg}"`)); return; }
  const replay = isObj(ep.replayProtection) ? ep.replayProtection : {};
  const tsHeader = String(ep.timestampHeader || ep.timestamp_header || replay.timestampHeader || '').trim();
  const rawSkew = ep.maxSkewSeconds ?? ep.max_skew_seconds ?? ep.toleranceSeconds ?? ep.tolerance_seconds ?? ep.replayWindowSeconds ?? replay.maxSkewSeconds ?? replay.toleranceSeconds;
  const hasSkew = typeof rawSkew === 'number' && Number.isFinite(rawSkew) && rawSkew > 0;
  if ((!tsHeader && !hasSkew) || (rawSkew !== undefined && !hasSkew)) {
    findings.push(makeFinding('webhook-payload:missing-replay-window', file, `Webhook "${label}" verifies signatures (${sigAlg}) but omits replay protection (timestampHeader / toleranceSeconds)`));
  }
}

function auditConfigObject(doc, fileLabel) {
  const findings = [];
  if (Array.isArray(doc)) { doc.forEach((ep, i) => auditWebhookEndpoint(ep, fileLabel, i, findings)); return findings; }
  if (!isObj(doc)) return findings;
  auditOauthUnit(doc, fileLabel, findings);
  if (isObj(doc.oauth)) auditOauthUnit(doc.oauth, fileLabel, findings, 'oauth');
  if (isObj(doc.oidc)) auditOauthUnit(doc.oidc, fileLabel, findings, 'oidc');
  if (Array.isArray(doc.clients)) doc.clients.forEach((c, i) => auditOauthUnit(c, fileLabel, findings, String((c && (c.client_id || c.clientId || c.name)) || `client[${i}]`)));
  const hooks = Array.isArray(doc.webhooks) ? doc.webhooks : (Array.isArray(doc.endpoints) ? doc.endpoints : null);
  if (hooks) hooks.forEach((ep, i) => auditWebhookEndpoint(ep, fileLabel, i, findings));
  else if (doc.url || doc.endpoint || doc.targetUrl || doc.target_url) auditWebhookEndpoint(doc, fileLabel, 0, findings);
  return findings;
}

function collectDirConfigs(targetDir, notChecked, maxFiles, maxDepth, maxFileBytes) {
  const collected = []; let realRoot; let rootEntries;
  try {
    realRoot = fs.realpathSync(targetDir);
    if (!fs.statSync(realRoot).isDirectory()) { notChecked.push({ path: targetDir, reason: 'not-a-directory' }); return collected; }
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) { notChecked.push({ path: targetDir, reason: (err && err.code) || 'unreadable-directory' }); return collected; }
  const queue = [{ dir: realRoot, relSegs: [], depth: 0, entries: rootEntries }];
  while (queue.length > 0 && collected.length < maxFiles) {
    const { dir, relSegs, depth, entries: pre } = queue.shift(); const relDir = relSegs.join('/');
    if (depth > maxDepth) { notChecked.push({ path: relDir || '.', reason: 'max-depth' }); continue; }
    let entries = pre;
    if (!entries) { try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { notChecked.push({ path: relDir || '.', reason: (err && err.code) || 'readdir-error' }); continue; } }
    entries.sort((a, b) => byAscii(a.name, b.name));
    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name; const full = path.join(dir, entry.name);
      if (!isContainedInRoot(realRoot, full)) { notChecked.push({ path: rel, reason: 'outside-root' }); continue; }
      if (entry.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink-rejected' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(relSegs, entry.name)) continue;
        try { const sub = fs.realpathSync(full); if (!isContainedInRoot(realRoot, sub)) notChecked.push({ path: rel, reason: 'outside-root' }); else queue.push({ dir: sub, relSegs: [...relSegs, entry.name], depth: depth + 1, entries: null }); }
        catch (err) { notChecked.push({ path: rel, reason: (err && err.code) || 'dir-realpath-error' }); }
      } else if (entry.isFile()) {
        const kind = classifyFileName(entry.name); if (!kind) continue;
        const read = readRegularFileNoFollow(full, maxFileBytes);
        if (!read.ok) { notChecked.push({ path: rel, reason: read.reason }); continue; }
        collected.push({ path: rel, kind, bytes: read.bytes, sha256: read.sha256, content: read.content });
      }
    }
  }
  return collected;
}

function renderMarkdown(report) {
  const lines = [
    '# GateTest OAuth2/OIDC & Webhook Security Audit', '',
    `- **Verdict:** \`${report.verdict}\` | **Inspected:** ${report.summary.filesInspected} | **Blocked:** ${report.summary.blocked} | **Advisory:** ${report.summary.advisory} | **Not Checked:** ${report.summary.notChecked}`,
    `- **Config Digest (SHA-256):** \`${report.configDigest}\``, '',
    ...(report.findings.length === 0 ? [report.verdict === 'NOT CHECKED' ? 'No valid OAuth2/OIDC or webhook configuration files were inspected.' : 'All inspected OAuth2/OIDC and webhook configurations passed deterministic security checks.'] : ['## Findings', '', ...report.findings.map((f) => `- [${f.standing}] \`${f.ruleId}\` (\`${f.file}\`) — ${f.message}`)]),
    ...(report.notChecked.length > 0 ? ['', '## Not Checked', '', ...report.notChecked.map((n) => `- \`${n.path}\`: ${n.reason}`)] : []),
    ...(report.files.length > 0 ? ['', '## Config Digests', '', ...report.files.map((f) => `- \`${f.path}\` (${f.kind}, sha256=\`${f.sha256}\`)`)] : []),
  ];
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const used = [...new Set((report.findings || []).map((f) => f.ruleId))];
  const rules = (used.length > 0 ? used : Object.keys(RULES)).map((id) => {
    const meta = RULES[id] || { severity: 'error', description: id, cwe: '' };
    return { id, shortDescription: { text: meta.description }, defaultConfiguration: { level: meta.severity === 'warning' ? 'warning' : 'error' }, properties: { tags: meta.cwe ? [meta.cwe] : [] } };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'GateTest', informationUri: 'https://gatetest.io', rules } }, results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.standing === 'ADVISORY' ? 'warning' : 'error', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file } } }] })), properties: { verdict: report.verdict, configDigest: report.configDigest } }],
  };
}

function auditWebhookOauth(opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 4 * 1024 * 1024;
  const notChecked = []; const rawItems = [];
  if (typeof opts.dir === 'string' && opts.dir.trim() !== '') rawItems.push(...collectDirConfigs(opts.dir, notChecked, typeof opts.maxFiles === 'number' ? opts.maxFiles : 2000, typeof opts.maxDepth === 'number' ? opts.maxDepth : 20, maxFileBytes));
  for (const fp of Array.isArray(opts.files) ? opts.files : []) {
    const read = readRegularFileNoFollow(fp, maxFileBytes);
    if (!read.ok) { notChecked.push({ path: String(fp), reason: read.reason }); continue; }
    rawItems.push({ path: String(fp), kind: classifyFileName(path.basename(fp)) || 'config', bytes: read.bytes, sha256: read.sha256, content: read.content });
  }
  rawItems.sort((a, b) => byAscii(a.path, b.path));
  const files = []; const findings = [];
  for (const item of rawItems) {
    let parsed;
    try { parsed = JSON.parse(item.content); } catch (err) { notChecked.push({ path: item.path, reason: `malformed-json: ${err.message}` }); continue; }
    files.push({ path: item.path, kind: item.kind, bytes: item.bytes, sha256: item.sha256 });
    findings.push(...auditConfigObject(parsed, item.path));
  }
  const configDigest = sha256(canonicalJson(files));
  const blocked = findings.filter((f) => f.standing === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.standing === 'ADVISORY').length;
  const verdict = files.length === 0 ? 'NOT CHECKED' : (blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const report = { schemaVersion: 1, verdict, exitCode: verdict === 'NOT CHECKED' ? 2 : (verdict === 'BLOCKED' ? 1 : 0), configDigest, files, findings, notChecked, summary: { filesInspected: files.length, blocked, advisory, notChecked: notChecked.length } };
  report.markdown = renderMarkdown(report);
  return report;
}

function signWebhookOauthReport(report, privateKeyPem, keyId) {
  if (!isObj(report) || !VALID_VERDICTS.has(report.verdict)) throw new TypeError('Valid webhook/OAuth audit report is required');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const resolvedKeyId = (typeof keyId === 'string' && keyId.trim()) ? keyId.trim() : keyIdForPublicKey(crypto.createPublicKey(privKey));
  const subject = (Array.isArray(report.files) && report.files.length > 0) ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: 'webhook-oauth-audit', digest: { sha256: report.configDigest || sha256(canonicalJson([])) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject, predicateType: WEBHOOK_OAUTH_PREDICATE_TYPE, predicate: { verdict: report.verdict, configDigest: report.configDigest, summary: report.summary, files: report.files, findings: report.findings, notChecked: report.notChecked } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: resolvedKeyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyWebhookOauthEnvelope(envelope, publicKeyPem, opts = {}) {
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!isObj(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');
  let pubKey; let defaultKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`); defaultKeyId = keyIdForPublicKey(pubKey); }
  catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const candidates = opts.expectedKeyId ? envelope.signatures.filter((s) => isObj(s) && safeStrEqual(s.keyid, opts.expectedKeyId)) : envelope.signatures.filter((s) => isObj(s) && typeof s.sig === 'string');
  if (candidates.length === 0) return fail('No matching DSSE signature entry found');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { matchedKeyId = entry.keyid || defaultKeyId; break; } } catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!isObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== WEBHOOK_OAUTH_PREDICATE_TYPE) return fail(`Unexpected predicateType "${String(statement.predicateType || '')}"`);
  const pred = statement.predicate;
  if (!isObj(pred) || !VALID_VERDICTS.has(pred.verdict)) return fail('Statement missing valid predicate verdict');
  if (pred.verdict === 'PASSED' && (!isObj(pred.summary) || pred.summary.filesInspected < 1 || pred.summary.blocked > 0)) return fail('Honesty violation: PASSED verdict inconsistent with predicate summary');
  return { verified: true, ok: true, status: 'verified', keyId: matchedKeyId, verdict: pred.verdict, statement, reason: `Verified webhook/OAuth DSSE attestation (keyid=${matchedKeyId}, verdict=${pred.verdict})` };
}

module.exports = { WEBHOOK_OAUTH_PREDICATE_TYPE, RULES, readRegularFileNoFollow, atomicWriteNoFollow, auditConfigObject, auditWebhookOauth, toSarif, renderMarkdown, signWebhookOauthReport, verifyWebhookOauthEnvelope };
