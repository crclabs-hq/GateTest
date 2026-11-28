'use strict';

/**
 * Offline, Zero-Egress Wave 25 Universal Compliance & Posture MCP Tools.
 *
 * Exposes 4 strictly read-only, zero-egress MCP tools backed by
 * `web-posture-auditor.js`, `staging-integrity-verifier.js`,
 * `compliance-engagement.js`, and `compliance-correlator.js`, enforcing
 * `O_NOFOLLOW`, `fstatSync`, bounded reads, and realpath workspace containment.
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluateWebPosture, renderWebPostureMarkdown } = require('./web-posture-auditor');
const { buildIntegrityBaseline, verifyIntegrityBaseline, auditWpConfigHardening } = require('./staging-integrity-verifier');
const { ALLOWED_DEFENSIVE_MODES, verifyEngagementScope, isTargetAuthorized, buildComplianceReadinessDossier, renderComplianceReadinessMarkdown } = require('./compliance-engagement');
const { correlateComplianceFindings, verifyCorrelatedDossier, renderCorrelatedMarkdown } = require('./compliance-correlator');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const POSTURE_MCP_TOOL_NAMES = Object.freeze([
  'sovereign_web_posture_audit', 'sovereign_staging_verify',
  'sovereign_roe_verify', 'sovereign_correlate_findings',
]);

const s = (d, x) => ({ type: 'string', description: d, ...(x || {}) });
const b = (d) => ({ type: 'boolean', description: d });
const o = (d) => ({ type: 'object', description: d });
const a = (items, d) => ({ type: 'array', items, description: d });
const defTool = (name, description, properties) => Object.freeze({ name, description, inputSchema: { type: 'object', properties } });

const POSTURE_MCP_TOOLS = Object.freeze([
  defTool('sovereign_web_posture_audit', 'Evaluate a provided passive HTTP headers, cookies, CORS, TLS, or HTML/probe snapshot offline against security posture controls with zero outbound network calls.', {
    snapshot: o('Passive posture snapshot'), snapshotPath: s('Local JSON snapshot path (O_NOFOLLOW)'),
    headers: o('Inline HTTP response headers'), cookies: { description: 'Inline Set-Cookie string or array' },
    tls: o('Inline TLS telemetry snapshot'), probeResponses: a({ type: 'object' }, 'Inline passive probe responses'),
    html: s('Inline passive HTML snapshot'), target: s('Optional target label'), requestOrigin: s('Optional CORS Origin'),
    allowedOrigins: a({ type: 'string' }, 'Allowlisted CORS origins'), isAuthEndpoint: b('Require Cache-Control: no-store'),
    requireAllDomains: b('Require all 5 domains checked'), now: s('Optional ISO-8601 UTC timestamp'),
    mode: s('Must be "offline-snapshot" (live probing refused)', { enum: ['offline-snapshot'] }), includeMarkdown: b('Include Markdown report'),
  }),
  defTool('sovereign_staging_verify', 'Verify wp-config.php hardening and SHA-256 staging file-integrity baselines strictly offline inside an allowed workspace root with realpath containment.', {
    dir: s('Local staging directory inside allowed workspace root'), workspaceRoot: s('Allowed workspace root boundary'),
    wpConfigSource: s('Inline wp-config.php source'), wpConfigPath: s('Local wp-config.php path inside workspace root'),
    baseline: o('SHA-256 integrity baseline object'), baselinePath: s('Local baseline JSON path'),
    buildBaseline: b('Compute read-only SHA-256 baseline for dir'), strict: b('Treat missing DISALLOW_FILE_EDIT as BLOCKED'),
    maxFileBytes: { type: 'integer', description: 'Per-file byte cap during walk' }, excludeDirs: a({ type: 'string' }, 'Extra excluded directory names'),
  }),
  defTool('sovereign_roe_verify', 'Verify an Ed25519 DSSE-signed Rules-of-Engagement (RoE) scope manifest offline, check optional target authorization, and evaluate 6-framework compliance readiness.', {
    envelope: o('Signed Ed25519 DSSE v1 RoE envelope'), envelopePath: s('Local signed RoE DSSE JSON path'),
    publicKeyPem: s('Trusted Ed25519 public key PEM'), publicKeyPath: s('Local Ed25519 public key PEM path'),
    nowIso: s('Optional ISO-8601 UTC timestamp'), target: { description: 'Optional target domain, URL, repo, or object' },
    mode: s('Optional defensive mode for target check', { enum: [...ALLOWED_DEFENSIVE_MODES] }),
    evidence: o('Optional 6-framework compliance evidence'), evidencePath: s('Local compliance evidence JSON path'),
    generatedAt: s('Optional ISO-8601 UTC timestamp'), includeMarkdown: b('Include rendered Markdown dossier'),
  }),
  defTool('sovereign_correlate_findings', 'Correlate, deduplicate, and rank external SARIF 2.1.0 logs, authorized manual pentest findings, posture checks, and GateTest AST findings offline, or verify a signed correlated dossier.', {
    gatetestFindings: a({ type: 'object' }, 'GateTest AST/CFG findings'), gatetestFindingsPath: s('Local GateTest findings JSON path'),
    postureFindings: a({ type: 'object' }, 'Passive web posture findings'), postureFindingsPath: s('Local posture findings JSON path'),
    externalSarifDocs: a({ type: 'object' }, 'External SARIF 2.1.0 docs'), externalSarifPaths: a({ type: 'string' }, 'Local SARIF 2.1.0 paths'),
    manualFindings: { description: 'Authorized manual findings array or { items, assessorInfo }' }, manualFindingsPath: s('Local manual findings JSON path'),
    assessorInfo: o('Optional assessor metadata'), subject: s('Optional subject label'), generatedAt: s('Optional ISO-8601 UTC timestamp'),
    envelope: o('Signed DSSE v1 correlated dossier'), envelopePath: s('Local signed DSSE dossier path'),
    publicKeyPem: s('Trusted Ed25519 public key PEM'), publicKeyPath: s('Local Ed25519 public key PEM path'),
    requireVerdict: s('Optional required verdict during verification'), includeMarkdown: b('Include rendered Markdown dossier'),
  }),
]);

const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;
const trimOpt = (v) => (hasText(v) ? v.trim() : undefined);
const jsonResult = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
const errorResult = (message) => ({ content: [{ type: 'text', text: `Error: ${message}` }], isError: true });
const isContained = (rootReal, targetReal) => targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);

function openContained(rawPath, label, rootReal, expectDir, maxBytes = MAX_FILE_BYTES) {
  if (!hasText(rawPath)) return { error: `${label} must be a non-empty path` };
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) return { error: `${label} contains an illegal NUL byte` };
  if (trimmed.split(/[\\/]/).includes('..')) return { error: `${label} path traversal ("..") is refused` };
  const abs = rootReal && !path.isAbsolute(trimmed) ? path.resolve(rootReal, trimmed) : path.resolve(trimmed);
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (expectDir ? !st.isDirectory() : !st.isFile()) return { error: `${label} "${abs}" is not a ${expectDir ? 'directory' : 'regular file'}` };
    const real = fs.realpathSync(abs);
    if (rootReal && !isContained(rootReal, real)) return { error: `${label} "${abs}" escapes allowed workspace root` };
    if (expectDir) return { dir: real };
    if (st.size > maxBytes) return { error: `${label} "${abs}" exceeds ${maxBytes} byte cap` };
    return { text: fs.readFileSync(fd, 'utf8'), path: real };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { error: `${label} symlink refused (O_NOFOLLOW): "${abs}"` };
    return { error: `${expectDir ? 'Cannot access' : 'Failed to read'} ${label} "${abs}": ${(err && (err.code || err.message)) || 'io_error'}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readContainedJson(rawPath, label, rootReal, allowArray = false) {
  const fileRes = openContained(rawPath, label, rootReal, false);
  if (fileRes.error) return fileRes;
  let parsed;
  try { parsed = JSON.parse(fileRes.text); } catch (err) { return { error: `Invalid JSON in ${label} "${fileRes.path}": ${err.message}` }; }
  const ok = allowArray ? (Array.isArray(parsed) || isPlainObj(parsed)) : isPlainObj(parsed);
  return ok ? { value: parsed, path: fileRes.path } : { error: `${label} "${fileRes.path}" must contain a JSON ${allowArray ? 'array or object' : 'object'}` };
}

function resolveWorkspaceRoot(input, opts) {
  const raw = (opts && (opts.workspaceRoot || opts.allowedRoot)) || (input && input.workspaceRoot);
  if (raw === undefined || raw === null || raw === '') return { rootReal: null };
  const res = openContained(raw, 'workspaceRoot', null, true);
  return res.error ? res : { rootReal: res.dir };
}

function loadJsonArg(objVal, pathVal, label, rootReal, allowArray = false) {
  if (objVal !== undefined) {
    const ok = allowArray ? (Array.isArray(objVal) || isPlainObj(objVal)) : isPlainObj(objVal);
    return ok ? { value: objVal } : { error: `${label} must be a JSON ${allowArray ? 'array or object' : 'object'}` };
  }
  return hasText(pathVal) ? readContainedJson(pathVal, `${label}Path`, rootReal, allowArray) : { error: `Provide either "${label}" or "${label}Path"` };
}

function loadEnvelopeAndKey(input, rootReal) {
  const envRes = loadJsonArg(input.envelope, input.envelopePath, 'envelope', rootReal);
  if (envRes.error) return envRes;
  if (hasText(input.publicKeyPem)) return { envelope: envRes.value, pem: input.publicKeyPem };
  if (!hasText(input.publicKeyPath)) return { error: 'Provide either "publicKeyPem" or "publicKeyPath"' };
  const keyRes = openContained(input.publicKeyPath, 'publicKeyPath', rootReal, false);
  return keyRes.error ? keyRes : { envelope: envRes.value, pem: keyRes.text };
}

function handleSovereignWebPostureAudit(args = {}, opts = {}) {
  const input = isPlainObj(args) ? args : {};
  if (input.mode !== undefined && input.mode !== 'offline-snapshot') return errorResult('sovereign_web_posture_audit is strictly offline (mode must be "offline-snapshot")');
  const ws = resolveWorkspaceRoot(input, opts);
  if (ws.error) return errorResult(ws.error);
  let snap;
  if (input.snapshot !== undefined || hasText(input.snapshotPath)) {
    const loaded = loadJsonArg(input.snapshot, input.snapshotPath, 'snapshot', ws.rootReal);
    if (loaded.error) return errorResult(loaded.error);
    snap = { ...loaded.value };
  } else if (['headers', 'cookies', 'corsHeaders', 'tls', 'probeResponses', 'html'].some((k) => input[k] !== undefined)) {
    snap = {
      headers: input.headers, cookies: input.cookies, corsHeaders: input.corsHeaders, tls: input.tls, probeResponses: input.probeResponses,
      html: input.html, target: input.target, now: input.now, requestOrigin: input.requestOrigin, allowedOrigins: input.allowedOrigins, isAuthEndpoint: input.isAuthEndpoint,
    };
  } else {
    return errorResult('Provide "snapshot", "snapshotPath", or passive headers/cookies/tls/probeResponses/html fields');
  }
  if (typeof snap.html === 'string' && !Array.isArray(snap.probeResponses)) {
    snap.probeResponses = [{ path: trimOpt(snap.path) || '/', status: 200, contentType: 'text/html', bodySnippet: snap.html.slice(0, 2048) }];
  }
  const report = evaluateWebPosture(snap, {
    mode: 'offline-snapshot', target: trimOpt(input.target) || snap.target, requestOrigin: input.requestOrigin, allowedOrigins: input.allowedOrigins,
    isAuthEndpoint: input.isAuthEndpoint === true || snap.isAuthEndpoint === true, requireAllDomains: input.requireAllDomains === true, now: trimOpt(input.now) || snap.now,
  });
  return jsonResult(input.includeMarkdown === true ? { ...report, markdown: renderWebPostureMarkdown(report) } : report);
}

function handleSovereignStagingVerify(args = {}, opts = {}) {
  const input = isPlainObj(args) ? args : {};
  const ws = resolveWorkspaceRoot(input, opts);
  if (ws.error) return errorResult(ws.error);
  let dirReal = null;
  if (hasText(input.dir)) {
    const checkedDir = openContained(input.dir, 'dir', ws.rootReal, true);
    if (checkedDir.error) return errorResult(checkedDir.error);
    dirReal = checkedDir.dir;
  }
  const strictOpt = { strict: input.strict === true };
  let wpConfig = null;
  if (input.wpConfigSource !== undefined) {
    if (typeof input.wpConfigSource !== 'string') return errorResult('wpConfigSource must be a string');
    wpConfig = auditWpConfigHardening(input.wpConfigSource, strictOpt);
  } else if (hasText(input.wpConfigPath)) {
    const wpFile = openContained(input.wpConfigPath, 'wpConfigPath', ws.rootReal || dirReal, false);
    if (wpFile.error) return errorResult(wpFile.error);
    wpConfig = auditWpConfigHardening(wpFile.text, strictOpt);
  } else if (dirReal) {
    const autoWp = path.join(dirReal, 'wp-config.php');
    let exists = false;
    try { fs.lstatSync(autoWp); exists = true; } catch (err) { if (err.code !== 'ENOENT') return errorResult(`Cannot inspect wp-config.php: ${err.message}`); }
    if (exists) {
      const wpFile = openContained(autoWp, 'wp-config.php', dirReal, false);
      if (wpFile.error) return errorResult(wpFile.error);
      wpConfig = auditWpConfigHardening(wpFile.text, strictOpt);
    }
  }
  const walkOpts = {};
  if (input.maxFileBytes !== undefined) {
    if (!Number.isInteger(input.maxFileBytes) || input.maxFileBytes < 1) return errorResult('maxFileBytes must be a positive integer');
    walkOpts.maxFileBytes = input.maxFileBytes;
  }
  if (input.excludeDirs !== undefined) {
    if (!Array.isArray(input.excludeDirs) || input.excludeDirs.some((d) => !hasText(d))) return errorResult('excludeDirs must be an array of non-empty strings');
    walkOpts.excludeDirs = input.excludeDirs.map((d) => d.trim());
  }
  let integrity = null;
  if (input.baseline !== undefined || hasText(input.baselinePath)) {
    if (!dirReal) return errorResult('dir is required when verifying a file-integrity baseline');
    const baseRes = loadJsonArg(input.baseline, input.baselinePath, 'baseline', ws.rootReal);
    if (baseRes.error) return errorResult(baseRes.error);
    integrity = verifyIntegrityBaseline(dirReal, baseRes.value, walkOpts);
  } else if (dirReal && (input.buildBaseline === true || !wpConfig)) {
    integrity = buildIntegrityBaseline(dirReal, walkOpts);
  }
  if (!wpConfig && !integrity) return errorResult('Provide "dir", "wpConfigSource", or "wpConfigPath" to verify staging posture');
  const st = [wpConfig && wpConfig.status, integrity && integrity.status].filter(Boolean);
  const verdict = st.includes('BLOCKED') ? 'BLOCKED' : st.includes('NOT CHECKED') ? 'NOT CHECKED' : st.includes('ADVISORY') ? 'ADVISORY' : 'PASSED';
  return jsonResult({ ok: verdict === 'PASSED' || verdict === 'ADVISORY', verdict, status: verdict, dir: dirReal, wpConfig, integrity, findings: [...((wpConfig && wpConfig.findings) || []), ...((integrity && integrity.findings) || [])] });
}

function handleSovereignRoeVerify(args = {}, opts = {}) {
  const input = isPlainObj(args) ? args : {};
  const ws = resolveWorkspaceRoot(input, opts);
  if (ws.error) return errorResult(ws.error);
  const signed = loadEnvelopeAndKey(input, ws.rootReal);
  if (signed.error) return errorResult(signed.error);
  const nowIso = trimOpt(input.nowIso);
  const roe = verifyEngagementScope(signed.envelope, signed.pem, nowIso ? { nowIso } : {});
  let targetAuthorization = null;
  if (input.target !== undefined || input.mode !== undefined) {
    if (input.target === undefined || !hasText(input.mode)) return errorResult('Provide both "target" and "mode" to check target authorization');
    targetAuthorization = isTargetAuthorized(roe, input.target, input.mode.trim(), nowIso);
  }
  let evidence = {};
  if (input.evidence !== undefined || hasText(input.evidencePath)) {
    const evRes = loadJsonArg(input.evidence, input.evidencePath, 'evidence', ws.rootReal);
    if (evRes.error) return errorResult(evRes.error);
    evidence = { ...evRes.value };
  }
  evidence.roeVerified = roe.ok ? { status: 'PASSED', detail: roe.reason } : { status: 'BLOCKED', reason: roe.reason };
  const readiness = buildComplianceReadinessDossier(evidence, { verifiedScope: roe.ok ? roe : null, generatedAt: trimOpt(input.generatedAt) });
  const authOk = !targetAuthorization || targetAuthorization.authorized === true;
  const verdict = !roe.ok ? roe.status : (!authOk ? 'BLOCKED' : readiness.overallStatus);
  return jsonResult({ ok: roe.ok && authOk, verdict, roe, targetAuthorization, readiness, ...(input.includeMarkdown === true ? { markdown: renderComplianceReadinessMarkdown(readiness) } : {}) });
}

function handleSovereignCorrelateFindings(args = {}, opts = {}) {
  const input = isPlainObj(args) ? args : {};
  const ws = resolveWorkspaceRoot(input, opts);
  if (ws.error) return errorResult(ws.error);
  if (input.envelope !== undefined || hasText(input.envelopePath)) {
    const signed = loadEnvelopeAndKey(input, ws.rootReal);
    return signed.error ? errorResult(signed.error) : jsonResult({ mode: 'verify', ...verifyCorrelatedDossier(signed.envelope, signed.pem, trimOpt(input.requireVerdict) ? { requireVerdict: input.requireVerdict.trim() } : {}) });
  }
  const sources = {};
  let provided = 0;
  for (const [k, pk] of [['gatetestFindings', 'gatetestFindingsPath'], ['postureFindings', 'postureFindingsPath'], ['manualFindings', 'manualFindingsPath']]) {
    if (input[k] !== undefined || hasText(input[pk])) {
      const loaded = loadJsonArg(input[k], input[pk], k, ws.rootReal, true);
      if (loaded.error) return errorResult(loaded.error);
      sources[k] = loaded.value;
      provided += 1;
    }
  }
  if (input.externalSarifDocs !== undefined || input.externalSarifPaths !== undefined) {
    if (input.externalSarifDocs !== undefined && !Array.isArray(input.externalSarifDocs)) return errorResult('externalSarifDocs must be an array');
    if (input.externalSarifPaths !== undefined && !Array.isArray(input.externalSarifPaths)) return errorResult('externalSarifPaths must be an array of file paths');
    const docs = [...(input.externalSarifDocs || [])];
    for (const p of input.externalSarifPaths || []) {
      const loaded = readContainedJson(p, 'externalSarifPaths[]', ws.rootReal);
      if (loaded.error) return errorResult(loaded.error);
      docs.push({ sourceLabel: path.basename(loaded.path), doc: loaded.value });
    }
    sources.externalSarifDocs = docs;
    provided += 1;
  }
  if (provided === 0) return errorResult('Provide at least one finding source or a signed envelope to verify');
  const dossier = correlateComplianceFindings(sources, { subject: trimOpt(input.subject), generatedAt: trimOpt(input.generatedAt), assessorInfo: isPlainObj(input.assessorInfo) ? input.assessorInfo : undefined });
  return jsonResult(input.includeMarkdown === true ? { ...dossier, markdown: renderCorrelatedMarkdown(dossier) } : dossier);
}

const HANDLERS = { sovereign_web_posture_audit: handleSovereignWebPostureAudit, sovereign_staging_verify: handleSovereignStagingVerify, sovereign_roe_verify: handleSovereignRoeVerify, sovereign_correlate_findings: handleSovereignCorrelateFindings };
const dispatchPostureMcpTool = (name, args = {}, opts = {}) => (Object.prototype.hasOwnProperty.call(HANDLERS, name) ? HANDLERS[name](args, opts) : null);

module.exports = { POSTURE_MCP_TOOL_NAMES, POSTURE_MCP_TOOLS, dispatchPostureMcpTool, handleSovereignWebPostureAudit, handleSovereignStagingVerify, handleSovereignRoeVerify, handleSovereignCorrelateFindings };
