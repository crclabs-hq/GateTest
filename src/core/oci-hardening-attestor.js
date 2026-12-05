'use strict';

/**
 * Offline OCI / Dockerfile / Docker Compose Hardening & Provenance Attestor.
 * Reuses `k8s-iac-prover`, `ast-dockerfile`, `walk-excludes`, `report-provenance`,
 * and `merge-attestation` for deterministic four-state verdicts and Ed25519 DSSE v1.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { parseDockerfileAst } = require('./ast-dockerfile');
const { scanDockerfile, scanK8sManifest } = require('./k8s-iac-prover');
const { classifyOciFileName, perDockerfileIgnoreName, testOnlyDockerfiles } = require('./oci-image-role');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const OCI_ATTESTATION_PREDICATE_TYPE = 'https://gatetest.io/attestations/oci-hardening-provenance/v1';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const OCI_RULES = Object.freeze({
  'oci:unpinned-base-image': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-829', cis: 'CIS-DOCKER-4.1' },
  'oci:root-runtime-user': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-250', cis: 'CIS-DOCKER-4.1' },
  'oci:compose-privileged-escape': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-250', cis: 'CIS-DOCKER-5.4' },
  'oci:remote-pipe-to-shell': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-829', cis: 'CIS-DOCKER-4.7' },
  'oci:missing-dockerignore': { standing: 'ADVISORY', severity: 'warning', cwe: 'CWE-200', cis: 'CIS-DOCKER-4.9' },
});
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const byAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isContainedInRoot = (root, target) => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

function readRegularFileNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: st.size, sha256: sha256(buf) };
  } catch (err) {
    const code = err && err.code ? err.code : 'read-error';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink-rejected' : code };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

const classifyOciFile = classifyOciFileName;

function makeOciFinding(ruleId, file, line, message, suggestion, extras = {}) {
  const meta = OCI_RULES[ruleId] || { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-250', cis: 'CIS-DOCKER-4.1' };
  return {
    ruleId, rule: ruleId, sourceRule: extras.sourceRule || ruleId,
    standing: extras.standing || meta.standing, severity: extras.severity || meta.severity,
    cwe: extras.cwe || meta.cwe, cis: extras.cis || meta.cis, file, line, message, suggestion,
  };
}

function isUnpinnedStageImage(image) {
  const img = String(image || '').trim();
  if (!img || img.toLowerCase() === 'scratch' || img.includes('$') || /@sha256:[0-9a-f]{16,}/i.test(img)) return false;
  const namePart = img.slice(img.lastIndexOf('/') + 1);
  const colonIdx = namePart.indexOf(':');
  if (colonIdx < 0) return 'missing tag or @sha256 digest';
  const tag = namePart.slice(colonIdx + 1).trim().toLowerCase();
  return !tag || tag === 'latest' ? 'uses mutable :latest tag without @sha256 digest' : false;
}

// The ignore file only matters when the Dockerfile copies the build context wholesale (`COPY . x`, `ADD ./ x`, `COPY * x`).
// A Dockerfile that copies only named files, or nothing, sends nothing a .dockerignore would have held back.
const isWholeContextSource = (src) => /^(?:\.\/?|\.\/\*|\*|\.\/\.)$/.test(String(src || '').trim());
function copiesWholeContext(ast) {
  return ast.instructions.some((inst) => (inst.type === 'COPY' || inst.type === 'ADD')
    && !(inst.flags || []).some((f) => f.name === 'from') && inst.args.slice(0, -1).some(isWholeContextSource));
}

function analyzeDockerfile(content, rel, hasSiblingDockerignore, composeTestOnly) {
  const findings = [];
  const seen = new Set();
  const add = (f) => { const k = `${f.ruleId}|${f.file}|${f.line}`; if (!seen.has(k)) { seen.add(k); findings.push(f); } };

  const scanned = scanDockerfile(content, rel, { composeTestOnly });
  for (const f of scanned.findings) {
    const ruleId = /curl\/wget/i.test(f.message) ? 'oci:remote-pipe-to-shell'
      : (/\bUSER\b|root user/i.test(f.message) ? 'oci:root-runtime-user' : 'oci:unpinned-base-image');
    add(makeOciFinding(ruleId, f.file, f.line, f.message, f.suggestion, { sourceRule: f.rule, cwe: f.cwe, cis: f.cis }));
  }
  for (const stage of parseDockerfileAst(content).stages) {
    if (stage.parentStage) continue;
    const reason = isUnpinnedStageImage(stage.resolvedImage);
    if (reason) add(makeOciFinding('oci:unpinned-base-image', rel, stage.fromLine, `FROM "${stage.resolvedImage}" ${reason}`, 'Pin FROM to an immutable @sha256 digest.'));
  }
  if (!hasSiblingDockerignore && copiesWholeContext(parseDockerfileAst(content))) {
    add(makeOciFinding('oci:missing-dockerignore', rel, 1, `No .dockerignore file found alongside ${rel}, which copies the whole build context`, 'Add a .dockerignore (or <Dockerfile>.dockerignore) alongside the Dockerfile.'));
  }
  return { findings, nonProduction: scanned.nonProduction || null };
}

function analyzeCompose(content, rel) {
  return scanK8sManifest(content, rel).findings.map((f) => {
    const isEscape = f.rule === 'iac-k8s-privileged-container' || f.rule === 'iac-k8s-host-namespace-or-socket';
    return makeOciFinding(isEscape ? 'oci:compose-privileged-escape' : f.rule, f.file, f.line, f.message, f.suggestion, {
      sourceRule: f.rule, standing: f.standing, severity: f.severity, cwe: f.cwe, cis: f.cis,
    });
  });
}

function renderMarkdownReport({ targetDir, verdict, inventoryDigest, inventory, summary, findings, notChecked, nonProduction, keyId }) {
  const lines = [
    '# GateTest OCI Hardening & Provenance Attestation', '',
    `- **Verdict:** \`${verdict}\` | **Target:** \`${targetDir}\``,
    `- **Inspected:** ${summary.filesInspected} (Dockerfiles: ${summary.dockerfiles}, Compose: ${summary.composeFiles})`,
    `- **Findings:** ${summary.blocked} blocked, ${summary.advisory} advisory (${summary.notChecked} not checked)`,
    `- **Inventory SHA-256:** \`${inventoryDigest}\``,
    ...(keyId ? [`- **Ed25519 Key ID:** \`${keyId}\``] : []), '',
  ];
  if (findings.length === 0) lines.push(verdict === 'NOT CHECKED' ? 'No eligible Dockerfile or Docker Compose files were inspected.' : 'All inspected container build files passed deterministic OCI hardening checks.');
  else lines.push('## Findings', '', ...findings.map((f) => `- [${f.standing}] \`${f.ruleId}\` at \`${f.file}:${f.line}\` — ${f.message}`));
  if (nonProduction && nonProduction.length > 0) lines.push('', '## Non-production images (the no-USER rule was not applied)', '', ...nonProduction.map((n) => `- \`${n.path}\`: ${n.reason}`));
  if (notChecked.length > 0) lines.push('', '## Not Checked', '', ...notChecked.map((n) => `- \`${n.path}\`: ${n.reason}`));
  if (inventory.length > 0) lines.push('', '## Inventory', '', ...inventory.map((i) => `- \`${i.path}\` (${i.kind}, ${i.bytes}B, sha256=\`${i.sha256.slice(0, 16)}\`)`));
  return `${lines.join('\n')}\n`;
}

function signOciStatement(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyId: keyid, envelope: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] } };
}

function auditOciBuildDir(targetDir, opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 2 * 1024 * 1024;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : 5000;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 25;
  const notChecked = [];
  const buildEmpty = (reason) => {
    const summary = { filesInspected: 0, dockerfiles: 0, composeFiles: 0, dockerignores: 0, blocked: 0, advisory: 0, notChecked: notChecked.length };
    const inventoryDigest = sha256(canonicalJson([]));
    const dirLabel = String(targetDir || '');
    return {
      verdict: 'NOT CHECKED', exitCode: 2, reason, targetDir: dirLabel, inventoryDigest, files: [], findings: [], notChecked, summary, dsse: null,
      markdownReport: renderMarkdownReport({ targetDir: dirLabel, verdict: 'NOT CHECKED', inventoryDigest, inventory: [], summary, findings: [], notChecked, keyId: null }),
    };
  };

  if (typeof targetDir !== 'string' || targetDir.trim() === '') return buildEmpty('invalid-directory-path');
  let realRoot; let rootEntries;
  try {
    realRoot = fs.realpathSync(targetDir);
    if (!fs.statSync(realRoot).isDirectory()) return buildEmpty('not-a-directory');
    rootEntries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch (err) { return buildEmpty(err && err.code ? err.code : 'unreadable-directory'); }

  const collected = [];
  const dockerignoreDirs = new Set();
  const queue = [{ dir: realRoot, relSegs: [], depth: 0, entries: rootEntries }];
  while (queue.length > 0 && collected.length < maxFiles) {
    const { dir, relSegs, depth, entries: pre } = queue.shift();
    const relDir = relSegs.join('/');
    if (depth > maxDepth) { notChecked.push({ path: relDir || '.', reason: 'max-depth' }); continue; }
    let entries = pre;
    if (!entries) {
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { notChecked.push({ path: relDir || '.', reason: err && err.code ? err.code : 'readdir-error' }); continue; }
    }
    entries.sort((a, b) => byAscii(a.name, b.name));
    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (!isContainedInRoot(realRoot, full)) { notChecked.push({ path: rel, reason: 'outside-root' }); continue; }
      if (entry.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink-rejected' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(relSegs, entry.name)) continue;
        try {
          const realSub = fs.realpathSync(full);
          if (!isContainedInRoot(realRoot, realSub)) notChecked.push({ path: rel, reason: 'outside-root' });
          else queue.push({ dir: realSub, relSegs: [...relSegs, entry.name], depth: depth + 1, entries: null });
        } catch (err) { notChecked.push({ path: rel, reason: err && err.code ? err.code : 'dir-realpath-error' }); }
      } else if (entry.isFile()) {
        const kind = classifyOciFile(entry.name);
        if (!kind) continue;
        const read = readRegularFileNoFollow(full, maxFileBytes);
        if (!read.ok) { notChecked.push({ path: rel, reason: read.reason }); continue; }
        if (kind === 'dockerignore') dockerignoreDirs.add(`${relDir}/${entry.name.toLowerCase()}`);
        collected.push({ path: rel, dir: relDir, kind, bytes: read.bytes, sha256: read.sha256, content: read.content });
      }
    }
  }

  collected.sort((a, b) => byAscii(a.path, b.path));
  const dockerfiles = collected.filter((c) => c.kind === 'dockerfile');
  const composeFiles = collected.filter((c) => c.kind === 'compose');
  const filesInspected = dockerfiles.length + composeFiles.length;
  if (filesInspected === 0) return buildEmpty(notChecked.length > 0 ? 'no-valid-oci-files-inspected' : 'no-oci-files-found');

  const composeTestOnly = testOnlyDockerfiles(composeFiles);
  // BuildKit reads `<Dockerfile>.dockerignore` first, then the context's `.dockerignore`: either beside the Dockerfile counts.
  const hasIgnore = (i) => dockerignoreDirs.has(`${i.dir}/.dockerignore`) || dockerignoreDirs.has(`${i.dir}/${perDockerfileIgnoreName(path.posix.basename(i.path)).toLowerCase()}`);
  const analyzed = dockerfiles.map((i) => ({ file: i.path, ...analyzeDockerfile(i.content, i.path, hasIgnore(i), composeTestOnly) }));
  const nonProduction = analyzed.filter((a) => a.nonProduction).map((a) => ({ path: a.file, reason: a.nonProduction }));
  const findings = [
    ...analyzed.flatMap((a) => a.findings),
    ...composeFiles.flatMap((i) => analyzeCompose(i.content, i.path)),
  ];
  const blocked = findings.filter((f) => f.standing === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.standing === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED');
  const inventory = collected.map(({ path: p, kind, bytes, sha256: h }) => ({ path: p, kind, bytes, sha256: h }));
  const inventoryDigest = sha256(canonicalJson(inventory));
  const summary = { filesInspected, dockerfiles: dockerfiles.length, composeFiles: composeFiles.length, dockerignores: dockerignoreDirs.size, blocked, advisory, notChecked: notChecked.length, nonProductionImages: nonProduction.length };

  let dsse = null; let keyId = null;
  const signingKey = opts.privateKeyPem || opts.signingKeyPem || null;
  if (signingKey) {
    const signed = signOciStatement({
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: [{ name: opts.subjectName || path.basename(realRoot) || 'oci-build', digest: { sha256: inventoryDigest } }],
      predicateType: OCI_ATTESTATION_PREDICATE_TYPE,
      predicate: { timestamp: opts.issuedAt || new Date().toISOString(), verdict, inventoryDigest, files: inventory, summary, findings, notChecked },
    }, signingKey);
    dsse = signed.envelope; keyId = signed.keyId;
  }
  return {
    verdict, exitCode: verdict === 'BLOCKED' ? 1 : 0, targetDir: realRoot, inventoryDigest,
    files: inventory, findings, notChecked, nonProduction, summary, dsse,
    markdownReport: renderMarkdownReport({ targetDir: realRoot, verdict, inventoryDigest, inventory, summary, findings, notChecked, nonProduction, keyId }),
  };
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function verifyOciAttestation(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, status: 'invalid', reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return fail('DSSE envelope must be an object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope missing signatures');

  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }

  const keyIdBuf = Buffer.from(expectedKeyId, 'utf8');
  const matching = dsseEnvelope.signatures.filter((e) => {
    if (!e || typeof e.keyid !== 'string') return false;
    const b = Buffer.from(e.keyid, 'utf8');
    return b.length === keyIdBuf.length && crypto.timingSafeEqual(b, keyIdBuf);
  });
  if (matching.length === 0) return fail(`No DSSE signature matches trusted keyId "${expectedKeyId}"`);

  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  let sigValid = false;
  for (const entry of matching) {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) continue;
    try { if (crypto.verify(null, pae, pubKey, sigBuf)) { sigValid = true; break; } }
    catch (err) { return fail(`Ed25519 verification error: ${err.message}`); }
  }
  if (!sigValid) return fail('Ed25519 DSSE signature verification failed');

  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); }
  catch (err) { return fail(`Decoded DSSE payload is not valid JSON: ${err.message}`); }
  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto statement _type');
  if (statement.predicateType !== OCI_ATTESTATION_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  if (!Array.isArray(statement.subject) || statement.subject.length === 0) return fail('Statement missing non-empty subject');
  const pred = statement.predicate;
  if (!pred || typeof pred !== 'object' || !VALID_VERDICTS.has(pred.verdict)) return fail('Statement missing valid predicate verdict');
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesInspected < 1 || pred.summary.blocked > 0)) return fail('Honesty violation: PASSED verdict inconsistent with predicate summary');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, predicateType: statement.predicateType, statement, reason: `Verified OCI attestation (keyid=${expectedKeyId}, verdict=${pred.verdict})` };
}
module.exports = { OCI_ATTESTATION_PREDICATE_TYPE, OCI_RULES, auditOciBuildDir, verifyOciAttestation };
