'use strict';

/**
 * Report provenance — what produced this report, over what, and a way to
 * prove it has not been edited since.
 *
 * The Fifty, move 21. An enterprise auditor's first questions about a scan
 * report are not about the findings: which engine version, which modules
 * actually ran, what was skipped or deferred, what was suppressed, and can
 * the file be trusted as-is. Until 2026-09-05 the JSON report answered
 * "version" and nothing else.
 *
 * Two parts, both derived, neither typed:
 *   provenance — engine, runtime, module coverage, gate settings, and a
 *                SHA-256 digest of the canonical finding set (the same
 *                fingerprint the determinism gate uses, so "same digest"
 *                means "same findings").
 *   signature  — Ed25519 (preferred, offline public-key verification via
 *                GATETEST_REPORT_SIGNING_PRIVATE_KEY) or HMAC-SHA256
 *                (backward-compatible via GATETEST_REPORT_SIGNING_KEY) over
 *                the canonical provenance + digest. Absent a key the report
 *                says so, rather than carrying a decorative field.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PKG_VERSION = require('../../package.json').version;
const { provenanceLine: ruleStandingLine } = require('./rule-standing');
const { canonicalJson, sha256Hex: sha256, safeHexEqual, decodeStrictBase64, keyIdForPublicKey } = require('./dsse-envelope');

/**
 * The canonical identity of every failing check in a run — order-independent
 * and free of anything allowed to differ between two runs of the same tree
 * (timestamps, durations). Shared with scripts/determinism-check.js.
 * @param {Array<{module:string, checks?:Array}>} results
 * @returns {string[]}
 */
function fingerprintFindings(results) {
  const out = [];
  for (const m of results || []) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.checks)) continue;
    for (const c of m.checks) {
      if (!c || c.passed) continue;
      out.push([
        m.module,
        c.name,
        c.file || '',
        c.line || '',
        c.severity || '',
        typeof c.confidence === 'number' ? c.confidence.toFixed(4) : '',
        c.suppressed ? 'suppressed' : '',
        String(c.message || '').slice(0, 200),
      ].join('|'));
    }
  }
  return out.sort();
}

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const GIT_REF_RE = /^refs\/[A-Za-z0-9._/-]+$/;
const pathPrefix = (d) => (d.endsWith(path.sep) ? d : d + path.sep);

function readSafeFile(filePath, rootReal, maxBytes) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    const real = fs.realpathSync(filePath);
    return real.startsWith(pathPrefix(rootReal)) ? fs.readFileSync(real, 'utf8') : null;
  } catch { return null; } // error-ok — missing, symlinked, oversized, or outside root
}
function safeRealDir(p) { const s = fs.lstatSync(p); return !s.isSymbolicLink() && s.isDirectory() ? fs.realpathSync(p) : null; }

/** Read HEAD commit SHA from a scanned repo's .git directory without spawning git; never throws. */
function readGitHeadSha(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string') return null;
  try {
    const rootReal = fs.realpathSync(projectRoot);
    const gitPath = path.join(rootReal, '.git');
    const st = fs.lstatSync(gitPath);
    if (st.isSymbolicLink()) return null;
    let gitReal = null;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readSafeFile(gitPath, rootReal, 4096) || '');
      gitReal = m ? safeRealDir(path.resolve(rootReal, m[1].trim())) : null;
    } else if (st.isDirectory()) {
      const real = fs.realpathSync(gitPath);
      gitReal = real.startsWith(pathPrefix(rootReal)) ? real : null;
    }
    if (!gitReal) return null;
    const commonRaw = readSafeFile(path.join(gitReal, 'commondir'), gitReal, 4096);
    const commonReal = commonRaw && commonRaw.trim() ? safeRealDir(path.resolve(gitReal, commonRaw.trim())) : gitReal;
    if (!commonReal) return null;
    const head = (readSafeFile(path.join(gitReal, 'HEAD'), gitReal, 4096) || '').trim();
    if (!head) return null;
    if (GIT_SHA_RE.test(head)) return head.toLowerCase();
    const refMatch = /^ref:\s*(\S+)$/.exec(head);
    if (!refMatch || !GIT_REF_RE.test(refMatch[1]) || refMatch[1].includes('..')) return null;
    for (const base of [gitReal, commonReal]) {
      const loose = path.resolve(base, refMatch[1]);
      if (!loose.startsWith(pathPrefix(base))) continue;
      const raw = readSafeFile(loose, base, 4096);
      if (raw !== null) { const sha = raw.trim(); return GIT_SHA_RE.test(sha) ? sha.toLowerCase() : null; }
    }
    const packed = readSafeFile(path.join(commonReal, 'packed-refs'), commonReal, 4 * 1024 * 1024);
    if (packed !== null) {
      for (const line of packed.split(/\r?\n/)) {
        if (!line || line[0] === '#' || line[0] === '^') continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refMatch[1] && GIT_SHA_RE.test(sha)) return sha.toLowerCase();
      }
    }
    return null;
  } catch { return null; } // error-ok — non-git or unreadable .git: scanned repo commit unknown
}

/** `{present, sha256}` for a file that may not exist; never throws. */
function fileDigest(p) {
  if (!fs.existsSync(p)) return { present: false, sha256: null };
  try { return { present: true, sha256: sha256(fs.readFileSync(p, 'utf8')) }; } catch { return { present: true, sha256: null }; } // error-ok — unreadable: present, digest unknown
}

const LEGACY_WARNING = 'legacy pack: changeDetection, notChecked and notAssessed are not covered by the signature';

/**
 * The one definition of an evidence pack's shape (Doctrine 4): the fields that
 * carry a claim (all under the signature) per `gatetest.kind`. A pack may carry
 * no other top-level key than these plus results, provenance and signature.
 */
const PACK_KINDS = Object.freeze({
  'pci-evidence': Object.freeze(['gatetest', 'framework', 'inventory', 'changeDetection', 'notChecked', 'notAssessed']),
  'cra-evidence': Object.freeze(['gatetest', 'framework', 'sbom', 'vulnerabilityHandlingLog', 'notChecked', 'notAssessed']),
  'eaa-evidence': Object.freeze(['gatetest', 'framework', 'accessibility', 'statement', 'notChecked', 'notAssessed']),
  'compliance-evidence': Object.freeze(['gatetest', 'frameworks', 'totals', 'attribution']),
});
const REPORT_CLAIM_FIELDS = Object.freeze([
  'schemaVersion', 'gatetest', 'summary', 'failures', 'findings', 'findingSummary', 'overrides', 'flaky', 'deprecated',
]);
const PACK_ENVELOPE = Object.freeze(['results', 'provenance', 'signature']);

/** Digest of one claim field; presence is hashed, so null and deleted differ. */
function claimDigest(report, field) {
  const present = !!report && Object.prototype.hasOwnProperty.call(report, field) && report[field] !== undefined;
  return sha256(canonicalJson({ present, value: present ? report[field] : null }));
}

/**
 * The map {field: sha256} that goes under the signature: every field of an
 * evidence pack that carries a claim. verifyReport recomputes each one.
 */
function packClaimDigests(report, fields) {
  const out = {};
  for (const f of fields) out[f] = claimDigest(report, f);
  return out;
}

function verifyReportClaims(report, claims) {
  const bad = Object.keys(claims).filter((f) => claimDigest(report, f) !== claims[f]);
  if (bad.length) return { ok: false, reason: `report field(s) do not match the signed digest — edited after signing: ${bad.join(', ')}` };
  const missing = REPORT_CLAIM_FIELDS.filter((f) => !Object.prototype.hasOwnProperty.call(claims, f));
  if (missing.length) return { ok: false, reason: `signed report claims do not cover required field(s): ${missing.join(', ')}` };
  const allowed = new Set([...REPORT_CLAIM_FIELDS, ...PACK_ENVELOPE]);
  const extra = Object.keys(report).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, reason: `report has unsigned top-level key(s) not written by the reporter: ${extra.join(', ')}` };
  return { ok: true, reason: 'signature, findings digest and report claims verified' };
}

function verifyPackClaims(report, claims) {
  const kind = report.gatetest && report.gatetest.kind;
  const bad = Object.keys(claims).filter((f) => claimDigest(report, f) !== claims[f]);
  if (bad.length) return { ok: false, reason: `evidence pack field(s) do not match the signed digest — edited after signing: ${bad.join(', ')}` };
  const required = PACK_KINDS[kind];
  if (!required) return { ok: false, reason: `evidence pack kind "${kind}" is not a known pack kind` };
  const missing = required.filter((f) => !Object.prototype.hasOwnProperty.call(claims, f));
  if (missing.length) return { ok: false, reason: `signed claims do not cover required field(s): ${missing.join(', ')}` };
  const allowed = new Set([...required, ...PACK_ENVELOPE]);
  const extra = Object.keys(report).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, reason: `evidence pack has unsigned top-level key(s) not written by the reporter: ${extra.join(', ')}` };
  return { ok: true, reason: `signature, findings digest and evidence-pack claims verified (${required.join(', ')})` };
}

/**
 * @param {object} summary        the runner's suite:end summary
 * @param {{projectRoot?:string, env?:NodeJS.ProcessEnv}} [opts]
 */
function buildProvenance(summary, opts = {}) {
  const env = opts.env || process.env;
  const results = Array.isArray(summary.results) ? summary.results : [];
  const ran = results.filter((r) => r && r.status !== 'skipped').map((r) => r.module);
  const skipped = results.filter((r) => r && r.status === 'skipped').map((r) => r.module);
  const deferred = (summary.deferred || []).map((d) => ({ module: d.module, reason: d.reason || null, runsIn: d.runsIn || null }));

  // The policy files, hashed: a report can be matched to the exact
  // .gatetest.json and .gatetestignore it was judged under, and two
  // reports that disagree can be told apart by policy rather than by
  // engine (the Fifty, move 26).
  const ignoreFile = opts.projectRoot ? fileDigest(path.join(opts.projectRoot, '.gatetestignore')) : null;
  const configFile = opts.projectRoot ? fileDigest(path.join(opts.projectRoot, '.gatetest.json')) : null;

  const fingerprints = fingerprintFindings(results);
  const rawRepoCommit = (summary.git && summary.git.commit) || summary.repoCommit || opts.repoCommit || readGitHeadSha(opts.projectRoot);
  const repoCommit = typeof rawRepoCommit === 'string' && GIT_SHA_RE.test(rawRepoCommit.trim()) ? rawRepoCommit.trim().toLowerCase() : null;
  const skippedNotChecked = Array.isArray(summary.skippedNotChecked) ? summary.skippedNotChecked.map((s) => (s && typeof s === 'object' ? { module: s.module || null, reason: s.reason || null } : String(s))) : [];
  const notCheckedModules = Array.isArray(summary.notCheckedModules) ? summary.notCheckedModules.map((m) => ({ module: m && m.module ? m.module : null, loadFailed: Boolean(m && m.loadFailed) })) : [];
  return {
    engine: {
      name: 'gatetest',
      version: PKG_VERSION,
      // A git checkout knows its commit; an npm install does not. Only a
      // value the build stamped is trustworthy, so it is env-only.
      commit: env.GATETEST_BUILD_COMMIT || env.GIT_COMMIT || null,
    },
    git: { commit: repoCommit },
    runtime: { node: process.version, platform: `${process.platform}-${process.arch}` },
    timestamp: summary.timestamp || null,
    gateStatus: summary.gateStatus || null,
    honesty: {
      enforcing: summary.reportOnly !== true,
      reportOnlyUntil: summary.reportOnlyUntil || null,
      nothingChecked: summary.nothingChecked === true,
      budgetLimited: summary.budgetLimited === true,
      interrupted: Boolean(summary.interrupted),
      trustMode: (summary.trust && summary.trust.mode) || null,
    },
    confidenceThreshold: typeof summary.confidenceThreshold === 'number' ? summary.confidenceThreshold : null,
    scope: {
      suite: typeof summary.suite === 'string' && summary.suite.trim() ? summary.suite.trim().toLowerCase() : null,
      diffOnly: summary.diffOnly === true,
      changedFiles: Array.isArray(summary.changedFiles) ? summary.changedFiles.length : null,
      baseline: summary.baseline || null,
      offline: summary.offline === true,
      paths: summary.pathFilter || null,
      coverage: summary.coverage || null,
    },
    modules: { ran, skipped, deferred, skippedNotChecked, notCheckedModules },
    // Files not read because they exceeded the size ceiling: part of what the
    // scan did NOT check, so part of what the signature covers.
    notChecked: Array.isArray(summary.notChecked) ? summary.notChecked.map((n) => ({ path: n.path, bytes: n.bytes, limitBytes: n.limitBytes })) : [],
    suppression: {
      ignoreFile,
      suppressedRules: summary.suppressedRules || null,
      ignoreWarnings: Array.isArray(summary.ignoreWarnings) ? summary.ignoreWarnings : [],
    },
    policy: { configFile, ignoreFile },
    // Which rule-standing ledger labelled the findings (ADR-021 Stage 0):
    // 'shadow' means the label is informational and decides nothing.
    ruleStanding: ruleStandingLine({
      enforce: Boolean(summary.standing && summary.standing.enforced),
      hosted: Boolean(summary.standing && summary.standing.hosted),
    }),
    findings: { count: fingerprints.length, sha256: sha256(fingerprints.join('\n')) },
  };
}

const PRIVATE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PUBLIC_PEM_RE = /-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/;

function isAsymmetricKeyInput(key) {
  if (key instanceof crypto.KeyObject && (key.type === 'private' || key.type === 'public')) return true;
  return typeof key === 'string' && key.includes('-----BEGIN');
}

function toEd25519PrivateKey(key) {
  if (key instanceof crypto.KeyObject) {
    if (key.type !== 'private') throw new Error(`expected private KeyObject, got ${key.type}`);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`expected ed25519 private key, got ${key.asymmetricKeyType}`);
    return key;
  }
  if (typeof key !== 'string' || !PRIVATE_PEM_RE.test(key)) {
    throw new Error('expected Ed25519 private key PEM');
  }
  const priv = crypto.createPrivateKey(key);
  if (priv.asymmetricKeyType !== 'ed25519') throw new Error(`expected ed25519 private key, got ${priv.asymmetricKeyType}`);
  return priv;
}

function toEd25519PublicKey(key) {
  if (key instanceof crypto.KeyObject) {
    if (key.type !== 'public') throw new Error(`expected public KeyObject, got ${key.type}`);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`expected ed25519 public key, got ${key.asymmetricKeyType}`);
    return key;
  }
  if (typeof key !== 'string' || PRIVATE_PEM_RE.test(key) || !PUBLIC_PEM_RE.test(key)) {
    throw new Error('expected Ed25519 public key PEM');
  }
  const pub = crypto.createPublicKey(key);
  if (pub.asymmetricKeyType !== 'ed25519') throw new Error(`expected ed25519 public key, got ${pub.asymmetricKeyType}`);
  return pub;
}

function signProvenanceHmac(provenance, key) {
  const canonical = canonicalJson(provenance);
  return {
    algorithm: 'HMAC-SHA256',
    keyId: sha256(key).slice(0, 12),
    signature: crypto.createHmac('sha256', key).update(canonical).digest('hex'),
  };
}

function signProvenanceEd25519(provenance, key) {
  const canonical = canonicalJson(provenance);
  const privKey = toEd25519PrivateKey(key);
  const pubKey = crypto.createPublicKey(privKey);
  return {
    algorithm: 'Ed25519',
    keyId: keyIdForPublicKey(pubKey),
    signature: crypto.sign(null, Buffer.from(canonical, 'utf8'), privKey).toString('base64'),
  };
}

/**
 * Ed25519 or HMAC-SHA256 over the canonical provenance. `keyId` lets a
 * verifier pick the right key without the signing key ever appearing in the report.
 * @param {object} provenance
 * @param {string|crypto.KeyObject} key
 */
function signProvenance(provenance, key) {
  if (isAsymmetricKeyInput(key)) return signProvenanceEd25519(provenance, key);
  return signProvenanceHmac(provenance, key);
}

/** Attach canonical reportClaims and Ed25519/HMAC-SHA256 signature to a report object without mutating it. */
function signReport(report, key) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('report must be an object');
  if (!report.provenance || typeof report.provenance !== 'object' || Array.isArray(report.provenance)) throw new Error('report missing provenance');
  if (isAsymmetricKeyInput(key)) {
    toEd25519PrivateKey(key);
  } else if (typeof key !== 'string' || key.length < MIN_SIGNING_KEY_LENGTH) {
    throw new Error(`signing key must be at least ${MIN_SIGNING_KEY_LENGTH} characters`);
  }
  const provenance = {
    ...report.provenance,
    artifacts: { ...(report.provenance.artifacts || {}), reportClaims: packClaimDigests(report, REPORT_CLAIM_FIELDS) },
  };
  return { ...report, provenance, signature: signProvenance(provenance, key) };
}

/** The shortest signing key accepted; a shorter one yields an unsigned report. */
const MIN_SIGNING_KEY_LENGTH = 16;
let warnedShortKey = false;
let warnedBadPrivKey = false;

/** Why `key` cannot sign, or null when it can (also used by verify-report). */
function signingKeyProblem(key) {
  if (typeof key === 'string' && key.length > 0 && key.length < MIN_SIGNING_KEY_LENGTH) {
    return `signing key is too short (${key.length} characters; the minimum is ${MIN_SIGNING_KEY_LENGTH})`;
  }
  return null;
}

// A key that is set but too short used to produce an unsigned report with no
// word said at scan time. Once per process, on stderr.
function warnShortKey(key) {
  const problem = signingKeyProblem(key);
  if (!problem || warnedShortKey) return;
  warnedShortKey = true;
  process.stderr.write(`[GateTest] Warning: GATETEST_REPORT_SIGNING_KEY is set but the ${problem}; this report is UNSIGNED.\n`);
}

function warnBadPrivateKey(envName, err) {
  if (warnedBadPrivKey) return;
  warnedBadPrivKey = true;
  process.stderr.write(`[GateTest] Warning: ${envName} is invalid (${err.message}); this report is UNSIGNED.\n`);
}

/**
 * Sign when a key is present; otherwise say plainly that the report is
 * unsigned and why. Prefers Ed25519 via GATETEST_REPORT_SIGNING_PRIVATE_KEY.
 */
function signatureFor(provenance, env = process.env) {
  const privPem = env.GATETEST_REPORT_SIGNING_PRIVATE_KEY;
  if (typeof privPem === 'string' && privPem.trim().length > 0) {
    try {
      return signProvenanceEd25519(provenance, privPem);
    } catch (err) {
      warnBadPrivateKey('GATETEST_REPORT_SIGNING_PRIVATE_KEY', err);
      return { algorithm: null, keyId: null, signature: null, unsigned: `GATETEST_REPORT_SIGNING_PRIVATE_KEY invalid (${err.message})` };
    }
  }
  const key = env.GATETEST_REPORT_SIGNING_KEY;
  if (typeof key === 'string' && key.includes('-----BEGIN')) {
    try {
      return signProvenanceEd25519(provenance, key);
    } catch (err) {
      warnBadPrivateKey('GATETEST_REPORT_SIGNING_KEY', err);
      return { algorithm: null, keyId: null, signature: null, unsigned: `GATETEST_REPORT_SIGNING_KEY invalid (${err.message})` };
    }
  }
  if (typeof key === 'string' && key.length >= MIN_SIGNING_KEY_LENGTH) return signProvenanceHmac(provenance, key);
  warnShortKey(key);
  return {
    algorithm: null,
    keyId: null,
    signature: null,
    unsigned: 'GATETEST_REPORT_SIGNING_KEY not set (or shorter than 16 characters)',
  };
}

/**
 * Verify a report: the signature (Ed25519 public key or legacy HMAC-SHA256
 * secret) must match the provenance under `key`, and the provenance's findings
 * digest must match the findings actually in the file.
 * @param {object} report  a parsed gatetest-report JSON
 * @param {string|crypto.KeyObject} key
 * @param {{publicKeyOnly?:boolean, hmacOnly?:boolean}} [opts]
 * @returns {{ok:boolean, reason:string}}
 */
function verifyReport(report, key, opts = {}) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return { ok: false, reason: 'report is not an object' };
  if (!report.provenance || typeof report.provenance !== 'object' || Array.isArray(report.provenance)) return { ok: false, reason: 'report has no provenance block' };
  if (!report.signature || typeof report.signature !== 'object' || !report.signature.signature) return { ok: false, reason: 'report is unsigned' };
  const alg = report.signature.algorithm || 'HMAC-SHA256';
  if (alg === 'Ed25519') {
    if (opts.hmacOnly === true) return { ok: false, reason: 'report is signed with Ed25519; verify with --public-key <pub.pem>' };
    let pubKey;
    try {
      pubKey = toEd25519PublicKey(key);
    } catch (err) {
      return { ok: false, reason: `invalid Ed25519 public key: ${err.message}` };
    }
    const expectedKeyId = keyIdForPublicKey(pubKey);
    if (!safeHexEqual(expectedKeyId, report.signature.keyId)) {
      return { ok: false, reason: `signed with a different key (keyId ${report.signature.keyId})` };
    }
    const sigBuf = decodeStrictBase64(report.signature.signature);
    if (!sigBuf || sigBuf.length !== 64) {
      return { ok: false, reason: 'signature does not match the provenance — malformed Ed25519 signature' };
    }
    const valid = crypto.verify(null, Buffer.from(canonicalJson(report.provenance), 'utf8'), pubKey, sigBuf);
    if (!valid) return { ok: false, reason: 'signature does not match the provenance — the provenance block was edited' };
  } else if (alg === 'HMAC-SHA256') {
    if (opts.publicKeyOnly === true || (key instanceof crypto.KeyObject && key.type === 'public') || (typeof key === 'string' && PUBLIC_PEM_RE.test(key))) {
      return { ok: false, reason: 'report is signed with HMAC-SHA256, not Ed25519; refusing to verify HMAC with a public key' };
    }
    if (isAsymmetricKeyInput(key)) {
      return { ok: false, reason: 'report is signed with HMAC-SHA256, not Ed25519; refusing to verify HMAC with an asymmetric/PEM key' };
    }
    if (typeof key !== 'string' || !key) {
      return { ok: false, reason: 'HMAC-SHA256 verification requires a shared secret key string' };
    }
    const expected = signProvenanceHmac(report.provenance, key);
    if (expected.keyId !== report.signature.keyId) return { ok: false, reason: `signed with a different key (keyId ${report.signature.keyId})` };
    if (!safeHexEqual(expected.signature, report.signature.signature)) return { ok: false, reason: 'signature does not match the provenance — the provenance block was edited' };
  } else {
    return { ok: false, reason: `unsupported signature algorithm (${report.signature.algorithm})` };
  }
  if (report.provenance.gateStatus !== undefined && (!report.gatetest || report.gatetest.gateStatus !== report.provenance.gateStatus)) return { ok: false, reason: `gate status in the report (${report.gatetest && report.gatetest.gateStatus}) does not match the signed provenance (${report.provenance.gateStatus}) — the status was edited` };
  if (!report.provenance.findings || typeof report.provenance.findings !== 'object' || typeof report.provenance.findings.sha256 !== 'string') return { ok: false, reason: 'provenance is missing a valid findings digest' };
  if (report.results !== undefined) {
    if (!Array.isArray(report.results)) return { ok: false, reason: 'report results must be an array' };
    if (report.results.some((m) => !m || typeof m !== 'object' || Array.isArray(m) || (Object.getPrototypeOf(m) !== Object.prototype && Object.getPrototypeOf(m) !== null) || (m.checks !== undefined && !Array.isArray(m.checks)))) return { ok: false, reason: 'report results entries must be objects with array checks' };
  }
  const digest = sha256(fingerprintFindings(report.results).join('\n'));
  if (digest !== report.provenance.findings.sha256) return { ok: false, reason: 'findings digest does not match the results — the findings were edited' };
  const art = report.provenance.artifacts;
  if (art && art.packClaims) return verifyPackClaims(report, art.packClaims);
  if (art && art.reportClaims) return verifyReportClaims(report, art.reportClaims);
  // Legacy packs (before packClaims) signed only the SBOM or the PCI inventory.
  // They still verify, but the reason says what the signature does not cover.
  if (art && art.sbomSha256) {
    const doc = report.sbom && report.sbom.document;
    if (!doc || sha256(canonicalJson(doc)) !== art.sbomSha256) return { ok: false, reason: 'SBOM does not match the signed digest — the SBOM was edited' };
    return { ok: true, reason: `signature, findings digest and SBOM digest verified; ${LEGACY_WARNING}` };
  }
  if (art && art.pciInventorySha256) {
    if (!report.inventory || sha256(canonicalJson(report.inventory)) !== art.pciInventorySha256) return { ok: false, reason: 'PCI inventory does not match the signed digest — the inventory was edited' };
    return { ok: true, reason: `signature, findings digest and PCI inventory digest verified; ${LEGACY_WARNING}` };
  }
  return { ok: true, reason: 'signature and findings digest verified' };
}

module.exports = {
  MIN_SIGNING_KEY_LENGTH,
  signingKeyProblem, fingerprintFindings, readGitHeadSha, buildProvenance, signProvenance, signProvenanceEd25519, signReport, signatureFor, verifyReport, canonicalJson, packClaimDigests, PACK_KINDS, REPORT_CLAIM_FIELDS };
