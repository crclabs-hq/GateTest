'use strict';

/**
 * Offline Zero-Egress Multi-Platform SOC 2 Type II TSC Evidence Auditor.
 *
 * Evaluates all 12 AICPA Trust Services Criteria series (CC1-CC9, A1, C1, P1)
 * with strict three-state honesty:
 *   - EVIDENCED: verifiable positive artifact/check/policy AND zero exceptions.
 *   - EXCEPTION: concrete misconfiguration, failing host/scan control, expired
 *     policy, tampered SHA-256, or unreadable/escaping manifest artifact.
 *   - NOT EVIDENCED: missing evidence source or organizational control without
 *     a valid --policy-manifest attestation (always includes explicit reason).
 *
 * Produces deterministic JSON, board/auditor Markdown, SARIF 2.1.0, and
 * offline-verifiable Ed25519 DSSE v1 in-toto attestations.
 */

const crypto = require('node:crypto');
const path = require('node:path');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { TSC_SERIES, TSC_SERIES_TITLES, TSC_CRITERIA } = require('./soc2-tsc-catalog');
const {
  sha256Hex, cmpStr, toPosix, safeEqualText,
  readRegularFileNoFollow, atomicWriteNoFollow,
  collectRepoEvidence, evaluatePolicyManifest, collectHostEvidence, ingestScanJson,
} = require('./soc2-evidence');
const PKG_VERSION = require('../../package.json').version;

const SOC2_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/technical-evidence/soc2-tsc-audit/v1';
const DISCLAIMER = 'Automated technical and manifest evidence for SOC 2 Type II audit readiness only. This report is NOT a CPA SOC 2 Type II opinion, attestation, or legal compliance certification.';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_VERDICTS = new Set(['EVIDENCED', 'PARTIAL', 'EXCEPTION', 'NOT CHECKED']);

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function parseNow(rawNow) {
  if (!rawNow) return new Date();
  if (rawNow instanceof Date) {
    if (Number.isNaN(rawNow.getTime())) throw new RangeError('Invalid Date passed as now');
    return rawNow;
  }
  const ms = Date.parse(String(rawNow));
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid --now ISO timestamp "${rawNow}"`);
  return new Date(ms);
}

function evaluateCriteria(repoRes, hostRes, policyRes, scanRes) {
  const allExceptions = [
    ...repoRes.exceptions,
    ...hostRes.exceptions,
    ...policyRes.exceptions,
    ...scanRes.exceptions,
  ];
  allExceptions.sort((a, b) => cmpStr(a.file, b.file) || (a.line - b.line) || cmpStr(a.ruleId, b.ruleId));

  const criteria = TSC_CRITERIA.map((spec) => {
    const matchedEvidence = [];
    if (spec.evidenceType !== 'organizational') {
      for (const ev of repoRes.evidence) {
        if (spec.staticSignals.includes(ev.signal)) matchedEvidence.push(ev);
      }
      for (const ev of hostRes.evidence) {
        if (Array.isArray(ev.criteria) && ev.criteria.includes(spec.id)) matchedEvidence.push(ev);
      }
      for (const ev of scanRes.evidence) {
        if (Array.isArray(ev.criteria) && ev.criteria.includes(spec.id)) matchedEvidence.push(ev);
      }
    }
    for (const ev of policyRes.evidence) {
      if (Array.isArray(ev.criteria) && ev.criteria.includes(spec.id)) matchedEvidence.push(ev);
    }

    const matchedExceptions = allExceptions.filter(
      (ex) => Array.isArray(ex.criteria) && ex.criteria.includes(spec.id),
    );

    let status = 'NOT EVIDENCED';
    let reason = spec.missingReason;
    if (matchedExceptions.length > 0) {
      status = 'EXCEPTION';
      reason = `${matchedExceptions.length} exception(s): ${matchedExceptions[0].ruleId} at ${matchedExceptions[0].file}:${matchedExceptions[0].line}`;
    } else if (matchedEvidence.length > 0) {
      status = 'EVIDENCED';
      reason = null;
    }

    return {
      id: spec.id,
      series: spec.series,
      title: spec.title,
      evidenceType: spec.evidenceType,
      status,
      mappedModules: [...spec.mappedModules],
      evidenceCount: matchedEvidence.length,
      exceptionCount: matchedExceptions.length,
      evidence: matchedEvidence.map((e) => ({
        source: e.source,
        path: e.path,
        ...(e.signal ? { signal: e.signal } : {}),
        ...(e.checkId ? { checkId: e.checkId } : {}),
        ...(e.module ? { module: e.module } : {}),
        ...(e.id ? { id: e.id } : {}),
        ...(e.sha256 ? { sha256: e.sha256 } : {}),
        ...(e.expiresAt ? { expiresAt: e.expiresAt } : {}),
        ...(e.owner ? { owner: e.owner } : {}),
        detail: e.detail,
      })),
      exceptions: matchedExceptions.map((ex) => ({
        ruleId: ex.ruleId,
        file: ex.file,
        line: ex.line,
        message: ex.message,
      })),
      ...(reason ? { reason } : {}),
    };
  });

  return { criteria, exceptions: allExceptions };
}

function summarizeSeries(criteria) {
  return TSC_SERIES.map((series) => {
    const items = criteria.filter((c) => c.series === series);
    return {
      series,
      title: TSC_SERIES_TITLES[series],
      total: items.length,
      evidenced: items.filter((c) => c.status === 'EVIDENCED').length,
      exception: items.filter((c) => c.status === 'EXCEPTION').length,
      notEvidenced: items.filter((c) => c.status === 'NOT EVIDENCED').length,
    };
  });
}

function renderSoc2Markdown(report) {
  const lines = [
    `# SOC 2 Type II Trust Services Criteria Evidence Report (${report.platform}): ${report.verdict}`,
    '',
    `> **Disclaimer:** ${report.disclaimer}`,
    '',
    `- **Platform:** \`${report.platform}\``,
    `- **Evaluated At (UTC):** \`${report.evaluatedAt}\``,
    `- **Criteria Summary:** ${report.counts.evidenced} EVIDENCED · ${report.counts.exception} EXCEPTION · ${report.counts.notEvidenced} NOT EVIDENCED (of ${report.counts.total})`,
    `- **Not-Checked Sources:** ${report.counts.notChecked}`,
    `- **Inspected Artifacts:** ${report.inspectedFiles.length}`,
    ...(report.host && report.host.git ? [`- **Git Revision:** \`${report.host.git.branch}\` @ \`${report.host.git.head}\``] : []),
    `- **Evidence SHA-256:** \`${report.evidenceDigestSha256}\``,
    `- **Report SHA-256:** \`${report.reportDigestSha256}\``,
    '',
    '## Series Coverage (CC1–CC9, A1, C1, P1)',
    '',
    '| Series | Domain | Total | Evidenced | Exception | Not Evidenced |',
    '|---|---|---:|---:|---:|---:|',
    ...report.seriesSummary.map((s) => `| ${s.series} | ${s.title} | ${s.total} | ${s.evidenced} | ${s.exception} | ${s.notEvidenced} |`),
    '',
    '## Trust Services Criteria Detail',
    '',
    '| Criterion | Type | Status | Evidence / Reason |',
    '|---|---|---|---|',
    ...report.criteria.map((c) => {
      const detail = c.status === 'EVIDENCED'
        ? `${c.evidenceCount} item(s) (e.g. \`${c.evidence[0].path}\`)`
        : (c.reason || 'Not evidenced');
      return `| **${c.id}** ${c.title} | ${c.evidenceType} | \`${c.status}\` | ${detail} |`;
    }),
  ];

  if (report.exceptions.length > 0) {
    lines.push('', '## Exceptions', '');
    for (const ex of report.exceptions) {
      lines.push(`- **[\`${ex.ruleId}\`]** (${ex.criteria.join(', ')}) \`${ex.file}:${ex.line}\` — ${ex.message}`);
    }
  }
  if (report.notChecked.length > 0) {
    lines.push('', '## Not Checked Sources', '');
    for (const nc of report.notChecked) {
      lines.push(`- \`${nc.source}\` \`${nc.path}\`: ${nc.reason}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function toSarif(report) {
  const rulesById = new Map();
  const results = (report.exceptions || []).map((ex) => {
    if (!rulesById.has(ex.ruleId)) {
      rulesById.set(ex.ruleId, {
        id: ex.ruleId,
        shortDescription: { text: `SOC 2 TSC exception (${ex.criteria.join(', ')})` },
        defaultConfiguration: { level: 'error' },
        properties: { criteria: ex.criteria },
      });
    }
    return {
      ruleId: ex.ruleId,
      level: 'error',
      message: { text: ex.message },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: toPosix(ex.file) },
          region: { startLine: ex.line > 0 ? ex.line : 1 },
        },
      }],
      properties: { criteria: ex.criteria },
    };
  });
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'GateTest SOC 2 Type II TSC Auditor',
          version: PKG_VERSION,
          informationUri: 'https://gatetest.io',
          rules: [...rulesById.entries()].sort((a, b) => cmpStr(a[0], b[0])).map(([, d]) => d),
        },
      },
      results,
      properties: {
        disclaimer: DISCLAIMER,
        platform: report.platform,
        verdict: report.verdict,
        counts: report.counts,
        evidenceDigestSha256: report.evidenceDigestSha256,
        reportDigestSha256: report.reportDigestSha256,
        seriesSummary: report.seriesSummary,
      },
    }],
  };
}

function signSoc2Report(report, privateKeyPem, keyId) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  }
  const derivedKeyId = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: report.platform || 'soc2-audit', digest: { sha256: report.evidenceDigestSha256 } }],
    predicateType: SOC2_AUDIT_PREDICATE_TYPE,
    predicate: {
      disclaimer: DISCLAIMER,
      platform: report.platform,
      evaluatedAt: report.evaluatedAt,
      verdict: report.verdict,
      exitCode: report.exitCode,
      counts: report.counts,
      evidenceDigestSha256: report.evidenceDigestSha256,
      reportDigestSha256: report.reportDigestSha256,
      seriesSummary: report.seriesSummary,
      criteria: report.criteria,
      exceptions: report.exceptions,
      notChecked: report.notChecked,
      inspectedFiles: report.inspectedFiles,
    },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return {
    payloadType: DSSE_PAYLOAD_TYPE,
    payload: payloadBuf.toString('base64'),
    signatures: [{ keyid: keyId || derivedKeyId, sig }],
  };
}

function verifySoc2Envelope(envelope, publicKeyPem, opts = {}) {
  const safeOpts = opts || {};
  const fail = (reason, status = 'invalid') => ({ verified: false, ok: false, status, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('DSSE envelope must be a JSON object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${String(envelope.payloadType || '')}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or invalid canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope has no signatures');
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = safeOpts.keyId || keyIdForPublicKey(pubKey);
  } catch (err) {
    return fail(`Invalid public key PEM: ${err.message}`);
  }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const candidates = safeOpts.keyId
    ? envelope.signatures.filter((s) => s && typeof s === 'object' && safeEqualText(s.keyid, expectedKeyId))
    : envelope.signatures;
  let matchedKeyId = null;
  for (const entry of candidates) {
    const sigBuf = entry && typeof entry === 'object' ? decodeStrictBase64(entry.sig) : null;
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) {
      matchedKeyId = entry.keyid || expectedKeyId;
      break;
    }
  }
  if (!matchedKeyId) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== SOC2_AUDIT_PREDICATE_TYPE) {
    return fail('Unexpected in-toto statement or predicateType');
  }
  const pred = statement.predicate;
  if (!pred || !VALID_VERDICTS.has(pred.verdict) || !SHA256_HEX_RE.test(String(pred.evidenceDigestSha256 || '')) || !Array.isArray(pred.criteria)) {
    return fail('Invalid SOC 2 audit predicate');
  }
  if (pred.disclaimer !== DISCLAIMER) return fail('Predicate is missing the SOC 2 readiness disclaimer');
  const expectedDigest = sha256Hex(canonicalJson({
    platform: pred.platform,
    verdict: pred.verdict,
    evidenceDigestSha256: pred.evidenceDigestSha256,
    criteria: pred.criteria,
    exceptions: pred.exceptions,
    notChecked: pred.notChecked,
  }));
  if (!safeEqualText(pred.reportDigestSha256, expectedDigest)) return fail('Predicate reportDigestSha256 mismatch');
  const hasExceptions = Array.isArray(pred.exceptions) && pred.exceptions.length > 0;
  if (pred.verdict === 'EXCEPTION' && !hasExceptions) return fail('Predicate verdict EXCEPTION contradicts empty exceptions');
  if (pred.verdict === 'EVIDENCED' && (hasExceptions || pred.criteria.some((c) => !c || c.status !== 'EVIDENCED') || (Array.isArray(pred.notChecked) && pred.notChecked.length > 0))) {
    return fail('Predicate verdict EVIDENCED contradicts criteria or notChecked coverage');
  }
  return {
    verified: true,
    ok: true,
    status: 'verified',
    keyId: matchedKeyId,
    platform: pred.platform,
    verdict: pred.verdict,
    counts: pred.counts,
    statement,
    reason: `Verified Ed25519 DSSE SOC 2 TSC audit (platform=${pred.platform}, keyid=${matchedKeyId}, verdict=${pred.verdict})`,
  };
}

function auditSoc2(opts = {}) {
  const now = parseNow(opts.now);
  const evaluatedAt = now.toISOString();
  const dir = opts.dir ? path.resolve(opts.dir) : null;
  const platform = String(opts.platform || (dir ? path.basename(dir) : 'unknown')).trim() || 'unknown';

  const repoRes = collectRepoEvidence(dir);
  const hostRes = collectHostEvidence(opts.hostEvidence, repoRes.realRoot, { liveAuditPath: opts.liveAuditPath, hosted: Boolean(opts.hosted) });
  const policyRes = evaluatePolicyManifest(opts.policyManifest, { now });
  const scanRes = ingestScanJson(opts.scanJson);

  const notChecked = [
    ...repoRes.notChecked,
    ...hostRes.notChecked,
    ...policyRes.notChecked,
    ...scanRes.notChecked,
  ].sort((a, b) => cmpStr(a.source, b.source) || cmpStr(a.path, b.path) || cmpStr(a.reason, b.reason));

  const { criteria, exceptions } = evaluateCriteria(repoRes, hostRes, policyRes, scanRes);
  const seriesSummary = summarizeSeries(criteria);
  const counts = {
    total: criteria.length,
    evidenced: criteria.filter((c) => c.status === 'EVIDENCED').length,
    exception: criteria.filter((c) => c.status === 'EXCEPTION').length,
    notEvidenced: criteria.filter((c) => c.status === 'NOT EVIDENCED').length,
    notChecked: notChecked.length,
  };

  let verdict = 'PARTIAL';
  let exitCode = 0;
  if (!repoRes.ok || (opts.policyManifest && !policyRes.ok) || (opts.hostEvidence && !hostRes.ok) || (opts.scanJson && !scanRes.ok)) {
    verdict = 'NOT CHECKED';
    exitCode = 2;
  } else if (counts.exception > 0) {
    verdict = 'EXCEPTION';
    exitCode = 1;
  } else if (counts.evidenced === 0) {
    verdict = 'NOT CHECKED';
    exitCode = 2;
  } else if (counts.notEvidenced === 0 && counts.notChecked === 0) {
    verdict = 'EVIDENCED';
    exitCode = 0;
  }

  const evidenceDigestSha256 = sha256Hex(canonicalJson({
    platform,
    inspectedFiles: repoRes.inspectedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
    policyManifestSha256: policyRes.manifestSha256 || null,
    hostFileSha256: hostRes.fileSha256 || null,
    scanJsonSha256: scanRes.fileSha256 || null,
    notChecked,
  }));
  const reportDigestSha256 = sha256Hex(canonicalJson({
    platform,
    verdict,
    evidenceDigestSha256,
    criteria,
    exceptions,
    notChecked,
  }));

  const report = {
    schemaVersion: 1,
    standard: 'AICPA SOC 2 Type II Trust Services Criteria (CC1-CC9, A1, C1, P1)',
    disclaimer: DISCLAIMER,
    platform,
    evaluatedAt,
    verdict,
    exitCode,
    counts,
    seriesSummary,
    host: { mode: hostRes.mode, git: hostRes.git },
    evidenceDigestSha256,
    reportDigestSha256,
    inspectedFiles: repoRes.inspectedFiles,
    criteria,
    exceptions,
    notChecked,
  };
  report.markdown = renderSoc2Markdown(report);
  report.dsse = opts.privateKeyPem ? signSoc2Report(report, opts.privateKeyPem, opts.keyId) : null;
  return report;
}

module.exports = {
  SOC2_AUDIT_PREDICATE_TYPE,
  DISCLAIMER,
  TSC_SERIES,
  TSC_CRITERIA,
  auditSoc2,
  renderSoc2Markdown,
  toSarif,
  signSoc2Report,
  verifySoc2Envelope,
  readRegularFileNoFollow,
  atomicWriteNoFollow,
};
