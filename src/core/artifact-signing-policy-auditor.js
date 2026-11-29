'use strict';

/**
 * Sovereign Offline Artifact Signing, Container Trust Policy (policy.json),
 * Cosign/Sigstore & Release Checksum Auditor. Zero external dependencies,
 * deterministic YAML/JSON parsing, four-state honesty, SARIF 2.1.0 + Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/schemas/artifact-signing-policy/v1';
const MAX_FILE_BYTES = 512 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const WEAK_HASH_RE = /^(?:md5|sha-?1)$/i;
const WILDCARD_IDENTITY_RE = /^\^?(?:\.\*|\.\+|\*)\$?$/;
const CONTAINER_POLICY_RE = /(?:^|[-_.])policy\.json$/i;
const COSIGN_POLICY_RE = /(?:^|[-_.])cosign[^/]*\.(?:ya?ml|json)$/i;
const GORELEASER_RE = /^\.?goreleaser\.ya?ml$/i;
const CHECKSUM_MANIFEST_RE = /^(?:sha256sums(?:\.txt)?|checksums\.txt|.*sha256sums.*)$/i;

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'security:container-policy-accept-anything': defRule('security:container-policy-accept-anything', 'ContainerPolicyAcceptAnything', 'BLOCKED', 'Container signature trust policy allows insecureAcceptAnything', 'Set default policy to "reject" and require "sigstoreSigned" or "signedBy" per registry.'),
  'security:cosign-unconstrained-identity': defRule('security:cosign-unconstrained-identity', 'CosignUnconstrainedIdentity', 'BLOCKED', 'Cosign/Sigstore keyless policy uses wildcard or incomplete identity constraints', 'Pin both issuer (or bounded issuerRegExp) and subject (or bounded subjectRegExp) without ".*".'),
  'security:release-unsigned-or-weak-hash': defRule('security:release-unsigned-or-weak-hash', 'ReleaseUnsignedOrWeakHash', 'BLOCKED', 'Release config disables checksums, uses weak hashes, or omits signing/SBOMs', 'Enable SHA-256 checksums, cryptographic signing (signs), and SBOM generation (sboms).'),
  'security:checksum-manifest-invalid': defRule('security:checksum-manifest-invalid', 'ChecksumManifestInvalid', 'BLOCKED', 'Release checksum manifest has invalid digest, unsafe path, or duplicate target', 'Emit unique relative paths with 64-hex SHA-256 digests and reject traversal/absolute paths.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const makeFinding = (rule, file, line, message, severity) => ({ rule, severity: severity || RULES[rule].severity, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });
const findLine = (text, needle) => { const idx = text.indexOf(needle); return idx < 0 ? 1 : text.slice(0, idx).split(/\r?\n/).length; };
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_FILE_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function yamlNodeToJs(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'scalar') return node.value;
  if (node.type === 'seq') return (node.items || []).map(yamlNodeToJs);
  if (node.type === 'map') {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(node.map || {})) out[k] = yamlNodeToJs(v);
    return out;
  }
  return null;
}

function auditContainerPolicy(content, relPath) {
  let doc;
  try { doc = JSON.parse(content); } catch { return { matched: false, findings: [] }; /* error-ok: non-JSON skipped */ }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { matched: false, findings: [] };
  if (!Array.isArray(doc.default) && !(doc.transports && typeof doc.transports === 'object') && !content.includes('insecureAcceptAnything')) return { matched: false, findings: [] };
  const findings = [], rule = 'security:container-policy-accept-anything';
  if (!Array.isArray(doc.default) || !doc.default.length) {
    findings.push(makeFinding(rule, relPath, findLine(content, '"default"'), 'Container policy omits a fail-closed default trust rule'));
  } else {
    for (const e of doc.default) if (e && e.type === 'insecureAcceptAnything') findings.push(makeFinding(rule, relPath, findLine(content, 'insecureAcceptAnything'), 'Container policy default sets insecureAcceptAnything instead of reject'));
  }
  if (doc.transports && typeof doc.transports === 'object' && !Array.isArray(doc.transports)) {
    for (const [transport, scopes] of Object.entries(doc.transports)) {
      if (!scopes || typeof scopes !== 'object') continue;
      for (const [scope, list] of Object.entries(scopes)) {
        if (!Array.isArray(list)) continue;
        for (const e of list) if (e && e.type === 'insecureAcceptAnything') findings.push(makeFinding(rule, relPath, findLine(content, scope || 'insecureAcceptAnything'), `Transport "${transport}" scope "${scope || '*'}" allows insecureAcceptAnything`));
      }
    }
  }
  return { matched: true, findings };
}

function checkIdentityEntry(entry, relPath, line, findings) {
  const rule = 'security:cosign-unconstrained-identity';
  if (!entry || typeof entry !== 'object') { findings.push(makeFinding(rule, relPath, line, 'Keyless identity entry is empty or malformed')); return; }
  const issuer = String(entry.issuer || entry.certificateOidcIssuer || entry['certificate-oidc-issuer'] || '').trim();
  const issuerRe = String(entry.issuerRegExp || entry.certificateOidcIssuerRegexp || entry['certificate-oidc-issuer-regexp'] || '').trim();
  const subject = String(entry.subject || entry.certificateIdentity || entry['certificate-identity'] || '').trim();
  const subjectRe = String(entry.subjectRegExp || entry.certificateIdentityRegexp || entry['certificate-identity-regexp'] || '').trim();
  if (!issuer && !issuerRe) findings.push(makeFinding(rule, relPath, line, 'Keyless identity omits required OIDC issuer or issuerRegExp'));
  if (!subject && !subjectRe) findings.push(makeFinding(rule, relPath, line, 'Keyless identity omits required subject or subjectRegExp'));
  if (issuerRe && WILDCARD_IDENTITY_RE.test(issuerRe)) findings.push(makeFinding(rule, relPath, line, `Keyless identity uses unconstrained wildcard issuerRegExp "${issuerRe}"`));
  if (issuer && WILDCARD_IDENTITY_RE.test(issuer)) findings.push(makeFinding(rule, relPath, line, `Keyless identity uses unconstrained wildcard issuer "${issuer}"`));
  if (subjectRe && WILDCARD_IDENTITY_RE.test(subjectRe)) findings.push(makeFinding(rule, relPath, line, `Keyless identity uses unconstrained wildcard subjectRegExp "${subjectRe}"`));
  if (subject && WILDCARD_IDENTITY_RE.test(subject)) findings.push(makeFinding(rule, relPath, line, `Keyless identity uses unconstrained wildcard subject "${subject}"`));
}

function auditCosignObject(obj, relPath, content, findings) {
  if (!obj || typeof obj !== 'object') return;
  const authorities = (obj.spec && Array.isArray(obj.spec.authorities) && obj.spec.authorities) || (Array.isArray(obj.authorities) && obj.authorities) || [];
  for (const auth of authorities) {
    if (!auth || typeof auth !== 'object' || !auth.keyless) continue;
    const kl = auth.keyless, line = findLine(content, 'keyless');
    if (Array.isArray(kl.identities) && kl.identities.length) for (const id of kl.identities) checkIdentityEntry(id, relPath, findLine(content, 'identities'), findings);
    else if (kl.issuer || kl.issuerRegExp || kl.subject || kl.subjectRegExp) checkIdentityEntry(kl, relPath, line, findings);
    else findings.push(makeFinding('security:cosign-unconstrained-identity', relPath, line, 'Keyless authority omits identities (issuer and subject constraints)'));
  }
  if (Array.isArray(obj.identities)) for (const id of obj.identities) checkIdentityEntry(id, relPath, findLine(content, 'identities'), findings);
  if (obj.keyless && !authorities.length) {
    if (Array.isArray(obj.keyless.identities) && obj.keyless.identities.length) for (const id of obj.keyless.identities) checkIdentityEntry(id, relPath, findLine(content, 'identities'), findings);
    else checkIdentityEntry(obj.keyless, relPath, findLine(content, 'keyless'), findings);
  }
  if (obj['certificate-identity'] || obj['certificate-identity-regexp'] || obj['certificate-oidc-issuer'] || obj['certificate-oidc-issuer-regexp']) checkIdentityEntry(obj, relPath, 1, findings);
}

function auditCosignPolicy(content, relPath, explicitName) {
  const findings = [];
  if (relPath.toLowerCase().endsWith('.json')) {
    let doc;
    try { doc = JSON.parse(content); } catch { return { matched: false, findings: [] }; /* error-ok: non-JSON skipped */ }
    if (!doc || typeof doc !== 'object') return { matched: false, findings: [] };
    auditCosignObject(doc, relPath, content, findings);
    return { matched: true, findings };
  }
  if (!explicitName && !content.includes('ClusterImagePolicy')) return { matched: false, findings: [] };
  let matched = explicitName;
  for (const ast of parseYamlDocuments(content)) {
    const obj = yamlNodeToJs(ast);
    if (obj && typeof obj === 'object' && (obj.kind === 'ClusterImagePolicy' || explicitName)) { matched = true; auditCosignObject(obj, relPath, content, findings); }
  }
  return { matched, findings };
}

function auditReleaseConfig(content, relPath) {
  const findings = [], docs = parseYamlDocuments(content), root = docs.length ? yamlNodeToJs(docs[0]) : null;
  if (!root || typeof root !== 'object') return { matched: true, findings };
  const rule = 'security:release-unsigned-or-weak-hash', checksum = root.checksum && typeof root.checksum === 'object' ? root.checksum : null;
  if (checksum && checksum.disable === true) findings.push(makeFinding(rule, relPath, findLine(content, 'disable'), 'Release config disables checksum generation (checksum.disable: true)', 'BLOCKED'));
  if (checksum && checksum.algorithm && WEAK_HASH_RE.test(String(checksum.algorithm).trim())) findings.push(makeFinding(rule, relPath, findLine(content, 'algorithm'), `Release config uses weak checksum algorithm "${checksum.algorithm}"`, 'BLOCKED'));
  if (!Array.isArray(root.signs) || !root.signs.length) findings.push(makeFinding(rule, relPath, 1, 'Release config omits cryptographic signing (signs)', 'ADVISORY'));
  if (!Array.isArray(root.sboms) || !root.sboms.length) findings.push(makeFinding(rule, relPath, 1, 'Release config omits SBOM generation (sboms)', 'ADVISORY'));
  return { matched: true, findings };
}

function auditChecksumManifest(content, relPath) {
  const findings = [], rule = 'security:checksum-manifest-invalid', seen = new Set(), lines = String(content || '').split(/\r?\n/);
  let entries = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim(), lineNo = i + 1;
    if (!trimmed || trimmed.startsWith('#')) continue;
    entries += 1;
    const m = /^(\S+)\s+\*?(.+)$/.exec(trimmed);
    if (!m) { findings.push(makeFinding(rule, relPath, lineNo, 'Malformed checksum line; expected "<sha256>  <filename>"')); continue; }
    const digest = m[1], target = m[2].trim();
    if (!SHA256_HEX_RE.test(digest)) {
      const hint = digest.length === 32 ? ' (weak MD5)' : digest.length === 40 ? ' (weak SHA-1)' : '';
      findings.push(makeFinding(rule, relPath, lineNo, `Invalid non-64-hex SHA-256 digest (${digest.length} chars)${hint}`));
    }
    if (target.startsWith('/') || target.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(target) || target.includes('\0') || target.split(/[\\/]/).includes('..')) {
      findings.push(makeFinding(rule, relPath, lineNo, `Checksum target "${target}" contains absolute path or traversal`));
    }
    const norm = target.replace(/^\.\//, '');
    if (seen.has(norm)) findings.push(makeFinding(rule, relPath, lineNo, `Duplicate checksum manifest entry for "${norm}"`));
    seen.add(norm);
  }
  if (entries === 0) findings.push(makeFinding(rule, relPath, 1, 'Checksum manifest contains no digest entries'));
  return { matched: true, findings };
}

function classifyByName(base) {
  if (CONTAINER_POLICY_RE.test(base)) return 'container';
  if (GORELEASER_RE.test(base)) return 'release';
  if (CHECKSUM_MANIFEST_RE.test(base)) return 'checksum';
  if (COSIGN_POLICY_RE.test(base)) return 'cosign';
  return /\.ya?ml$/i.test(base) ? 'yaml-probe' : null;
}

function discoverTargets(targetPath) {
  const abs = path.resolve(targetPath);
  let st;
  try { st = fs.lstatSync(abs); } catch (err) {
    return { ok: false, rootReal: null, items: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING', reason: 'Target path is missing or unreadable' }] };
  }
  if (!st.isDirectory()) return { ok: true, rootReal: null, items: [{ absPath: abs, relPath: path.basename(abs), kind: classifyByName(path.basename(abs)) || 'yaml-probe', explicit: true }], notChecked: [] };
  const rootReal = fs.realpathSync(abs), items = [];
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; /* error-ok: unreadable subdir skipped */ }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); continue; }
      const kind = classifyByName(entry.name);
      if (kind) items.push({ absPath: full, relPath: [...ancestors, entry.name].join('/'), kind, explicit: kind !== 'yaml-probe' });
    }
  };
  walk(rootReal, []);
  return { ok: true, rootReal, items, notChecked: [] };
}

function auditArtifactSigning(targetPath, opts = {}) {
  const disc = discoverTargets(targetPath), findings = [], audited = [], notChecked = [...disc.notChecked];
  const counts = { containerPolicies: 0, cosignPolicies: 0, releaseConfigs: 0, checksumManifests: 0 };
  for (const item of disc.items) {
    const read = readTextSafe(item.absPath, { rootReal: disc.rootReal });
    if (!read.ok) { if (item.explicit) notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    let res = { matched: false, findings: [] }, bucket = null;
    if (item.kind === 'container') { res = auditContainerPolicy(read.content, item.relPath); bucket = 'containerPolicies'; }
    else if (item.kind === 'cosign' || item.kind === 'yaml-probe') { res = auditCosignPolicy(read.content, item.relPath, item.kind === 'cosign'); bucket = 'cosignPolicies'; }
    else if (item.kind === 'release') { res = auditReleaseConfig(read.content, item.relPath); bucket = 'releaseConfigs'; }
    else if (item.kind === 'checksum') { res = auditChecksumManifest(read.content, item.relPath); bucket = 'checksumManifests'; }
    if (!res.matched) continue;
    counts[bucket] += 1;
    audited.push({ path: item.relPath, kind: bucket, sha256: read.sha256, bytes: read.bytes });
    findings.push(...res.findings);
  }
  audited.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${audited.length} artifact signing/policy file(s) with 0 findings`;
  if (!audited.length || (notChecked.length > 0 && blocking === 0)) {
    status = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or symlink-rejected` : 'No artifact signing policies, release configs, or checksum manifests discovered';
  } else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking artifact signing/policy finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory release hardening finding(s)`; }
  return { schemaVersion: '1.0.0', predicateType: PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(), target: path.basename(path.resolve(targetPath)), status, reason, audited, findings, notChecked, summary: { filesAudited: audited.length, ...counts, blocking, advisory } };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = ['# GateTest Artifact Signing & Trust Policy Audit', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`, `- **Files Audited:** ${s.filesAudited} (container: ${s.containerPolicies}, cosign: ${s.cosignPolicies}, release: ${s.releaseConfigs}, checksums: ${s.checksumManifests})`, `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`, ''];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Artifact Signing Policy Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
  }],
});

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.audited || []).length ? report.audited.map((a) => ({ name: a.path, digest: { sha256: a.sha256 } })) : [{ name: report.target || 'artifact-signing', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => {
    const sigBuf = e && decodeStrictBase64(e.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: invalid signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  if (!report || typeof report.status !== 'string') return fail('Statement missing audit status');
  return { ok: true, status: 'verified', auditStatus: report.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { PREDICATE_TYPE, RULES, readTextSafe, auditArtifactSigning, formatMarkdown, formatSarif, signDsse, verifyDsse };
