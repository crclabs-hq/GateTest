'use strict';

/**
 * Offline OCI / Dockerfile / Docker Compose Hardening & Provenance Attestor.
 * Reuses `k8s-iac-prover`, `ast-dockerfile`, `walk-excludes`, and
 * `dsse-envelope` for deterministic four-state verdicts and Ed25519 DSSE v1.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { readRegularFileNoFollow } = require('./safe-fs');
const { parseDockerfileAst } = require('./ast-dockerfile');
const { scanDockerfile, scanK8sManifest } = require('./k8s-iac-prover');
const { classifyOciFileName, perDockerfileIgnoreName, testOnlyDockerfiles } = require('./oci-image-role');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');

const OCI_ATTESTATION_PREDICATE_TYPE = 'https://gatetest.io/attestations/oci-hardening-provenance/v1';
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const OCI_RULES = Object.freeze({
  'oci:unpinned-base-image': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-829', cis: 'CIS-DOCKER-4.1' },
  'oci:root-runtime-user': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-250', cis: 'CIS-DOCKER-4.1' },
  'oci:compose-privileged-escape': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-250', cis: 'CIS-DOCKER-5.4' },
  'oci:remote-pipe-to-shell': { standing: 'BLOCKED', severity: 'error', cwe: 'CWE-829', cis: 'CIS-DOCKER-4.7' },
  'oci:missing-dockerignore': { standing: 'ADVISORY', severity: 'warning', cwe: 'CWE-200', cis: 'CIS-DOCKER-4.9' },
});
const byAscii = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const isContainedInRoot = (root, target) => { const r = path.relative(root, target); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };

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

function auditOciBuildDir(targetDir, opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 2 * 1024 * 1024;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : 5000;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 25;
  const notChecked = [];
  const buildEmpty = (reason) => {
    const summary = { filesInspected: 0, dockerfiles: 0, composeFiles: 0, dockerignores: 0, blocked: 0, advisory: 0, notChecked: notChecked.length };
    const inventoryDigest = sha256Hex(canonicalJson([]));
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
        const read = readRegularFileNoFollow(full, maxFileBytes, realRoot);
        if (!read.ok) { notChecked.push({ path: rel, reason: read.reason === 'symlink-refused' ? 'symlink-rejected' : read.reason }); continue; }
        if (kind === 'dockerignore') dockerignoreDirs.add(`${relDir}/${entry.name.toLowerCase()}`);
        collected.push({ path: rel, dir: relDir, kind, bytes: read.bytes, sha256: sha256Hex(read.buffer), content: read.content });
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
  const inventoryDigest = sha256Hex(canonicalJson(inventory));
  const summary = { filesInspected, dockerfiles: dockerfiles.length, composeFiles: composeFiles.length, dockerignores: dockerignoreDirs.size, blocked, advisory, notChecked: notChecked.length, nonProductionImages: nonProduction.length };

  let dsse = null; let keyId = null;
  const signingKey = opts.privateKeyPem || opts.signingKeyPem || null;
  if (signingKey) {
    dsse = signDsseStatement(
      { timestamp: opts.issuedAt || new Date().toISOString(), verdict, inventoryDigest, files: inventory, summary, findings, notChecked },
      signingKey,
      {
        predicateType: OCI_ATTESTATION_PREDICATE_TYPE,
        subjects: [{ name: opts.subjectName || path.basename(realRoot) || 'oci-build', digest: { sha256: inventoryDigest } }],
        keyId: opts.keyId,
      },
    );
    keyId = dsse.signatures[0].keyid;
  }
  return {
    verdict, exitCode: verdict === 'BLOCKED' ? 1 : 0, targetDir: realRoot, inventoryDigest,
    files: inventory, findings, notChecked, nonProduction, summary, dsse,
    markdownReport: renderMarkdownReport({ targetDir: realRoot, verdict, inventoryDigest, inventory, summary, findings, notChecked, nonProduction, keyId }),
  };
}

function verifyOciAttestation(dsseEnvelope, publicKeyPem, opts = {}) {
  const res = verifyDsseStatement(dsseEnvelope, publicKeyPem, { predicateType: OCI_ATTESTATION_PREDICATE_TYPE, requireKeyIdMatch: opts.requireKeyIdMatch });
  if (!res.ok) return { verified: false, ok: false, status: res.status === 'not-checked' ? 'not-checked' : 'invalid', reason: res.reason };
  const st = res.statement; const pred = res.predicate;
  if (!VALID_VERDICTS.has(pred.verdict)) return { verified: false, ok: false, status: 'invalid', reason: 'Statement missing valid predicate verdict' };
  if (pred.verdict === 'PASSED' && (!pred.summary || pred.summary.filesInspected < 1 || pred.summary.blocked > 0)) return { verified: false, ok: false, status: 'invalid', reason: 'Honesty violation: PASSED verdict inconsistent with predicate summary' };
  return { verified: true, ok: true, status: 'verified', keyId: res.keyId, verdict: pred.verdict, predicateType: st.predicateType, statement: st, reason: `Verified OCI attestation (keyid=${res.keyId}, verdict=${pred.verdict})` };
}
module.exports = { OCI_ATTESTATION_PREDICATE_TYPE, OCI_RULES, auditOciBuildDir, verifyOciAttestation };
