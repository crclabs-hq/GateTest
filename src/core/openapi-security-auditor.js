'use strict';

/**
 * Offline OpenAPI 3.x / Swagger 2.0 REST API Security Posture Auditor.
 * Zero-egress, zero-runtime-dependency deterministic posture engine with
 * four-state honesty and optional Ed25519 DSSE v1 / in-toto Statement v1 signing.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { writeFileAtomic } = require('./atomic-write');
const { readRegularFileNoFollow } = require('./safe-fs');

const OPENAPI_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/attestations/openapi-security-audit/v1';
const MAX_SPEC_BYTES = 8 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);
const MUTATING_METHODS = new Set(['post', 'put', 'patch', 'delete']);
const SECRET_QUERY_PARAMS = new Set(['api_key', 'apikey', 'token', 'access_token', 'secret', 'password']);
const PUBLIC_MUTATING_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|register|signup|sign-up|health|healthz|ready|readyz|livez|oauth\/token|auth\/(?:login|register|signup|token|refresh|forgot-password|reset-password))\/*$/i;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const codedError = (msg, code) => Object.assign(new Error(msg), { code });
const isEnforcedSecurity = (sec) => Array.isArray(sec) && sec.length > 0 && sec.every((req) => isPlainObject(req) && Object.keys(req).length > 0);

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeStrEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p.trim())) : p);

function readFileNoFollow(filePath, label = 'file', maxBytes = MAX_SPEC_BYTES, rootDir) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) throw codedError(`${label} path must be a non-empty string`, 'EINVAL');
  const resolved = path.resolve(filePath.trim());
  const hasRoot = arguments.length >= 4 && rootDir !== undefined;
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, hasRoot ? (rootDir === null ? '' : normDarwin(rootDir)) : null);
  if (r.ok) return { path: resolved, content: r.content };
  if (r.reason === 'symlink-refused') throw codedError(`Symlink refused by O_NOFOLLOW for ${label}: ${resolved}`, 'ELOOP');
  if (r.reason === 'not-regular-file') throw codedError(`${label} must be a regular file: ${resolved}`, 'EINVAL');
  if (r.reason === 'file-too-large') throw codedError(`${label} exceeds size limit (${r.size} > ${maxBytes} bytes)`, 'EFBIG');
  if (r.reason === 'path-escape-refused') throw codedError(`${label} escapes allowed root directory: ${resolved}`, 'EACCES');
  throw codedError(`${label} unreadable (${r.reason || r.code}): ${resolved}`, r.code || 'EIO');
}

const writeFileAtomicNoFollow = (destPath, content, label = 'output') => writeFileAtomic(destPath, content, { mode: 0o644, dirMode: 0o755, ensureDir: true, ...(typeof label === 'object' && label ? label : { label }) });

function yamlNodeToJs(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'scalar') return node.value;
  if (node.type === 'seq') return (node.items || []).map(yamlNodeToJs);
  if (node.type !== 'map') return null;
  return Object.fromEntries(Object.entries(node.map || {}).map(([k, v]) => [k, yamlNodeToJs(v)]));
}

function parseSpecContent(rawText, filePath = '') {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) throw new Error('Specification file is empty');
  if (filePath.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(trimmed);
  const docs = parseYamlDocuments(rawText);
  if (!Array.isArray(docs) || docs.length === 0 || docs[0].type !== 'map') throw new Error('YAML document is not an OpenAPI mapping');
  return yamlNodeToJs(docs[0]);
}

function detectSpecVersion(specDoc) {
  if (specDoc.openapi != null && /^3\.\d+(?:\.\d+)?$/.test(String(specDoc.openapi).trim())) return `openapi-${String(specDoc.openapi).trim()}`;
  if (specDoc.swagger != null && /^2(?:\.0)?$/.test(String(specDoc.swagger).trim())) return 'swagger-2.0';
  return null;
}

function collectSecuritySchemes(specDoc) {
  const out = [];
  for (const src of [specDoc.components && specDoc.components.securitySchemes, specDoc.securityDefinitions]) {
    if (!isPlainObject(src)) continue;
    for (const name of Object.keys(src).sort()) if (isPlainObject(src[name])) out.push({ name, def: src[name] });
  }
  return out;
}

function checkServers(servers, scope, findings) {
  for (const srv of Array.isArray(servers) ? servers : []) {
    const url = isPlainObject(srv) && typeof srv.url === 'string' ? srv.url.trim() : '';
    if (/^http:\/\//i.test(url)) findings.push({ ruleId: 'openapi-drift:cleartext-server-url', severity: 'BLOCKED', cwe: 'CWE-319', location: `${scope} (${url})`, message: `Cleartext HTTP server URL "${url}" exposes credentials in transit; require HTTPS.` });
  }
}

function checkQueryParams(params, location, findings) {
  for (const p of Array.isArray(params) ? params : []) {
    if (!isPlainObject(p) || String(p.in || '').toLowerCase() !== 'query') continue;
    const name = String(p.name || '').trim();
    if (SECRET_QUERY_PARAMS.has(name.toLowerCase())) findings.push({ ruleId: 'openapi-drift:secret-in-query-param', severity: 'BLOCKED', cwe: 'CWE-598', location: `${location} (query:${name})`, message: `Sensitive parameter "${name}" passed in query string; move to Authorization header.` });
  }
}

function renderMarkdownReport(report) {
  const lines = [
    '# GateTest OpenAPI Security Posture Report', '',
    `- **Verdict:** ${report.verdict} | **Spec Version:** ${report.summary.specVersion || 'unknown'}`,
    `- **Spec Digest (SHA-256):** \`${report.specDigestSha256 || 'unavailable'}\``,
    `- **Operations:** ${report.summary.operationCount} (${report.summary.mutatingOperationCount} mutating) | **Findings:** ${report.counts.blocking} blocking, ${report.counts.advisory} advisory`,
  ];
  if (report.error) lines.push(`- **Reason:** ${report.error}`);
  lines.push('');
  if (report.findings.length === 0) lines.push(report.verdict === 'PASSED' ? 'All offline OpenAPI security posture checks passed.' : 'No security findings recorded.');
  else {
    lines.push('| Severity | Rule | CWE | Location | Details |', '|---|---|---|---|---|');
    for (const f of report.findings) lines.push(`| ${f.severity} | \`${f.ruleId}\` | ${f.cwe} | \`${f.location}\` | ${f.message} |`);
  }
  return `${lines.join('\n')}\n`;
}

function signAuditDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subjectName || report.summary.title || 'openapi-spec'), digest: { sha256: report.specDigestSha256 } }],
    predicateType: OPENAPI_AUDIT_PREDICATE_TYPE,
    predicate: { timestamp: opts.issuedAt || new Date().toISOString(), verdict: report.verdict, specVersion: report.summary.specVersion, specDigestSha256: report.specDigestSha256, summary: report.summary, counts: report.counts, findings: report.findings },
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function buildNotChecked(reason, code = 'ERR_INVALID_SPEC', specDigestSha256 = null) {
  const report = {
    verdict: 'NOT CHECKED', exitCode: 2, error: reason, errorCode: code, specDigestSha256,
    summary: { specVersion: null, title: null, operationCount: 0, mutatingOperationCount: 0, securitySchemeCount: 0 },
    counts: { total: 0, blocking: 0, advisory: 0 }, findings: [], dsse: null,
  };
  report.markdownReport = renderMarkdownReport(report);
  return report;
}

/** Audit a parsed OpenAPI 3.x / Swagger 2.0 specification object fail-closed. */
function auditOpenApiSpec(specDoc, opts = {}) {
  if (!isPlainObject(specDoc)) return buildNotChecked('OpenAPI specification must be a JSON/YAML object');
  const specDigestSha256 = sha256(canonicalJson(specDoc));
  const specVersion = detectSpecVersion(specDoc);
  if (!specVersion) return buildNotChecked('Missing or unsupported openapi (3.x) / swagger (2.0) version field', 'ERR_INVALID_SPEC', specDigestSha256);
  if (!isPlainObject(specDoc.paths)) return buildNotChecked('Missing or invalid paths object in OpenAPI specification', 'ERR_INVALID_SPEC', specDigestSha256);

  const findings = [];
  checkServers(specDoc.servers, 'servers', findings);
  if (Array.isArray(specDoc.schemes) && specDoc.schemes.some((s) => String(s).toLowerCase() === 'http')) {
    findings.push({ ruleId: 'openapi-drift:cleartext-server-url', severity: 'BLOCKED', cwe: 'CWE-319', location: 'schemes (http)', message: 'Cleartext "http" scheme declared in Swagger 2.0 specification; require HTTPS only.' });
  }

  const schemes = collectSecuritySchemes(specDoc);
  const hasStrongAuth = schemes.some(({ def }) => {
    const t = String(def.type || '').toLowerCase();
    const s = String(def.scheme || '').toLowerCase();
    return (t === 'http' && s === 'bearer') || t === 'oauth2' || t === 'openidconnect' || t === 'mutualtls';
  });
  for (const { name, def } of schemes) {
    const type = String(def.type || '').toLowerCase();
    const loc = String(def.in || '').toLowerCase();
    const scheme = String(def.scheme || '').toLowerCase();
    if (type === 'apikey' && loc === 'query') findings.push({ ruleId: 'openapi-drift:secret-in-query-param', severity: 'BLOCKED', cwe: 'CWE-598', location: `securitySchemes.${name}`, message: `API key scheme "${name}" transmits credentials in URL query string; move to header.` });
    if (!hasStrongAuth && ((type === 'http' && scheme === 'basic') || type === 'basic')) findings.push({ ruleId: 'openapi-drift:weak-basic-auth-scheme', severity: 'ADVISORY', cwe: 'CWE-522', location: `securitySchemes.${name}`, message: `HTTP Basic authentication scheme "${name}" has no Bearer/OAuth2/OIDC alternative.` });
  }

  const rootAuth = isEnforcedSecurity(specDoc.security);
  let operationCount = 0;
  let mutatingOperationCount = 0;
  for (const routePath of Object.keys(specDoc.paths).sort()) {
    const pathItem = specDoc.paths[routePath];
    if (!isPlainObject(pathItem)) continue;
    checkServers(pathItem.servers, `paths.${routePath}.servers`, findings);
    checkQueryParams(pathItem.parameters, routePath, findings);
    for (const rawMethod of Object.keys(pathItem).sort()) {
      const method = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(method) || !isPlainObject(pathItem[rawMethod])) continue;
      const op = pathItem[rawMethod];
      const opLoc = `${method.toUpperCase()} ${routePath}`;
      operationCount += 1;
      checkServers(op.servers, `${opLoc}.servers`, findings);
      checkQueryParams(op.parameters, opLoc, findings);
      if (!MUTATING_METHODS.has(method)) continue;
      mutatingOperationCount += 1;
      const authenticated = Object.prototype.hasOwnProperty.call(op, 'security') ? isEnforcedSecurity(op.security) : rootAuth;
      if (!authenticated) {
        if (!PUBLIC_MUTATING_PATH_RE.test(routePath)) findings.push({ ruleId: 'openapi-drift:unauthenticated-mutating-operation', severity: 'BLOCKED', cwe: 'CWE-306', location: opLoc, message: `Mutating operation ${opLoc} lacks an enforced security requirement.` });
      } else {
        const resKeys = isPlainObject(op.responses) ? Object.keys(op.responses).map((k) => String(k).trim()) : [];
        if (!resKeys.includes('401') && !resKeys.includes('403')) findings.push({ ruleId: 'openapi-drift:missing-auth-error-responses', severity: 'ADVISORY', cwe: 'CWE-755', location: opLoc, message: `Authenticated mutating operation ${opLoc} documents neither 401 nor 403 error responses.` });
      }
    }
  }
  if (operationCount === 0) return buildNotChecked('OpenAPI specification defines 0 HTTP operations', 'ERR_NO_OPERATIONS', specDigestSha256);

  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED');
  const report = {
    verdict, exitCode: verdict === 'BLOCKED' ? 1 : 0, error: null, errorCode: null, specDigestSha256,
    summary: { specVersion, title: isPlainObject(specDoc.info) && typeof specDoc.info.title === 'string' ? specDoc.info.title : null, operationCount, mutatingOperationCount, securitySchemeCount: schemes.length },
    counts: { total: findings.length, blocking, advisory }, findings, dsse: null,
  };
  const signKeyPem = opts.signKeyPem || opts.privateKeyPem || null;
  if (signKeyPem) report.dsse = signAuditDsse(report, signKeyPem, opts);
  report.markdownReport = renderMarkdownReport(report);
  return report;
}

/** Atomically read and audit a JSON or YAML OpenAPI specification file (refuses symlinks). */
function auditOpenApiFile(specPath, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let root;
  for (const k of ['rootDir', 'realRoot', 'rootReal']) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) { root = o[k]; break; }
  const maxBytes = o.maxBytes !== undefined ? o.maxBytes : MAX_SPEC_BYTES;
  let file;
  try { file = root !== undefined ? readFileNoFollow(specPath, 'OpenAPI spec', maxBytes, root) : readFileNoFollow(specPath, 'OpenAPI spec', maxBytes); } catch (err) { return buildNotChecked(err.message || String(err), err.code || 'ERR_READ_SPEC', null); }
  let doc;
  try { doc = parseSpecContent(file.content, file.path); } catch (err) { return buildNotChecked(`Failed to parse OpenAPI specification: ${err.message}`, 'ERR_PARSE_SPEC', sha256(file.content)); }
  return { ...auditOpenApiSpec(doc, { ...o, subjectName: o.subjectName || path.basename(file.path) }), specPath: file.path };
}

/** Fail-closed offline Ed25519 DSSE v1 verifier for OpenAPI audit attestations. */
function verifyOpenApiAuditDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, verdict: 'NOT CHECKED', keyId: null, statement: null, reason });
  if (!isPlainObject(dsseEnvelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope missing signatures');

  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Public key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }

  const matching = dsseEnvelope.signatures.filter((s) => isPlainObject(s) && safeStrEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No DSSE signature matches trusted keyid "${expectedKeyId}"`);
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let validSig = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { validSig = true; break; } } catch (err) { return fail(`Signature error: ${err.message}`); }
  }
  if (!validSig) return fail('DSSE Ed25519 cryptographic signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!isPlainObject(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== OPENAPI_AUDIT_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  if (!isPlainObject(statement.predicate) || !VALID_VERDICTS.has(statement.predicate.verdict)) return fail('Invalid audit predicate or verdict');
  return { verified: true, ok: true, verdict: statement.predicate.verdict, keyId: expectedKeyId, specDigestSha256: statement.predicate.specDigestSha256 || null, statement, reason: `Verified Ed25519 DSSE OpenAPI security audit (${statement.predicate.verdict})` };
}

module.exports = { OPENAPI_AUDIT_PREDICATE_TYPE, MAX_KEY_BYTES, auditOpenApiSpec, auditOpenApiFile, verifyOpenApiAuditDsse, readFileNoFollow, writeFileAtomicNoFollow };
