'use strict';

/**
 * Single-Tenant Loopback Sovereign Audit Console.
 * Zero-dependency, zero-egress, read-only local web console bundled inside the
 * GateTest sovereign appliance. Renders four-state verdicts, offline-verified
 * Ed25519 attestations, CycloneDX 1.6 SBOM/AIBOM counts, and client invariants.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { verifyMergeAttestation } = require('./merge-attestation');
const { verifyWithTrustBundle } = require('./trust-bundle');
const { loadComplianceEvidence, renderComplianceSectionHtml } = require('./sovereign-console-compliance');
const { sanitizeColor } = require('./template-escape');

const LOOPBACK_HOSTS = Object.freeze(new Set(['127.0.0.1', '::1']));
const ALLOWED_METHODS = Object.freeze(new Set(['GET', 'HEAD']));
const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const EVIDENCE_FILES = Object.freeze({
  report: 'report.json',
  attestation: 'attestation.ed25519.json',
  sbom: 'sbom.cdx.json',
  aibom: 'aibom.cdx.json',
  invariants: 'invariants.json',
});
const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'private, no-store',
});

function assertLoopbackHost(host) {
  const normalized = host === undefined || host === null || host === '' ? '127.0.0.1' : String(host).trim();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`Sovereign console refuses non-loopback host "${normalized}"; bind strictly to 127.0.0.1 or ::1`);
  }
  return normalized;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

function isContainedPath(realRoot, realTarget) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realTarget === realRoot || realTarget.startsWith(prefix);
}

/** Read JSON strictly inside `evidenceDir`; refuses traversal and escaping symlinks. */
function readContainedJson(evidenceDir, filename) {
  if (typeof filename !== 'string' || !filename || filename.includes('..') || filename.includes('/') || filename.includes('\\') || path.basename(filename) !== filename) {
    return { status: 'refused', data: null, reason: 'path traversal refused' };
  }
  let realRoot;
  try { realRoot = fs.realpathSync(evidenceDir); }
  catch (err) { return { status: 'missing', data: null, reason: `evidence directory unavailable: ${err.code || err.message}` }; }

  const candidate = path.resolve(realRoot, filename);
  if (!isContainedPath(realRoot, candidate)) {
    return { status: 'refused', data: null, reason: 'resolved path escapes evidence directory' };
  }
  try { fs.lstatSync(candidate); } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', data: null, reason: `${filename} not present` };
    return { status: 'invalid', data: null, reason: `stat failed: ${err.code || err.message}` };
  }

  let realFile;
  try { realFile = fs.realpathSync(candidate); }
  catch (err) { return { status: 'refused', data: null, reason: `symlink resolution failed: ${err.code || err.message}` }; }
  if (!isContainedPath(realRoot, realFile)) {
    return { status: 'refused', data: null, reason: 'symlink escapes evidence directory' };
  }

  let stat;
  try { stat = fs.statSync(realFile); }
  catch (err) { return { status: 'invalid', data: null, reason: `file stat failed: ${err.code || err.message}` }; }
  if (!stat.isFile()) return { status: 'refused', data: null, reason: 'evidence entry is not a regular file' };
  if (stat.size > MAX_EVIDENCE_BYTES) return { status: 'refused', data: null, reason: 'evidence file exceeds size ceiling' };

  try {
    const parsed = JSON.parse(fs.readFileSync(realFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { status: 'invalid', data: null, reason: 'evidence file must contain a JSON object' };
    return { status: 'ok', data: parsed, reason: null };
  } catch (err) {
    return { status: 'invalid', data: null, reason: `invalid JSON: ${err.message}` };
  }
}

function decodeEd25519Signature(sig) {
  if (typeof sig !== 'string' || !sig.trim()) return null;
  const trimmed = sig.trim();
  const buf = /^[0-9a-f]{128}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'base64');
  return buf.length === 64 ? buf : null;
}

function resolveTrustBundle(trustBundleOpts) {
  if (!trustBundleOpts) return { configured: false, bundle: null, error: null };
  if (typeof trustBundleOpts === 'object' && Array.isArray(trustBundleOpts.keys)) {
    return { configured: true, bundle: trustBundleOpts, error: null };
  }
  if (typeof trustBundleOpts === 'object' && trustBundleOpts.trustBundle) {
    return { configured: true, bundle: trustBundleOpts.trustBundle, error: null };
  }
  const bundlePath = typeof trustBundleOpts === 'string'
    ? trustBundleOpts
    : (typeof trustBundleOpts === 'object' ? trustBundleOpts.trustBundlePath : null);
  if (typeof bundlePath === 'string' && bundlePath.trim()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(bundlePath.trim()), 'utf8'));
      return { configured: true, bundle: parsed, error: null };
    } catch (err) {
      return { configured: true, bundle: null, error: `Failed to read trust bundle: ${err.message}` };
    }
  }
  return { configured: false, bundle: null, error: null };
}

function verifyAttestationOffline(attResult, publicKeyPem, trustBundleOpts = null) {
  if (attResult.status === 'refused') return { status: 'BLOCKED', verified: false, reason: attResult.reason, keyId: null, keyStatus: null, algorithm: null };
  if (attResult.status === 'missing') return { status: 'NOT CHECKED', verified: false, reason: 'attestation.ed25519.json not present', keyId: null, keyStatus: null, algorithm: null };
  if (attResult.status !== 'ok') return { status: 'BLOCKED', verified: false, reason: attResult.reason, keyId: null, keyStatus: null, algorithm: null };

  const att = attResult.data;
  const keyId = att.keyId || (att.signatures && att.signatures[0] && att.signatures[0].keyid) || null;
  const algorithm = att.algorithm || 'Ed25519';

  const resolvedBundle = resolveTrustBundle(trustBundleOpts);
  if (resolvedBundle.configured) {
    if (resolvedBundle.error) {
      return { status: 'INVALID', verified: false, reason: resolvedBundle.error, keyId, keyStatus: null, algorithm };
    }
    const tbRes = verifyWithTrustBundle(att, resolvedBundle.bundle);
    if (tbRes.ok) {
      return { status: 'VERIFIED', verified: true, reason: tbRes.reason, keyId: tbRes.keyId || keyId, keyStatus: tbRes.keyStatus || 'active', algorithm };
    }
    if (tbRes.status === 'revoked') {
      return { status: 'REVOKED', verified: false, reason: tbRes.reason, keyId: tbRes.keyId || keyId, keyStatus: 'revoked', algorithm };
    }
    return { status: 'INVALID', verified: false, reason: tbRes.reason, keyId: tbRes.keyId || keyId, keyStatus: tbRes.keyStatus || null, algorithm };
  }

  if (!publicKeyPem) {
    return { status: 'NOT CHECKED', verified: false, reason: 'public key not configured for offline Ed25519 verification', keyId, keyStatus: null, algorithm };
  }

  if (att.payloadType === 'application/vnd.in-toto+json' && Array.isArray(att.signatures)) {
    const dsseRes = verifyMergeAttestation(att, publicKeyPem);
    return dsseRes.ok
      ? { status: 'VERIFIED', verified: true, reason: dsseRes.reason, keyId: dsseRes.keyId || keyId, keyStatus: null, algorithm }
      : { status: 'INVALID', verified: false, reason: dsseRes.reason, keyId, keyStatus: null, algorithm };
  }

  const sigBuf = decodeEd25519Signature(att.signature || (att.signatures && att.signatures[0] && att.signatures[0].sig) || null);
  if (!sigBuf) return { status: 'INVALID', verified: false, reason: 'missing or malformed 64-byte Ed25519 signature', keyId, keyStatus: null, algorithm };

  const candidates = [];
  if (typeof att.canonicalPayload === 'string') candidates.push(Buffer.from(att.canonicalPayload, 'utf8'));
  if (att.payload !== undefined) {
    if (typeof att.payload === 'string') candidates.push(Buffer.from(att.payload, 'utf8'));
    else if (att.payload && typeof att.payload === 'object') {
      candidates.push(Buffer.from(canonicalJson(att.payload), 'utf8'));
      candidates.push(Buffer.from(JSON.stringify(att.payload), 'utf8'));
    }
  } else {
    const unsigned = { ...att };
    delete unsigned.signature;
    candidates.push(Buffer.from(canonicalJson(unsigned), 'utf8'));
  }

  let verified = false;
  try {
    for (const msgBuf of candidates) {
      if (crypto.verify(null, msgBuf, publicKeyPem, sigBuf)) { verified = true; break; }
    }
  } catch (err) {
    return { status: 'INVALID', verified: false, reason: `Ed25519 verification error: ${err.message}`, keyId, keyStatus: null, algorithm };
  }
  return verified
    ? { status: 'VERIFIED', verified: true, reason: 'Ed25519 signature verified offline', keyId, keyStatus: null, algorithm }
    : { status: 'INVALID', verified: false, reason: 'Ed25519 signature verification failed', keyId, keyStatus: null, algorithm };
}

function summarizeCdx(result) {
  if (result.status !== 'ok') {
    return { status: result.status === 'refused' ? 'BLOCKED' : 'NOT CHECKED', present: false, reason: result.reason, bomFormat: null, specVersion: null, componentCount: 0, dependencyCount: 0 };
  }
  const doc = result.data;
  return {
    status: 'PRESENT',
    present: true,
    reason: null,
    bomFormat: doc.bomFormat || 'CycloneDX',
    specVersion: doc.specVersion || '1.6',
    componentCount: Array.isArray(doc.components) ? doc.components.length : 0,
    dependencyCount: Array.isArray(doc.dependencies) ? doc.dependencies.length : 0,
  };
}

function extractFindings(reportData, invData) {
  const out = [];
  if (reportData && Array.isArray(reportData.findings)) {
    for (const f of reportData.findings) {
      if (!f || typeof f !== 'object') continue;
      out.push({ rule: f.rule || f.name || f.id || 'unnamed-rule', severity: f.severity || 'warning', standing: f.standing || 'unspecified', file: f.file || '', line: f.line || null, message: f.message || '' });
    }
  } else if (reportData && Array.isArray(reportData.results)) {
    for (const mod of reportData.results) {
      for (const c of (mod && mod.checks) || []) {
        if (!c || c.passed || c.suppressed) continue;
        out.push({ rule: `${mod.module || 'scan'}:${c.name || 'check'}`, severity: c.severity || 'warning', standing: c.standing || 'unspecified', file: c.file || '', line: c.line || null, message: c.message || '' });
      }
    }
  }
  if (invData && Array.isArray(invData.findings)) {
    for (const f of invData.findings) {
      if (!f || typeof f !== 'object') continue;
      out.push({ rule: f.ruleId || f.rule || 'invariant', severity: f.severity || 'warning', standing: f.standing || 'unproven', file: f.file || '', line: f.line || null, message: f.message || '' });
    }
  }
  return out;
}

function deriveVerdict(reportRes, findings, refusedFiles) {
  if (refusedFiles.length > 0) return 'BLOCKED';
  if (reportRes.status !== 'ok') return 'NOT CHECKED';
  const r = reportRes.data;
  if (r.summary && r.summary.nothingChecked === true) return 'NOT CHECKED';
  if (r.summary && r.summary.enforcing === false) return 'ADVISORY';
  const raw = String(r.verdict || (r.gatetest && r.gatetest.gateStatus) || r.gateStatus || (r.summary && r.summary.gateStatus) || '').trim().toUpperCase();
  if (raw === 'PASSED' || raw === 'PASS') return 'PASSED';
  if (raw === 'BLOCKED' || raw === 'FAILED' || raw === 'FAIL') return 'BLOCKED';
  if (raw === 'ADVISORY' || raw === 'WARNING' || raw === 'WARN') return 'ADVISORY';
  if (raw === 'NOT_CHECKED' || raw === 'NOT CHECKED' || raw === 'PARTIAL') return 'NOT CHECKED';
  if (findings.some((f) => f.severity === 'error' || f.severity === 'critical')) return 'BLOCKED';
  return findings.length > 0 ? 'ADVISORY' : 'NOT CHECKED';
}

function loadEvidence(evidenceDir, publicKeyPem, trustBundleOpts = null) {
  const raw = {
    report: readContainedJson(evidenceDir, EVIDENCE_FILES.report),
    attestation: readContainedJson(evidenceDir, EVIDENCE_FILES.attestation),
    sbom: readContainedJson(evidenceDir, EVIDENCE_FILES.sbom),
    aibom: readContainedJson(evidenceDir, EVIDENCE_FILES.aibom),
    invariants: readContainedJson(evidenceDir, EVIDENCE_FILES.invariants),
  };
  const refusedFiles = Object.entries(raw)
    .filter(([, r]) => r.status === 'refused')
    .map(([key, r]) => ({ file: EVIDENCE_FILES[key], reason: r.reason }));
  const findings = extractFindings(raw.report.data, raw.invariants.data);
  const invData = raw.invariants.data;
  return {
    ok: true,
    mode: 'sovereign-loopback',
    evidenceDir: path.resolve(evidenceDir),
    verdict: deriveVerdict(raw.report, findings, refusedFiles),
    timestamp: (raw.report.data && ((raw.report.data.gatetest && raw.report.data.gatetest.timestamp) || raw.report.data.timestamp)) || null,
    attestation: verifyAttestationOffline(raw.attestation, publicKeyPem, trustBundleOpts),
    sbom: summarizeCdx(raw.sbom),
    aibom: summarizeCdx(raw.aibom),
    invariants: {
      status: raw.invariants.status === 'ok' ? 'PRESENT' : (raw.invariants.status === 'refused' ? 'BLOCKED' : 'NOT CHECKED'),
      packName: invData ? (invData.packName || 'custom-invariants') : null,
      verifiedRules: invData && invData.verification && Array.isArray(invData.verification.verified) ? invData.verification.verified.length : 0,
      unprovenRules: invData && invData.verification && Array.isArray(invData.verification.unproven) ? invData.verification.unproven.length : 0,
      findingCount: invData && Array.isArray(invData.findings) ? invData.findings.length : 0,
    },
    findingCount: findings.length,
    findings,
    refusedFiles,
  };
}

function verdictTone(verdict) {
  if (verdict === 'PASSED') return '#22c55e';
  if (verdict === 'BLOCKED') return '#ef4444';
  if (verdict === 'ADVISORY') return '#f59e0b';
  return '#94a3b8';
}

function renderDashboardHtml(ev, compliance = null) {
  const tone = verdictTone(ev.verdict);
  const alertBanner = ev.refusedFiles.length > 0
    ? `<section class="alert"><strong>Containment Refusal:</strong> ${ev.refusedFiles.map((x) => `${escapeHtml(x.file)} (${escapeHtml(x.reason)})`).join('; ')}</section>`
    : '';
  const complianceHtml = compliance ? renderComplianceSectionHtml(compliance, escapeHtml) : '';
  const rows = ev.findings.length === 0
    ? '<tr><td colspan="5" class="muted">No findings recorded in current evidence bundle.</td></tr>'
    : ev.findings.map((f) => {
      const loc = f.file ? `${escapeHtml(f.file)}${f.line ? `:${escapeHtml(f.line)}` : ''}` : '-';
      return `<tr><td><code>${escapeHtml(f.rule)}</code></td><td>${escapeHtml(f.severity)}</td><td>${escapeHtml(f.standing)}</td><td><code>${loc}</code></td><td>${escapeHtml(f.message)}</td></tr>`;
    }).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>GateTest Sovereign Audit Console</title>
<style>
  :root{color-scheme:dark}body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0}
  main{max-width:1120px;margin:0 auto;padding:32px 24px 56px}header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #1e293b;padding-bottom:16px;margin-bottom:24px;gap:16px;flex-wrap:wrap}
  h1{margin:0;font-size:22px}.badge{display:inline-block;padding:6px 14px;border-radius:999px;font-weight:700;font-size:13px;background:#1e293b;border:1px solid ${sanitizeColor(tone)};color:${sanitizeColor(tone)}}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin-bottom:24px}.card{background:#111827;border:1px solid #1f2937;border-radius:10px;padding:16px}
  .label{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#94a3b8;margin-bottom:8px}.val{font-size:20px;font-weight:700;margin-bottom:6px}.muted{color:#94a3b8;font-size:13px}
  .alert{background:#3f1218;border:1px solid #ef4444;color:#fecaca;padding:12px 16px;border-radius:8px;margin-bottom:20px;font-size:14px}
  table{width:100%;border-collapse:collapse;background:#111827;border:1px solid #1f2937;border-radius:10px;overflow:hidden}
  th,td{text-align:left;padding:12px 14px;border-bottom:1px solid #1f2937;font-size:13px;vertical-align:top}th{background:#0f172a;color:#cbd5e1;font-size:12px;text-transform:uppercase}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
</style></head><body><main>
  <header><div><h1>GateTest Sovereign Audit Console</h1><div class="muted">Loopback-Only · Zero-Egress · Read-Only · Evidence: <code>${escapeHtml(ev.evidenceDir)}</code></div></div><span class="badge">${escapeHtml(ev.verdict)}</span></header>
  ${alertBanner}
  <section class="grid">
    <article class="card"><div class="label">Four-State Verdict</div><div class="val" style="color:${sanitizeColor(tone)}">${escapeHtml(ev.verdict)}</div><div class="muted">${ev.timestamp ? `Timestamp: ${escapeHtml(ev.timestamp)}` : 'Timestamp not recorded'}</div></article>
    <article class="card"><div class="label">Ed25519 Attestation</div><div class="val">${escapeHtml(ev.attestation.status)}</div><div class="muted">${escapeHtml(ev.attestation.reason)}${ev.attestation.keyId ? ` · Key ${escapeHtml(ev.attestation.keyId)}` : ''}${ev.attestation.keyStatus ? ` · Status: ${escapeHtml(ev.attestation.keyStatus)}` : ''}</div></article>
    <article class="card"><div class="label">CycloneDX 1.6 SBOM / AIBOM</div><div class="val">${escapeHtml(ev.sbom.componentCount)} SBOM · ${escapeHtml(ev.aibom.componentCount)} AIBOM</div><div class="muted">SBOM: ${escapeHtml(ev.sbom.status)} (${escapeHtml(ev.sbom.specVersion || 'n/a')}) · AIBOM: ${escapeHtml(ev.aibom.status)} (${escapeHtml(ev.aibom.specVersion || 'n/a')})</div></article>
    <article class="card"><div class="label">Client Invariants</div><div class="val">${escapeHtml(ev.invariants.verifiedRules)} Verified</div><div class="muted">${escapeHtml(ev.invariants.status)}${ev.invariants.packName ? ` · ${escapeHtml(ev.invariants.packName)}` : ''} · ${escapeHtml(ev.invariants.findingCount)} findings</div></article>
  </section>
  ${complianceHtml}
  <section><table><thead><tr><th>Rule</th><th>Severity</th><th>Standing</th><th>Location</th><th>Message</th></tr></thead><tbody>${rows}</tbody></table></section>
</main></body></html>`;
}

function sendResponse(res, method, statusCode, contentType, body, extraHeaders = {}) {
  const payload = Buffer.from(body, 'utf8');
  res.writeHead(statusCode, { ...SECURITY_HEADERS, ...extraHeaders, 'Content-Type': contentType, 'Content-Length': payload.length });
  if (method === 'HEAD') { res.end(); return; }
  res.end(payload);
}

/** Create a strictly loopback-only, read-only Sovereign Audit Console server. */
function createSovereignConsoleServer(options = {}) {
  if (!options || typeof options.evidenceDir !== 'string' || !options.evidenceDir.trim()) {
    throw new Error('createSovereignConsoleServer requires an explicit evidenceDir string');
  }
  const host = assertLoopbackHost(options.host);
  const port = options.port === undefined ? 0 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${options.port}"; expected integer 0..65535`);
  }
  const evidenceDir = path.resolve(options.evidenceDir);
  let publicKeyPem = typeof options.publicKeyPem === 'string' && options.publicKeyPem.trim() ? options.publicKeyPem : null;
  if (!publicKeyPem && typeof options.publicKeyPath === 'string' && options.publicKeyPath.trim()) {
    publicKeyPem = fs.readFileSync(path.resolve(options.publicKeyPath.trim()), 'utf8');
  }
  const trustBundleOpts = options.trustBundle
    ? { trustBundle: options.trustBundle }
    : (typeof options.trustBundlePath === 'string' && options.trustBundlePath.trim()
      ? { trustBundlePath: path.resolve(options.trustBundlePath.trim()) }
      : null);

  const server = http.createServer((req, res) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      sendResponse(res, method, 405, 'application/json; charset=utf-8', JSON.stringify({ error: 'Method Not Allowed', allowed: ['GET', 'HEAD'] }), { Allow: 'GET, HEAD' });
      return;
    }
    let pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname; }
    catch (err) { sendResponse(res, method, 400, 'application/json; charset=utf-8', JSON.stringify({ error: 'Bad Request', reason: err.message })); return; }

    if (pathname === '/healthz') {
      sendResponse(res, method, 200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, mode: 'sovereign-loopback', evidenceDir }));
      return;
    }
    if (pathname === '/api/evidence') {
      sendResponse(res, method, 200, 'application/json; charset=utf-8', JSON.stringify(loadEvidence(evidenceDir, publicKeyPem, trustBundleOpts)));
      return;
    }
    if (pathname === '/api/compliance') {
      sendResponse(res, method, 200, 'application/json; charset=utf-8', JSON.stringify(loadComplianceEvidence(evidenceDir, publicKeyPem)));
      return;
    }
    if (pathname === '/') {
      const ev = loadEvidence(evidenceDir, publicKeyPem, trustBundleOpts);
      const compliance = loadComplianceEvidence(evidenceDir, publicKeyPem);
      sendResponse(res, method, 200, 'text/html; charset=utf-8', renderDashboardHtml(ev, compliance));
      return;
    }
    sendResponse(res, method, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'Not Found' }));
  });

  const origListen = server.listen.bind(server);
  server.listen = (...args) => {
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      return origListen({ ...args[0], host: assertLoopbackHost(args[0].host || host) });
    }
    const listenPort = typeof args[0] === 'number' ? args[0] : port;
    const listenHost = typeof args[1] === 'string' ? assertLoopbackHost(args[1]) : host;
    const cb = typeof args[1] === 'function' ? args[1] : args[2];
    return cb ? origListen(listenPort, listenHost, cb) : origListen(listenPort, listenHost);
  };
  return server;
}

function startSovereignConsole(options = {}) {
  const host = assertLoopbackHost(options.host);
  const port = options.port === undefined ? 0 : Number(options.port);
  const server = createSovereignConsoleServer({ ...options, host, port });
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      const urlHost = host.includes(':') ? `[${host}]` : host;
      resolve({ server, host, port: boundPort, url: `http://${urlHost}:${boundPort}`, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

module.exports = {
  LOOPBACK_HOSTS, SECURITY_HEADERS, EVIDENCE_FILES, assertLoopbackHost, escapeHtml, canonicalJson,
  readContainedJson, verifyAttestationOffline, loadEvidence, renderDashboardHtml, createSovereignConsoleServer, startSovereignConsole,
};
