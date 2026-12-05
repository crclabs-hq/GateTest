import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_FP_RATE = 0.05;
export const MIN_ESTATE_BLOCKING = 5;
export const MIN_ESTATE_TRUE_POSITIVES = 5;
export const MIN_CVE_TRAIN_RECALL = 0.50;
export const MIN_CVE_HOLDOUT_RECALL = 0.40;
export const MIN_CVE_ECOSYSTEM_RECALL = 0.40;
export const REQUIRED_CVE_ECOSYSTEMS = ['wordpress', 'npm'];
export const MAX_NET_LOC_WITHOUT_JUSTIFICATION = 500;
export const MIN_SOURCE_ARTIFACTS = 5;
export const WAVE_B_PACK_IDS = new Set(['mcp-security', 'eu-cra', 'eu-ai-act']);

const INTERNAL_TEST_RUNNERS = new Set([
  'node:test', 'node --test', 'npm test', 'jest', 'vitest', 'mocha', 'unit-test', 'unit-tests',
]);
const INTERNAL_CMD_RE = /^\s*(?:node\s+--test|npm\s+test|npx\s+(?:jest|vitest|mocha)|jest|vitest|mocha)\b/i;
const MOCK_ORACLE_RE = /^\s*(?:echo|true|printf|:)\b|\bmock\b/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const FREEZE_MSG = 'Phase 4 packs under packs/ are FROZEN until Phase 2 Gaps A, B, and C all pass in artifacts/goal-proof.json';

export function readFileSafe(filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
    if (!fs.fstatSync(fd).isFile()) return null;
    return fs.readFileSync(fd);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ELOOP' || err.code === 'EISDIR' || err.code === 'ENOTDIR')) return null;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export const sha256Buffer = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const isInternalOracle = (o) => INTERNAL_TEST_RUNNERS.has(String(o.tool || '').trim().toLowerCase())
  || INTERNAL_CMD_RE.test(String(o.command || '').trim());

function validateSourceArtifacts(cwd, sourceArtifacts, reasons) {
  if (!Array.isArray(sourceArtifacts) || sourceArtifacts.length < MIN_SOURCE_ARTIFACTS) {
    reasons.push(`Proof sourceArtifacts must contain at least ${MIN_SOURCE_ARTIFACTS} entries`);
    return;
  }
  const root = path.resolve(cwd);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const seen = new Set();
  for (const entry of sourceArtifacts) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) { reasons.push('Source artifact entry missing path'); continue; }
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) { reasons.push(`Source artifact "${entry.path}" missing valid SHA-256 digest`); continue; }
    const rel = entry.path.split(path.sep).join('/');
    seen.add(rel);
    const full = path.resolve(root, rel);
    if (!full.startsWith(rootPrefix)) { reasons.push(`Source artifact path escapes repository root: ${entry.path}`); continue; }
    const buf = readFileSafe(full);
    if (!buf) { reasons.push(`Source artifact missing or unreadable: ${entry.path}`); continue; }
    const actual = sha256Buffer(buf);
    if (actual !== entry.sha256.toLowerCase()) {
      reasons.push(`Source artifact SHA-256 mismatch for ${entry.path} (expected ${entry.sha256.slice(0, 12)}, got ${actual.slice(0, 12)})`);
    }
  }
  if (seen.size < MIN_SOURCE_ARTIFACTS) reasons.push(`Proof sourceArtifacts must reference at least ${MIN_SOURCE_ARTIFACTS} distinct files`);
}

function validateExternalOracles(proofData) {
  const reasons = [];
  const oracles = proofData && Array.isArray(proofData.externalOracles) ? proofData.externalOracles : [];
  if (oracles.length === 0) return ['No verified external oracles found in proof artifact'];
  let nonInternal = 0;
  for (const o of oracles) {
    if (!o || typeof o.tool !== 'string' || !o.tool.trim()) reasons.push('Oracle missing tool name');
    if (!o || typeof o.command !== 'string' || !o.command.trim()) reasons.push(`Oracle "${o && o.tool}" missing command`);
    else if (MOCK_ORACLE_RE.test(o.command)) reasons.push(`Oracle "${o.tool}" uses stub/mock command: ${o.command}`);
    if (!o || o.exitCode !== 0) reasons.push(`Oracle "${o && o.tool}" exited non-zero (${o && o.exitCode})`);
    if (!o || typeof o.durationMs !== 'number' || !Number.isFinite(o.durationMs) || o.durationMs < 0) reasons.push(`Oracle "${o && o.tool}" missing valid durationMs`);
    if (!o || !o.metrics || typeof o.metrics !== 'object') reasons.push(`Oracle "${o && o.tool}" missing metrics object`);
    if (o && typeof o.tool === 'string' && typeof o.command === 'string' && !isInternalOracle(o)) nonInternal += 1;
  }
  if (nonInternal === 0) reasons.push('At least one external oracle must be a non-internal verification tool');
  return reasons;
}

function validatePrecisionBenchmark(proofData) {
  const deafReasons = [];
  const precisionReasons = [];
  const pb = proofData && typeof proofData.precisionBenchmark === 'object' ? proofData.precisionBenchmark : null;
  if (!pb) return { deafReasons: ['Missing precisionBenchmark in proof artifact'], precisionReasons: ['Missing precisionBenchmark in proof artifact'] };
  const { blockingTotal, truePositives, falsePositives, falsePositiveRate, deafScannerDetected } = pb;
  if (!Number.isInteger(blockingTotal) || blockingTotal < MIN_ESTATE_BLOCKING) {
    deafReasons.push(`Deaf scanner: precisionBenchmark.blockingTotal=${blockingTotal} < minimum ${MIN_ESTATE_BLOCKING}`);
  }
  if (!Number.isInteger(truePositives) || truePositives < MIN_ESTATE_TRUE_POSITIVES) {
    deafReasons.push(`Deaf scanner: precisionBenchmark.truePositives=${truePositives} < minimum ${MIN_ESTATE_TRUE_POSITIVES}`);
  }
  if (deafScannerDetected === true) deafReasons.push('Deaf scanner detected: precisionBenchmark.deafScannerDetected === true');
  if (!Number.isInteger(falsePositives) || falsePositives < 0) precisionReasons.push(`Invalid precisionBenchmark.falsePositives=${falsePositives}`);
  if (Number.isInteger(blockingTotal) && Number.isInteger(truePositives) && Number.isInteger(falsePositives) && truePositives + falsePositives > blockingTotal) {
    precisionReasons.push(`Inconsistent precisionBenchmark: tp (${truePositives}) + fp (${falsePositives}) > blockingTotal (${blockingTotal})`);
  }
  if (Number.isInteger(blockingTotal) && blockingTotal > 0 && Number.isInteger(falsePositives) && falsePositives >= 0) {
    const computedFpRate = falsePositives / blockingTotal;
    if (typeof falsePositiveRate !== 'number' || !Number.isFinite(falsePositiveRate) || Math.abs(falsePositiveRate - computedFpRate) > 0.001) {
      precisionReasons.push(`Reported falsePositiveRate (${falsePositiveRate}) mismatches fp/blockingTotal (${computedFpRate.toFixed(6)})`);
    }
    if (computedFpRate >= MAX_FP_RATE) {
      precisionReasons.push(`False positive rate ${(computedFpRate * 100).toFixed(2)}% meets/exceeds ceiling ${(MAX_FP_RATE * 100).toFixed(0)}%`);
    }
  } else if (falsePositiveRate !== null) {
    deafReasons.push(`Zero-blocking benchmark reported non-null falsePositiveRate (${falsePositiveRate})`);
  }
  return { deafReasons, precisionReasons };
}

function checkRecallSplit(label, bucket, minRecall, reasons) {
  if (!bucket || !Number.isInteger(bucket.total) || bucket.total <= 0) {
    reasons.push(`CVE recall ${label} has no evaluated cases (total=${bucket && bucket.total})`);
    return;
  }
  if (!Number.isInteger(bucket.trueCatch) || bucket.trueCatch < 0 || bucket.trueCatch > bucket.total) {
    reasons.push(`CVE recall ${label} has invalid trueCatch=${bucket.trueCatch}/${bucket.total}`);
    return;
  }
  const rate = bucket.trueCatch / bucket.total;
  if (rate < minRecall) {
    reasons.push(`CVE recall ${label} ${(rate * 100).toFixed(1)}% (${bucket.trueCatch}/${bucket.total}) < floor ${(minRecall * 100).toFixed(0)}%`);
  }
}

function validateCveRecall(proofData) {
  const cve = proofData && typeof proofData.cveRecall === 'object' ? proofData.cveRecall : null;
  if (!cve) return ['Missing cveRecall in proof artifact'];
  const reasons = [];
  checkRecallSplit('train', cve.train, MIN_CVE_TRAIN_RECALL, reasons);
  checkRecallSplit('holdout', cve.holdout, MIN_CVE_HOLDOUT_RECALL, reasons);
  const ecosystems = cve.ecosystems && typeof cve.ecosystems === 'object' ? cve.ecosystems : {};
  for (const eco of REQUIRED_CVE_ECOSYSTEMS) checkRecallSplit(`ecosystems.${eco}`, ecosystems[eco], MIN_CVE_ECOSYSTEM_RECALL, reasons);
  if (cve.staleFp !== 0) reasons.push(`CVE recall staleFp=${cve.staleFp} (must be 0)`);
  if (cve.regressionNoise !== 0) reasons.push(`CVE recall regressionNoise=${cve.regressionNoise} (must be 0)`);
  if (cve.crashes !== 0) reasons.push(`CVE recall crashes=${cve.crashes} (must be 0)`);
  return reasons;
}

export function evaluateProofGates({
  cwd, headSha, mode, noProof, proofRel, proofPath, netLocDelta, touchedDetectionEngine, hasUserPacks, userPackIds = [],
}) {
  const g7Reasons = [];
  const g15FreezeReasons = [];
  const waveB = userPackIds.filter((id) => WAVE_B_PACK_IDS.has(id));

  if (mode === 'ci' && noProof) {
    const msg = '--no-proof is strictly forbidden in --mode=ci';
    if (hasUserPacks) g15FreezeReasons.push(FREEZE_MSG);
    return {
      proofData: null, g7Reasons, g15FreezeReasons, g10PrecisionReasons: [msg],
      g3: { status: 'BLOCKED', reasons: [msg] }, g10Deaf: { status: 'BLOCKED', reasons: [msg] },
      g10Cve: { status: 'BLOCKED', reasons: [msg] }, g13: { status: 'BLOCKED', reasons: [msg] },
    };
  }

  if (mode === 'local' && noProof) {
    if (netLocDelta > MAX_NET_LOC_WITHOUT_JUSTIFICATION) {
      g7Reasons.push(`Net LOC delta (+${netLocDelta}) exceeds ${MAX_NET_LOC_WITHOUT_JUSTIFICATION} without locJustification`);
    }
    if (hasUserPacks) {
      g15FreezeReasons.push(FREEZE_MSG);
      if (waveB.length > 0) g15FreezeReasons.push(`Wave B regulatory packs (${waveB.join(', ')}) are FROZEN until Wave A packs pass real-world testing`);
    }
    const skip = { status: 'NOT CHECKED', reasons: ['Skipped via --no-proof'] };
    return { proofData: null, g3: skip, g7Reasons, g10Deaf: skip, g10PrecisionReasons: [], g10Cve: skip, g13: skip, g15FreezeReasons };
  }

  let proofData = null;
  const g13Reasons = [];
  const fullPath = proofPath || (path.isAbsolute(proofRel) ? proofRel : path.join(cwd, proofRel));
  const buf = readFileSafe(fullPath);
  if (!buf) g13Reasons.push(`Proof artifact missing: ${proofRel}`);
  else { try { proofData = JSON.parse(buf.toString('utf8')); } catch (err) { g13Reasons.push(`Proof artifact invalid JSON: ${err.message}`); } }
  if (proofData) {
    const sha = typeof proofData.commitSha === 'string' ? proofData.commitSha.trim() : '';
    if (!COMMIT_SHA_RE.test(sha) || !headSha.startsWith(sha)) g13Reasons.push(`Proof commitSha "${proofData.commitSha}" does not match HEAD "${headSha}"`);
    if (typeof proofData.generatedAt !== 'string' || Number.isNaN(Date.parse(proofData.generatedAt))) g13Reasons.push('Proof generatedAt must be a valid ISO-8601 timestamp');
    if (proofData.allPassed !== true) g13Reasons.push('Proof allPassed must be strictly true');
    if (!Array.isArray(proofData.externalOracles) || proofData.externalOracles.length === 0) g13Reasons.push('Proof externalOracles must be a non-empty array');
    validateSourceArtifacts(cwd, proofData.sourceArtifacts, g13Reasons);
  }

  const g3Reasons = validateExternalOracles(proofData);
  if (netLocDelta > MAX_NET_LOC_WITHOUT_JUSTIFICATION && !(proofData && typeof proofData.locJustification === 'string' && proofData.locJustification.trim())) {
    g7Reasons.push(`Net LOC delta (+${netLocDelta}) exceeds ${MAX_NET_LOC_WITHOUT_JUSTIFICATION} without locJustification in ${proofRel}`);
  }

  const enforceFullG10 = mode === 'ci' || Boolean(touchedDetectionEngine) || Boolean(hasUserPacks);
  let g10Deaf = { status: 'NOT CHECKED', reasons: ['Skipped in local mode (no detection engine or pack files modified)'] };
  let g10PrecisionReasons = [];
  let g10Cve = { status: 'NOT CHECKED', reasons: ['Skipped in local mode (no detection engine or pack files modified)'] };
  if (enforceFullG10) {
    const pbCheck = validatePrecisionBenchmark(proofData);
    g10Deaf = { status: pbCheck.deafReasons.length ? 'BLOCKED' : 'PASSED', reasons: pbCheck.deafReasons };
    g10PrecisionReasons = pbCheck.precisionReasons;
    const cveReasons = validateCveRecall(proofData);
    g10Cve = { status: cveReasons.length ? 'BLOCKED' : 'PASSED', reasons: cveReasons };
  }

  if (hasUserPacks) {
    const phase2Ok = Boolean(proofData) && g13Reasons.length === 0 && g3Reasons.length === 0
      && g10Deaf.reasons.length === 0 && g10PrecisionReasons.length === 0 && g10Cve.reasons.length === 0
      && (proofData.phase2Gates ? proofData.phase2Gates.allPassed === true : true);
    if (!phase2Ok) g15FreezeReasons.push(FREEZE_MSG);
    if (waveB.length > 0 && (!proofData || !proofData.phase2Gates || proofData.phase2Gates.waveAPacksVerified !== true)) {
      g15FreezeReasons.push(`Wave B regulatory packs (${waveB.join(', ')}) are FROZEN until Wave A packs pass real-world testing`);
    }
  }

  return {
    proofData, g7Reasons, g10Deaf, g10PrecisionReasons, g10Cve, g15FreezeReasons,
    g3: { status: g3Reasons.length ? 'BLOCKED' : 'PASSED', reasons: g3Reasons },
    g13: { status: g13Reasons.length ? 'BLOCKED' : 'PASSED', reasons: g13Reasons },
  };
}
