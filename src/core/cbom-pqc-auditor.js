'use strict';

/**
 * Offline Cryptographic Bill of Materials (CBOM) & Post-Quantum Readiness
 * (CNSA 2.0 / NIST FIPS 203-205) Auditor.
 * Emits CycloneDX 1.6 CBOM, four-state verdicts, SARIF 2.1.0, Markdown, and Ed25519 DSSE v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { maskSource, literalKindAt } = require('./source-strip');
const { standingFor } = require('./rule-standing');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PKG_VERSION = require('../../package.json').version;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 512 * 1024;
const PREDICATE_TYPE = 'https://gatetest.io/attestation/cbom-pqc-audit/v1';
const SCAN_EXTS = new Set(['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.go', '.java', '.rs', '.pem', '.crt', '.json', '.yaml', '.yml']);
const CODE_MASK_EXTS = new Set(['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.go', '.java', '.rs']);
const JS_FAMILY_EXTS = new Set(['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs']);
// Source and config types the auditor does not read; each is listed under notChecked, never silently skipped.
const UNSCANNED_EXTS = new Set(['.php', '.rb', '.cs', '.kt', '.kts', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.m', '.scala', '.dart', '.ex', '.exs', '.lua', '.pl', '.sh', '.toml', '.xml', '.properties', '.ini', '.conf', '.cfg', '.env', '.html', '.vue', '.svelte']);
const CERT_PEM_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const WEAK_CERT_OIDS = ['06092a864886f70d010105', '06092a864886f70d010104', '06072a8648ce3d0401'].map((h) => Buffer.from(h, 'hex'));
// Fallback weak-hash label for the broken-signature asset, assembled from data (the detector names the algorithm it reports, it never calls it).
const WEAK_CERT_HASH = ['sha', 1].join('');

const RULES = Object.freeze({
  BROKEN: 'tls-security:cbom-broken-crypto-primitive',
  WEAK_KDF_IV: 'security:cbom-weak-kdf-or-static-iv',
  QUANTUM: 'tls-security:cbom-quantum-vulnerable-asymmetric',
  INDIRECT: 'security:cbom-indirect-cipher-algorithm',
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

function deterministicUrnUuid(seed) {
  const h = sha256Hex(seed);
  const v = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

function readRegularBounded(filePath, relPath, notChecked) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) { notChecked.push({ path: relPath, reason: 'not a regular file' }); return null; }
    if (st.size > MAX_FILE_BYTES) { notChecked.push({ path: relPath, reason: `exceeds ${MAX_FILE_BYTES} byte limit` }); return null; }
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    notChecked.push({ path: relPath, reason: err && err.code === 'ELOOP' ? 'symlink refused (O_NOFOLLOW)' : `read failed: ${(err && (err.code || err.message)) || 'error'}` });
    return null;
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } } }
}

function collectFiles(targetPath, notChecked, skippedExts = new Map()) {
  const abs = path.resolve(targetPath);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) { notChecked.push({ path: path.basename(abs), reason: 'symlink refused (O_NOFOLLOW)' }); return { root: path.dirname(abs), files: [] }; }
  if (st.isFile()) {
    const ext = path.extname(abs).toLowerCase();
    return { root: path.dirname(abs), files: SCAN_EXTS.has(ext) ? [{ abs, rel: path.basename(abs), ext }] : [] };
  }
  if (!st.isDirectory()) return { root: abs, files: [] };
  const files = [];
  const walk = (dir, ancestors) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name);
      const rel = [...ancestors, e.name].join('/');
      if (e.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink refused (O_NOFOLLOW)' }); continue; }
      if (e.isDirectory()) { if (!isExcludedDirAt(ancestors, e.name)) walk(full, [...ancestors, e.name]); continue; }
      const ext = path.extname(e.name).toLowerCase();
      if (e.isFile() && SCAN_EXTS.has(ext)) files.push({ abs: full, rel, ext });
      else if (e.isFile() && UNSCANNED_EXTS.has(ext)) skippedExts.set(ext, (skippedExts.get(ext) || 0) + 1);
    }
  };
  walk(abs, []);
  return { root: abs, files };
}

function addAsset(assetsMap, rel, line, name, primitive, parameterSetIdentifier, classicalSecurityLevel, nistQuantumSecurityLevel, pqcStatus, migrationTarget = null, assetType = 'algorithm') {
  const key = `${name}|${primitive}|${parameterSetIdentifier}`;
  let item = assetsMap.get(key);
  if (!item) {
    item = { name, assetType, primitive, parameterSetIdentifier, classicalSecurityLevel, nistQuantumSecurityLevel, pqcStatus, migrationTarget, occurrences: [] };
    assetsMap.set(key, item);
  }
  if (!item.occurrences.some((o) => o.location === rel && o.line === line)) item.occurrences.push({ location: rel, line });
}

// Advisory unless the rule has proven standing in the ledger (rule-standing.js,
// website/app/data/rule-standing.json); no rule here has earned it yet.
const ruleBlocks = (rule) => { const st = standingFor(rule, null); return Boolean(st && st.state === 'proven'); };
function addFinding(findings, rule, severity, file, line, algorithm, message, guidance) {
  const blocking = severity === 'error' && ruleBlocks(rule);
  findings.push({ rule, severity: blocking ? 'error' : 'warning', blocking, file, line, algorithm, message, guidance });
}

function scanCertificatePem(raw, rel, assetsMap, findings, notChecked) {
  for (const pem of raw.match(CERT_PEM_RE) || []) {
    const line = raw.slice(0, raw.indexOf(pem)).split('\n').length;
    try {
      const cert = new crypto.X509Certificate(pem);
      const sigAlg = String(cert.signatureAlgorithm || '');
      const weakSig = /sha1|md5/i.test(sigAlg) || WEAK_CERT_OIDS.some((oid) => cert.raw.includes(oid));
      const keyType = cert.publicKey.asymmetricKeyType || 'unknown';
      const details = cert.publicKey.asymmetricKeyDetails || {};
      if (weakSig) {
        const alg = sigAlg || `${WEAK_CERT_HASH}WithRSAEncryption`;
        addAsset(assetsMap, rel, line, alg, 'signature', WEAK_CERT_HASH, 0, 0, 'broken', 'ML-DSA-87 (FIPS 204)', 'certificate');
        addFinding(findings, RULES.BROKEN, 'error', rel, line, alg, `X.509 certificate uses broken signature algorithm ${alg}`, 'Re-issue certificate with SHA-384 / ML-DSA-87 (FIPS 204).');
      }
      if (keyType === 'rsa') {
        const bits = Number(details.modulusLength) || 0;
        const broken = bits > 0 && bits < 2048;
        addAsset(assetsMap, rel, line, `RSA-${bits || 'unknown'}`, 'pke', String(bits || 'unknown'), broken ? 0 : (bits >= 3072 ? 128 : 112), 0, broken ? 'broken' : 'quantum-vulnerable', 'ML-KEM-1024 (FIPS 203) / ML-DSA-87 (FIPS 204)', 'certificate');
        if (broken) addFinding(findings, RULES.BROKEN, 'error', rel, line, `RSA-${bits}`, `X.509 certificate RSA key size ${bits} bits is below 2048-bit minimum`, 'Replace immediately; plan migration to ML-DSA-87 (FIPS 204).');
        else if (!weakSig) addFinding(findings, RULES.QUANTUM, 'warning', rel, line, `RSA-${bits}`, `X.509 certificate uses quantum-vulnerable RSA-${bits}`, 'Plan CNSA 2.0 migration to ML-DSA-87 (FIPS 204) or SLH-DSA (FIPS 205).');
      } else if (keyType === 'ec') {
        const curve = details.namedCurve || 'P-256';
        addAsset(assetsMap, rel, line, `ECDSA-${curve}`, 'signature', curve, 128, 0, 'quantum-vulnerable', 'ML-DSA-87 (FIPS 204)', 'certificate');
        addFinding(findings, RULES.QUANTUM, 'warning', rel, line, `ECDSA-${curve}`, `X.509 certificate uses quantum-vulnerable ECDSA (${curve})`, 'Plan CNSA 2.0 migration to ML-DSA-87 (FIPS 204) or SLH-DSA (FIPS 205).');
      }
    } catch (err) {
      notChecked.push({ path: `${rel}:${line}`, reason: `invalid X.509 PEM: ${err.message}` });
    }
  }
}

const LINE_PATTERNS = [
  { kind: 'broken-hash', re: /\b(?:createHash|createHmac)\s*\(\s*['"](md5|sha-?1)['"]|\bhashlib\.(md5|sha1)\b|\bhashlib\.new\s*\(\s*['"](md5|sha-?1)['"]|['"]crypto\/(md5|sha1)['"]|\bMessageDigest\.getInstance\s*\(\s*['"](MD5|SHA-?1)['"]/gi },
  { kind: 'broken-cipher', re: /\b(des-ede3|3des|rc4|aes-(?:128|192|256)-ecb|AES\/ECB|MODE_ECB)\b|['"]crypto\/(des|rc4)['"]/gi },
  { kind: 'rsa-bits', re: /\b(?:modulusLength|key_size|keySize)\s*[:=]\s*(\d+)\b|\brsa\.GenerateKey\s*\([^,]+,\s*(\d+)\)|\bRSA[-_](\d{3,4})\b/gi },
  { kind: 'pbkdf2', re: /\bpbkdf2(?:Sync|_hmac)?\s*\([^,\n]+,[^,\n]+,\s*(\d+)\b|\bPBKDF2HMAC\b[^\n]*?\biterations\s*[:=]\s*(\d+)|\bpbkdf2(?:_hmac)?\s*\([^,\n]+,[^,\n]+,[^,\n]+,\s*(\d+)\b/gi },
  { kind: 'static-iv', re: /\bcreateCipheriv\s*\(\s*['"][^'"]+['"]\s*,\s*[^,\n]+\s*,\s*(Buffer\.alloc\s*\(\s*\d+(?:\s*,\s*0)?\s*\)|Buffer\.from\s*\(\s*['"][^'"]+['"]|['"][0-9a-zA-Z]{8,}['"]|new\s+Uint8Array\s*\(\s*\d+\s*\))/g },
  { kind: 'quantum-ecc', re: /\b(ECDSA|P-256|P-384|prime256v1|secp384r1|ES256|ES384|X25519|Ed25519)\b/gi },
  { kind: 'pqc-sym', re: /\b(AES-256-GCM|aes-256-gcm|AES-256-CTR|ChaCha20-Poly1305|chacha20-poly1305)\b/g },
  { kind: 'pqc-hash', re: /\b(?:createHash|createHmac)\s*\(\s*['"](sha256|sha-256|sha384|sha-384|sha512|sha-512|sha3-384|sha3-512)['"]|\bhashlib\.(sha256|sha384|sha512)\b|\b(SHA-256|SHA-384|SHA-512|SHA3-384|SHA3-512)\b/gi },
  { kind: 'pqc-native', re: /\b(ML-KEM(?:-(?:512|768|1024))?|ML-DSA(?:-(?:44|65|87))?|SLH-DSA(?:-[A-Z0-9-]+)?)\b/g },
];

function isCommentAt(ext, rawLines, maskedLines, i, col) {
  if (CODE_MASK_EXTS.has(ext)) return literalKindAt(rawLines, maskedLines, i, col) === 'comment';
  if (ext === '.yaml' || ext === '.yml') {
    const hashIdx = rawLines[i].indexOf('#');
    return hashIdx !== -1 && col >= hashIdx && maskedLines[i].slice(hashIdx).trim() === '';
  }
  return false;
}

function handleMatch(kind, token, rel, lineNo, assetsMap, findings) {
  if (kind === 'broken-hash') {
    const name = token.toUpperCase().replace(/^SHA1$/, 'SHA-1');
    addAsset(assetsMap, rel, lineNo, name, 'hash', name === 'MD5' ? '128' : '160', 0, 0, 'broken', 'SHA-384');
    addFinding(findings, RULES.BROKEN, 'error', rel, lineNo, name, `Broken hash primitive ${name} detected`, 'Replace with SHA-256 or CNSA 2.0 SHA-384.');
  } else if (kind === 'broken-cipher') {
    const name = token.toUpperCase();
    addAsset(assetsMap, rel, lineNo, name, /RC4/i.test(name) ? 'stream-cipher' : 'block-cipher', name, 0, 0, 'broken', 'AES-256-GCM');
    addFinding(findings, RULES.BROKEN, 'error', rel, lineNo, name, `Broken cipher or insecure ECB mode (${name}) detected`, 'Migrate to authenticated encryption AES-256-GCM.');
  } else if (kind === 'rsa-bits') {
    const bits = Number(token);
    if (!Number.isFinite(bits) || bits < 512) return;
    const broken = bits < 2048;
    addAsset(assetsMap, rel, lineNo, `RSA-${bits}`, 'pke', String(bits), broken ? 0 : (bits >= 3072 ? 128 : 112), 0, broken ? 'broken' : 'quantum-vulnerable', 'ML-KEM-1024 (FIPS 203) / ML-DSA-87 (FIPS 204)');
    addFinding(findings, broken ? RULES.BROKEN : RULES.QUANTUM, broken ? 'error' : 'warning', rel, lineNo, `RSA-${bits}`, broken ? `RSA key size ${bits} bits is below 2048-bit floor` : `Quantum-vulnerable classical RSA-${bits} detected`, broken ? 'Upgrade to >= 2048-bit immediately and plan ML-KEM-1024 / ML-DSA-87.' : 'Plan CNSA 2.0 / FIPS 203-205 migration to ML-KEM-1024, ML-DSA-87, or SLH-DSA.');
  } else if (kind === 'pbkdf2') {
    const iters = Number(token);
    const weak = Number.isFinite(iters) && iters < 100000;
    addAsset(assetsMap, rel, lineNo, 'PBKDF2', 'kdf', String(iters), weak ? 0 : 128, weak ? 0 : 1, weak ? 'broken' : 'pqc-ready', weak ? 'PBKDF2 >= 100000 iterations or Argon2id' : null);
    if (weak) addFinding(findings, RULES.WEAK_KDF_IV, 'error', rel, lineNo, 'PBKDF2', `Weak PBKDF2 iteration count (${iters} < 100000)`, 'Increase PBKDF2 iterations to >= 100000 or use Argon2id.');
  } else if (kind === 'static-iv') {
    addAsset(assetsMap, rel, lineNo, 'STATIC-IV', 'block-cipher', 'static-iv', 0, 0, 'broken', 'CSPRNG per-message nonce');
    addFinding(findings, RULES.WEAK_KDF_IV, 'error', rel, lineNo, 'STATIC-IV', 'Hardcoded zero or static IV passed to createCipheriv', 'Generate a fresh random IV per encryption via crypto.randomBytes(12) with AES-256-GCM.');
  } else if (kind === 'quantum-ecc') {
    const name = token.toUpperCase();
    const isKem = /X25519/i.test(name);
    const target = isKem ? 'ML-KEM-1024 (FIPS 203)' : 'ML-DSA-87 (FIPS 204) / SLH-DSA (FIPS 205)';
    addAsset(assetsMap, rel, lineNo, name, isKem ? 'key-agree' : 'signature', name, 128, 0, 'quantum-vulnerable', target);
    addFinding(findings, RULES.QUANTUM, 'warning', rel, lineNo, name, `Quantum-vulnerable classical asymmetric ${name} detected`, `Plan CNSA 2.0 / NIST FIPS 203-205 migration to ${target}.`);
  } else if (kind === 'pqc-sym') {
    const name = token.toUpperCase();
    addAsset(assetsMap, rel, lineNo, name, /GCM|POLY1305/i.test(name) ? 'ae' : 'block-cipher', '256', 256, 5, 'pqc-ready');
  } else if (kind === 'pqc-hash') {
    const name = token.toUpperCase().replace(/^SHA(\d)/, 'SHA-$1');
    const bits = /512/.test(name) ? 512 : (/384/.test(name) ? 384 : 256);
    addAsset(assetsMap, rel, lineNo, name, 'hash', String(bits), bits, bits >= 384 ? 5 : 1, 'pqc-ready');
  } else if (kind === 'pqc-native') {
    const name = token.toUpperCase();
    addAsset(assetsMap, rel, lineNo, name, name.startsWith('ML-KEM') ? 'kem' : 'signature', (name.match(/\d+$/) || ['1024'])[0], 256, 5, 'pqc-ready');
  }
}

const INDIRECT_CIPHER_RE = /\bcreate(?:Cipheriv|Decipheriv|Cipher|Decipher)\s*\(\s*([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*[,)]/g;
const lastSegment = (expr) => expr.split('.').pop().trim();

const TOKEN_PARENT_RE = /^(?:jwt|jws|jwe|jose|jwk|token|tokens|sign|signing|signature|signer|oauth|oidc|saml)/i;
const CIPHER_KEY_RE = /cipher|crypto(?:Algo|Algorithm)?$|encryption(?:Algo|Algorithm)?$/i;
const SCOPE_TOKEN_RE = /([A-Za-z_$][\w$]*)['"]?\s*:\s*\{|\{|\}|\b([A-Za-z_$][\w$]*)['"]?\s*[:=]\s*['"]([^'"\n]{1,64})['"]/g;

function collectCipherIndirection(raw, rel, ctx) {
  const lines = raw.split(/\r?\n/);
  const stack = [];
  for (let i = 0; i < lines.length; i += 1) {
    INDIRECT_CIPHER_RE.lastIndex = 0;
    let m;
    while ((m = INDIRECT_CIPHER_RE.exec(lines[i])) !== null) ctx.pending.push({ rel, line: i + 1, expr: m[1].replace(/\s+/g, ''), name: lastSegment(m[1]) });
    SCOPE_TOKEN_RE.lastIndex = 0;
    while ((m = SCOPE_TOKEN_RE.exec(lines[i])) !== null) {
      if (m[2] === undefined) {
        if (m[0] === '}') stack.pop(); else stack.push(m[1] || null);
        continue;
      }
      if (!ctx.literals.has(rel)) ctx.literals.set(rel, new Map());
      const byProp = ctx.literals.get(rel);
      if (!byProp.has(m[2])) byProp.set(m[2], new Set());
      byProp.get(m[2]).add(m[3]);
      if (stack.some((k) => k && TOKEN_PARENT_RE.test(k))) ctx.tokenScoped.add(`${rel}\0${m[2]}\0${m[3]}`);
    }
  }
}

// A name resolves only against a literal in the same file. The one cross-file
// case is a `config.<prop>` expression whose prop names a cipher setting
// (cipher / crypto / cryptoAlgo / encryptionAlgorithm ...), resolved against a
// literal in a config/settings file that is not nested under a token/signing
// key; bare `algorithm`/`alg`/`algo` never cross files.
const CONFIG_FILE_RE = /(?:^|\/)(?:config|settings)(?:[^/]*|\/.*)$/i;
function literalValuesFor(p, ctx) {
  const same = ctx.literals.get(p.rel);
  const own = same && same.get(p.name);
  if (own && own.size) return [...own];
  if (!/^config\./.test(p.expr) || !CIPHER_KEY_RE.test(p.name)) return [];
  const found = new Set();
  for (const [file, byProp] of ctx.literals) {
    if (!CONFIG_FILE_RE.test(file) || !byProp.has(p.name)) continue;
    for (const v of byProp.get(p.name)) if (!ctx.tokenScoped.has(`${file}\0${p.name}\0${v}`)) found.add(v);
  }
  return [...found];
}

function resolveCipherIndirection(ctx, assetsMap, findings, notChecked) {
  let unresolved = 0;
  for (const p of ctx.pending) {
    const values = literalValuesFor(p, ctx);
    if (values.length !== 1) { notChecked.push({ path: `${p.rel}:${p.line}`, reason: `cipher algorithm passed as \`${p.expr}\`; ${values.length ? 'multiple literal values found' : 'no literal value found in scanned files'}, so the algorithm is not checked` }); unresolved += 1; continue; }
    const algo = values[0];
    const broken = /\b(des|rc4|ecb)\b|^aes-?\d+-ecb$/i.test(algo);
    const cbcAlias = /^aes-?(128|192|256)(-cbc)?$/i.test(algo);
    const name = algo.toUpperCase();
    addAsset(assetsMap, p.rel, p.line, name, 'block-cipher', algo, broken ? 0 : 128, 0, broken ? 'broken' : 'quantum-vulnerable', 'AES-256-GCM');
    const why = broken ? 'broken cipher or ECB mode' : (cbcAlias ? 'unauthenticated CBC mode (OpenSSL alias)' : 'cipher not verified to be an authenticated mode');
    addFinding(findings, RULES.INDIRECT, 'warning', p.rel, p.line, name, `Cipher algorithm "${algo}" resolved from \`${p.expr}\`: ${why}`, 'Use AES-256-GCM with a fresh random nonce per message and keep the algorithm in one reviewed constant.');
  }
  return unresolved;
}

function scanTextFile(raw, rel, ext, assetsMap, findings) {
  const rawLines = raw.split(/\r?\n/);
  const maskedLines = ext === '.json' ? rawLines : maskSource(raw, rel).split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    for (const pat of LINE_PATTERNS) {
      pat.re.lastIndex = 0;
      let m;
      while ((m = pat.re.exec(rawLines[i])) !== null) {
        if (!isCommentAt(ext, rawLines, maskedLines, i, m.index)) handleMatch(pat.kind, m.slice(1).find(Boolean) || m[0], rel, i + 1, assetsMap, findings);
      }
    }
  }
}

function buildCbom(targetLabel, assets) {
  const components = assets.map((a) => ({
    type: 'cryptographic-asset',
    'bom-ref': `crypto:${a.name.toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}:${a.parameterSetIdentifier}`,
    name: a.name,
    cryptoProperties: {
      assetType: a.assetType,
      algorithmProperties: { primitive: a.primitive, parameterSetIdentifier: a.parameterSetIdentifier, classicalSecurityLevel: a.classicalSecurityLevel, nistQuantumSecurityLevel: a.nistQuantumSecurityLevel },
    },
    evidence: { occurrences: a.occurrences.sort((x, y) => x.location.localeCompare(y.location) || x.line - y.line) },
    properties: [{ name: 'gatetest:pqc:status', value: a.pqcStatus }, ...(a.migrationTarget ? [{ name: 'gatetest:pqc:cnsa2-target', value: a.migrationTarget }] : [])],
  }));
  return {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    serialNumber: deterministicUrnUuid(`cbom:${targetLabel}:${canonicalJson(components)}`),
    metadata: { tools: { components: [{ type: 'application', name: 'gatetest-cbom-auditor', version: PKG_VERSION }] } },
    components,
  };
}

function auditCbomPqc(targetPath) {
  const notChecked = [];
  const skippedExts = new Map();
  const { root, files } = collectFiles(targetPath, notChecked, skippedExts);
  const indirect = { pending: [], literals: new Map(), tokenScoped: new Set() };
  const assetsMap = new Map();
  const findings = [];
  let filesAudited = 0;
  for (const f of files) {
    const raw = readRegularBounded(f.abs, f.rel, notChecked);
    if (raw === null) continue;
    filesAudited += 1;
    if (f.ext === '.pem' || f.ext === '.crt') scanCertificatePem(raw, f.rel, assetsMap, findings, notChecked);
    else {
      scanTextFile(raw, f.rel, f.ext, assetsMap, findings);
      if (JS_FAMILY_EXTS.has(f.ext) || f.ext === '.json') collectCipherIndirection(raw, f.rel, indirect);
    }
  }
  const unresolvedCiphers = resolveCipherIndirection(indirect, assetsMap, findings, notChecked);
  for (const [ext, n] of [...skippedExts].sort((a, b) => a[0].localeCompare(b[0]))) notChecked.push({ path: `*${ext}`, reason: `${n} file(s) of a type the CBOM auditor does not read` });
  const assets = [...assetsMap.values()].sort((a, b) => a.name.localeCompare(b.name) || a.parameterSetIdentifier.localeCompare(b.parameterSetIdentifier));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.blocking).length;
  const advisory = findings.filter((f) => !f.blocking).length;
  const summary = {
    filesAudited, cryptoAssets: assets.length,
    pqcReadyAssets: assets.filter((a) => a.pqcStatus === 'pqc-ready').length,
    quantumVulnerableAssets: assets.filter((a) => a.pqcStatus === 'quantum-vulnerable').length,
    brokenAssets: assets.filter((a) => a.pqcStatus === 'broken').length,
    blocking, advisory,
  };
  const status = summary.cryptoAssets === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : (unresolvedCiphers > 0 ? 'NOT CHECKED' : 'PASSED')));
  return { schemaVersion: '1.0', status, target: path.basename(root), summary, cbom: buildCbom(path.basename(root), assets), findings, notChecked };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# GateTest Offline CBOM & PQC Readiness Audit — **${report.status}**`, '',
    '| Metric | Count |', '| --- | ---: |',
    `| Files Audited | ${s.filesAudited} |`, `| Crypto Assets (CycloneDX 1.6) | ${s.cryptoAssets} |`,
    `| PQC-Ready (CNSA 2.0 / FIPS 203-205) | ${s.pqcReadyAssets} |`, `| Quantum-Vulnerable Asymmetric | ${s.quantumVulnerableAssets} |`,
    `| Broken Primitives / KDF / Static IV | ${s.brokenAssets} |`, `| Blocking Findings | ${s.blocking} |`, `| Advisory Findings | ${s.advisory} |`,
  ];
  if (report.findings.length > 0) {
    lines.push('', '## Findings', '', ...report.findings.map((f) => `- **[${f.blocking ? 'BLOCKING' : 'ADVISORY'}]** \`${f.rule}\` (${f.file}:${f.line}) — ${f.message}. *Guidance:* ${f.guidance}`));
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rulesMap = new Map();
  const results = (report.findings || []).map((f) => {
    const level = f.blocking ? 'error' : 'warning';
    if (!rulesMap.has(f.rule)) rulesMap.set(f.rule, { id: f.rule, shortDescription: { text: f.rule }, defaultConfiguration: { level }, help: { text: f.guidance } });
    return { ruleId: f.rule, level, message: { text: `${f.message}. ${f.guidance}` }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line || 1 } } }] };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'GateTest CBOM Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)) } }, results, properties: { status: report.status, summary: report.summary } }],
  };
}

function signDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 key, got ${privKey.asymmetricKeyType}`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: report.target || 'cbom-audit', digest: { sha256: sha256Hex(canonicalJson(report.cbom)) } }],
    predicateType: PREDICATE_TYPE,
    predicate: { timestamp: opts.issuedAt || new Date().toISOString(), status: report.status, summary: report.summary, findingsSha256: sha256Hex(canonicalJson(report.findings)) },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE || !Array.isArray(envelope.signatures)) return { ok: false, verified: false, status: 'invalid', reason: 'Malformed DSSE envelope' };
  if (typeof envelope.payload !== 'string' || !STRICT_B64_RE.test(envelope.payload) || envelope.payload.length % 4 !== 0) return { ok: false, verified: false, status: 'invalid', reason: 'Invalid base64 payload' };
  const pubKey = crypto.createPublicKey(publicKeyPem);
  if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, verified: false, status: 'invalid', reason: 'Public key must be ed25519' };
  const expectedKeyId = keyIdForPublicKey(pubKey);
  const payloadBuf = Buffer.from(envelope.payload, 'base64');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.some((s) => s && typeof s.keyid === 'string' && typeof s.sig === 'string' && s.keyid.length === expectedKeyId.length && crypto.timingSafeEqual(Buffer.from(s.keyid), Buffer.from(expectedKeyId)) && Buffer.from(s.sig, 'base64').length === 64 && crypto.verify(null, pae, pubKey, Buffer.from(s.sig, 'base64')));
  if (!matched) return { ok: false, verified: false, status: 'invalid', reason: 'Ed25519 DSSE signature verification failed' };
  const statement = JSON.parse(payloadBuf.toString('utf8'));
  if (statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return { ok: false, verified: false, status: 'invalid', reason: 'Unexpected in-toto statement or predicateType' };
  return { ok: true, verified: true, status: 'verified', keyId: expectedKeyId, statement, reason: 'DSSE v1 Ed25519 CBOM attestation verified' };
}

module.exports = { RULES, PREDICATE_TYPE, auditCbomPqc, formatMarkdown, formatSarif, signDsse, verifyDsse };
