'use strict';

/**
 * Zero-Egress Offline Enterprise SIEM & OCSF v1.3.0 Compliance Exporter.
 *
 * Pure offline serializer converting GateTest scan reports into:
 *   1. ArcSight CEF 0 (`toCefEvents`)
 *   2. IBM QRadar LEEF 2.0 (`toLeefEvents`)
 *   3. Splunk HEC offline NDJSON (`toSplunkHecNdjson`)
 *   4. OCSF v1.3.0 Security Finding (`toOcsfFindings`, class_uid 2001)
 *   5. Symlink-safe atomic file writer (`writeSiemExport`, O_NOFOLLOW + fstatSync)
 *
 * Zero external dependencies, zero network calls, strict log-injection
 * sanitization, and four-state honesty (`PASSED` / `BLOCKED` / `ADVISORY` / `NOT CHECKED`).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PKG_VERSION = require('../../package.json').version;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const CEF_VENDOR = 'GateTest';
const CEF_PRODUCT = 'SovereignAppliance';
const OCSF_VERSION = '1.3.0';
const OCSF_PRODUCT_NAME = 'GateTest Sovereign Appliance';
const OCSF_VENDOR_NAME = 'GateTest';
const SPLUNK_SOURCE = 'gatetest:sovereign';
const SPLUNK_SOURCETYPE = 'gatetest:security:finding';
const VALID_FORMATS = Object.freeze(new Set(['cef', 'leef', 'splunk-hec', 'ocsf']));

const CEF_SEV_BY_LEVEL = Object.freeze({ critical: 10, high: 8, medium: 5, low: 3, info: 1 });
const CEF_SEV_BY_VERDICT = Object.freeze({ BLOCKED: 8, 'NOT CHECKED': 5, ADVISORY: 4, PASSED: 1 });
const OCSF_SEV_BY_LEVEL = Object.freeze({
  critical: { id: 5, label: 'Critical' }, high: { id: 4, label: 'High' },
  medium: { id: 3, label: 'Medium' }, low: { id: 2, label: 'Low' }, info: { id: 1, label: 'Informational' },
});
const OCSF_SEV_BY_VERDICT = Object.freeze({
  BLOCKED: { id: 4, label: 'High' }, ADVISORY: { id: 3, label: 'Medium' },
  'NOT CHECKED': { id: 0, label: 'Unknown' }, PASSED: { id: 1, label: 'Informational' },
});

const RULE_CWE_HINTS = Object.freeze([
  [/(?:sqli|sql-query|sql-injection|wpdb-sqli)/i, 'CWE-89'],
  [/(?:dom-inject|xss|innerhtml|dangerouslysetinnerhtml)/i, 'CWE-79'],
  [/(?:ssrf|server-side-request)/i, 'CWE-918'],
  [/(?:command-exec|command-injection|shell-exec|child-process)/i, 'CWE-78'],
  [/(?:path-traversal|zip-slip|symlink)/i, 'CWE-22'],
  [/(?:secret|credential|api-key|private-key|token-leak)/i, 'CWE-798'],
  [/(?:auth-bypass|missing-auth|idor|access-scope|tenant|rls)/i, 'CWE-862'],
  [/(?:deserial|unserialize|pickle|yaml-load)/i, 'CWE-502'],
  [/(?:prototype-pollution|proto-pollut)/i, 'CWE-1321'],
  [/(?:race-condition|toctou)/i, 'CWE-367'],
  [/(?:tls-bypass|reject-unauthorized|insecure-tls)/i, 'CWE-295'],
  [/(?:unsafe-eval|code-eval|code-injection)/i, 'CWE-95'],
  [/(?:cookie-security|insecure-cookie)/i, 'CWE-614'],
  [/(?:csrf|cross-site-request)/i, 'CWE-352'],
  [/(?:xxe|xml-external)/i, 'CWE-611'],
  [/(?:open-redirect)/i, 'CWE-601'],
  [/(?:redos|catastrophic-backtrack)/i, 'CWE-1333'],
]);

const toStr = (v) => (v === null || v === undefined ? '' : String(v));

/** Escape CEF header field: strip CR/LF/control chars, escape `\` and `|`. */
function escapeCefHeader(str) {
  return toStr(str).replace(/[\x00-\x1f\x7f]/g, '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/** Escape CEF extension value: escape `\` and `=`, neutralize CR/LF to literal `\n`, strip control chars. */
function escapeCefExtension(str) {
  return toStr(str)
    .replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/\r\n|\r|\n/g, '\\n')
    .replace(/\t/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
}

/** Escape LEEF 2.0 tab-delimited value: escape `\`, tabs, CR, LF, and strip remaining control chars. */
function escapeLeefValue(str) {
  return toStr(str)
    .replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

function parseTimestamp(rawTs, fallbackTs) {
  const candidate = rawTs !== undefined && rawTs !== null ? rawTs : fallbackTs;
  if (candidate instanceof Date && Number.isFinite(candidate.getTime())) {
    return { iso: candidate.toISOString(), ms: candidate.getTime() };
  }
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    const ms = candidate < 1e12 ? Math.round(candidate * 1000) : Math.round(candidate);
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (typeof candidate === 'string' && candidate.trim()) {
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) return { iso: new Date(parsed).toISOString(), ms: parsed };
  }
  const now = Date.now();
  return { iso: new Date(now).toISOString(), ms: now };
}

function normalizeSeverity(raw, isBlocking) {
  const s = toStr(raw).toLowerCase().trim();
  if (s === 'critical' || s === 'fatal') return 'critical';
  if (s === 'high' || s === 'error' || s === 'blocker') return 'high';
  if (s === 'medium' || s === 'moderate' || s === 'warn' || s === 'warning') return 'medium';
  if (s === 'low') return 'low';
  if (s === 'info' || s === 'informational' || s === 'note') return 'info';
  return isBlocking ? 'high' : 'medium';
}

function isBlockingFinding(f) {
  return Boolean(f && typeof f === 'object' && (
    f.blocking === true || f.standing === 'blocking'
    || (f.decision && f.decision.effect === 'block')
    || /^(?:critical|fatal|error|blocker)$/i.test(toStr(f.severity).trim())
  ));
}

function resolveCwe(finding, ruleId) {
  const raw = finding.cwe || finding.cweId || (Array.isArray(finding.cwes) && finding.cwes[0]) || null;
  if (raw) {
    const s = toStr(raw).trim();
    if (/^\d+$/.test(s)) return `CWE-${s}`;
    return /^CWE-\d+$/i.test(s) ? s.toUpperCase() : s;
  }
  for (const [re, cwe] of RULE_CWE_HINTS) { if (re.test(ruleId)) return cwe; }
  return null;
}

function collectNotCheckedModules(scanResult) {
  const seen = new Set();
  const out = [];
  const add = (val) => {
    const label = typeof val === 'string'
      ? val.trim()
      : (val && typeof val === 'object' ? toStr(val.module || val.name || val.path || val.id).trim() : '');
    if (label && !seen.has(label)) { seen.add(label); out.push(label); }
  };
  if (!scanResult || typeof scanResult !== 'object') return out;
  for (const list of [scanResult.notCheckedModules, scanResult.notChecked, scanResult.deferred]) {
    if (Array.isArray(list)) list.forEach(add);
  }
  if (Array.isArray(scanResult.results)) {
    for (const r of scanResult.results) {
      if (r && /^(?:skipped|not[-_ ]?checked)$/i.test(toStr(r.status).trim())) add(r.module || r.name);
    }
  }
  return out;
}

function collectFindings(scanResult) {
  const raw = [];
  if (scanResult && typeof scanResult === 'object') {
    if (Array.isArray(scanResult.findings)) {
      for (const f of scanResult.findings) { if (f && typeof f === 'object') raw.push(f); }
    } else if (Array.isArray(scanResult.results)) {
      for (const r of scanResult.results) {
        if (!r || !Array.isArray(r.checks)) continue;
        for (const c of r.checks) { if (c && c.passed === false) raw.push({ module: r.module, ...c }); }
      }
    }
  }
  return raw.map((f, idx) => {
    const ruleId = toStr(f.ruleId || f.rule || f.id || f.name || `finding-${idx + 1}`).trim() || `finding-${idx + 1}`;
    const blocking = isBlockingFinding(f);
    const n = f.line === null || f.line === undefined || f.line === '' ? NaN : Number(f.line);
    return {
      ruleId,
      filePath: toStr(f.filePath || f.file || f.path || '').replace(/\\/g, '/').replace(/^\.\/+/, ''),
      line: Number.isFinite(n) && n >= 1 ? Math.floor(n) : null,
      cwe: resolveCwe(f, ruleId),
      severity: normalizeSeverity(f.severity, blocking),
      blocking,
      suppressed: f.suppressed === true,
      standing: f.standing || (blocking ? 'blocking' : 'advisory'),
      module: f.module || f.prover || null,
      message: toStr(f.message || f.description || `Policy finding triggered by ${ruleId}`),
    };
  });
}

function deriveVerdict(scanResult, findings, notCheckedModules) {
  if (!scanResult || typeof scanResult !== 'object') return 'NOT CHECKED';
  const incomplete = scanResult.nothingChecked === true || Boolean(scanResult.interrupted)
    || scanResult.budgetLimited === true || scanResult.reportOnly === true;
  const raw = toStr(scanResult.verdict || scanResult.gateStatus).toUpperCase().trim().replace(/_/g, ' ');
  const hasBlockers = findings.some((f) => f.blocking && !f.suppressed)
    || (typeof scanResult.blockingFailures === 'number' && scanResult.blockingFailures > 0);
  if (raw === 'BLOCKED' || raw === 'FAILED' || raw === 'FAIL' || hasBlockers || scanResult.passed === false) return 'BLOCKED';
  if (incomplete || raw === 'NOT CHECKED' || raw === 'INCOMPLETE' || notCheckedModules.length > 0) return 'NOT CHECKED';
  if (raw === 'ADVISORY' || raw === 'WARN' || raw === 'WARNING' || findings.some((f) => !f.suppressed)) return 'ADVISORY';
  if (raw === 'PASSED' || raw === 'PASS' || scanResult.passed === true || Array.isArray(scanResult.findings)) return 'PASSED';
  return 'NOT CHECKED';
}

function normalizeContext(scanResult, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const sr = scanResult && typeof scanResult === 'object' ? scanResult : null;
  const findings = collectFindings(sr);
  const notCheckedModules = collectNotCheckedModules(sr);
  return {
    findings,
    notCheckedModules,
    verdict: deriveVerdict(sr, findings, notCheckedModules),
    ts: parseTimestamp(safeOpts.timestamp, sr && sr.timestamp),
    repo: toStr(safeOpts.repo || (sr && sr.repo) || '').trim(),
    commitSha: toStr(safeOpts.commitSha || (sr && sr.commitSha) || '').trim(),
    attestationDigest: toStr(
      safeOpts.attestationDigest || (sr && (sr.attestationDigest || (sr.attestation && sr.attestation.digest))) || '',
    ).trim(),
    deviceVersion: toStr(safeOpts.deviceVersion || PKG_VERSION).trim() || PKG_VERSION,
    host: toStr(safeOpts.host || 'gatetest-appliance').trim() || 'gatetest-appliance',
    index: safeOpts.index ? toStr(safeOpts.index).trim() : '',
  };
}

const formatPairs = (pairs, esc, sep) => pairs
  .filter(([, v]) => v !== null && v !== undefined && v !== '')
  .map(([k, v]) => `${k}=${esc(v)}`)
  .join(sep);

function buildSummaryMessage(ctx) {
  const base = `GateTest verdict=${ctx.verdict} findings=${ctx.findings.length} notChecked=${ctx.notCheckedModules.length}`;
  return ctx.notCheckedModules.length > 0 ? `${base} unexecuted=[${ctx.notCheckedModules.join(',')}]` : base;
}

const deterministicUid = (seed) => `gt-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;

/** Serialize a scan result into ArcSight CEF 0 lines: 1 summary gate-verdict event + 1 event per finding. */
function toCefEvents(scanResult, opts = {}) {
  const ctx = normalizeContext(scanResult, opts);
  const ver = escapeCefHeader(ctx.deviceVersion);
  const verdictSig = `gatetest:verdict:${ctx.verdict.replace(/\s+/g, '_')}`;
  const summaryExt = formatPairs([
    ['rt', ctx.ts.ms], ['cat', 'gate-verdict'], ['outcome', ctx.verdict], ['cnt', ctx.findings.length],
    ['dhost', ctx.repo],
    ['cs1', ctx.attestationDigest], ['cs1Label', ctx.attestationDigest ? 'attestationDigest' : ''],
    ['cs2', ctx.commitSha], ['cs2Label', ctx.commitSha ? 'commitSha' : ''],
    ['cs3', ctx.notCheckedModules.join(',')], ['cs3Label', ctx.notCheckedModules.length > 0 ? 'notCheckedModules' : ''],
    ['cn1', ctx.notCheckedModules.length], ['cn1Label', 'notCheckedCount'],
    ['msg', buildSummaryMessage(ctx)],
  ], escapeCefExtension, ' ');

  const lines = [
    `CEF:0|${CEF_VENDOR}|${CEF_PRODUCT}|${ver}|${escapeCefHeader(verdictSig)}|${escapeCefHeader(`Gate Verdict: ${ctx.verdict}`)}|${CEF_SEV_BY_VERDICT[ctx.verdict] ?? 5}|${summaryExt}`,
  ];
  for (const f of ctx.findings) {
    const ext = formatPairs([
      ['rt', ctx.ts.ms], ['cat', 'security-finding'], ['outcome', ctx.verdict],
      ['filePath', f.filePath], ['cn1', f.line !== null ? f.line : 0], ['cn1Label', 'line'],
      ['cs1', ctx.attestationDigest], ['cs1Label', ctx.attestationDigest ? 'attestationDigest' : ''],
      ['cs2', f.ruleId], ['cs2Label', 'ruleId'], ['cs3', f.cwe || ''], ['cs3Label', f.cwe ? 'cwe' : ''],
      ['cs4', f.severity], ['cs4Label', 'severity'],
      ['cs5', ctx.commitSha], ['cs5Label', ctx.commitSha ? 'commitSha' : ''],
      ['dhost', ctx.repo], ['msg', f.message],
    ], escapeCefExtension, ' ');
    lines.push(`CEF:0|${CEF_VENDOR}|${CEF_PRODUCT}|${ver}|${escapeCefHeader(f.ruleId)}|${escapeCefHeader(f.ruleId)}|${CEF_SEV_BY_LEVEL[f.severity] ?? 5}|${ext}`);
  }
  return lines;
}

/** Serialize a scan result into IBM QRadar LEEF 2.0 tab-delimited lines: 1 summary + 1 per finding. */
function toLeefEvents(scanResult, opts = {}) {
  const ctx = normalizeContext(scanResult, opts);
  const ver = escapeCefHeader(ctx.deviceVersion);
  const verdictId = `gatetest:verdict:${ctx.verdict.replace(/\s+/g, '_')}`;
  const summaryKv = formatPairs([
    ['devTime', ctx.ts.iso], ['cat', 'gate-verdict'], ['verdict', ctx.verdict],
    ['sev', CEF_SEV_BY_VERDICT[ctx.verdict] ?? 5], ['findingCount', ctx.findings.length],
    ['notCheckedCount', ctx.notCheckedModules.length], ['notCheckedModules', ctx.notCheckedModules.join(',')],
    ['repo', ctx.repo], ['commitSha', ctx.commitSha], ['attestationDigest', ctx.attestationDigest],
    ['msg', buildSummaryMessage(ctx)],
  ], escapeLeefValue, '\t');

  const lines = [`LEEF:2.0|${CEF_VENDOR}|${CEF_PRODUCT}|${ver}|${escapeCefHeader(verdictId)}|${summaryKv}`];
  for (const f of ctx.findings) {
    const kv = formatPairs([
      ['devTime', ctx.ts.iso], ['cat', 'security-finding'], ['verdict', ctx.verdict],
      ['sev', CEF_SEV_BY_LEVEL[f.severity] ?? 5], ['severity', f.severity], ['ruleId', f.ruleId],
      ['filePath', f.filePath], ['line', f.line !== null ? f.line : 0], ['cwe', f.cwe || ''],
      ['repo', ctx.repo], ['commitSha', ctx.commitSha], ['attestationDigest', ctx.attestationDigest],
      ['msg', f.message],
    ], escapeLeefValue, '\t');
    lines.push(`LEEF:2.0|${CEF_VENDOR}|${CEF_PRODUCT}|${ver}|${escapeCefHeader(f.ruleId)}|${kv}`);
  }
  return lines;
}

/** Serialize a scan result into Splunk HEC-compatible offline NDJSON records (zero network calls). */
function toSplunkHecNdjson(scanResult, opts = {}) {
  const ctx = normalizeContext(scanResult, opts);
  const timeSec = Number((ctx.ts.ms / 1000).toFixed(3));
  const envelope = (event) => {
    const rec = { time: timeSec, host: ctx.host, source: SPLUNK_SOURCE, sourcetype: SPLUNK_SOURCETYPE, event };
    if (ctx.index) rec.index = ctx.index;
    return JSON.stringify(rec);
  };
  const shared = {
    verdict: ctx.verdict, repo: ctx.repo || null, commitSha: ctx.commitSha || null,
    attestationDigest: ctx.attestationDigest || null, notCheckedModules: ctx.notCheckedModules,
    deviceVersion: ctx.deviceVersion,
  };
  const lines = [envelope({
    eventType: 'gate-verdict', ...shared, findingCount: ctx.findings.length,
    notCheckedCount: ctx.notCheckedModules.length, message: buildSummaryMessage(ctx),
  })];
  for (const f of ctx.findings) {
    lines.push(envelope({
      eventType: 'finding', ...shared, ruleId: f.ruleId, filePath: f.filePath, line: f.line,
      cwe: f.cwe, severity: f.severity, standing: f.standing, module: f.module, message: f.message,
    }));
  }
  return lines.join('\n');
}

function buildOcsfRecord(ctx, spec) {
  const rec = {
    class_uid: 2001, class_name: 'Security Finding', category_uid: 2, category_name: 'Findings',
    activity_id: 1, activity_name: 'Create', type_uid: 200101, type_name: 'Security Finding: Create',
    time: ctx.ts.ms, severity_id: spec.sev.id, severity: spec.sev.label,
    status_id: spec.statusId, status: spec.status, message: spec.message,
    metadata: {
      version: OCSF_VERSION, uid: spec.uid,
      product: { name: OCSF_PRODUCT_NAME, vendor_name: OCSF_VENDOR_NAME, version: ctx.deviceVersion },
    },
    finding_info: { uid: spec.uid, title: spec.title, desc: spec.message, types: spec.types, created_time: ctx.ts.ms },
    resources: spec.resources,
    unmapped: spec.unmapped,
  };
  if (spec.vulnerabilities) rec.vulnerabilities = spec.vulnerabilities;
  return rec;
}

/** Serialize a scan result into OCSF v1.3.0 Security Finding objects (class_uid 2001). */
function toOcsfFindings(scanResult, opts = {}) {
  const ctx = normalizeContext(scanResult, opts);
  if (ctx.findings.length === 0) {
    const uid = deterministicUid(`verdict|${ctx.repo}|${ctx.commitSha}|${ctx.verdict}|${ctx.ts.ms}`);
    return [buildOcsfRecord(ctx, {
      uid, sev: OCSF_SEV_BY_VERDICT[ctx.verdict] || { id: 0, label: 'Unknown' },
      statusId: ctx.verdict === 'PASSED' ? 4 : 0, status: ctx.verdict === 'PASSED' ? 'Resolved' : 'Unknown',
      title: `GateTest Gate Verdict: ${ctx.verdict}`, message: buildSummaryMessage(ctx),
      types: [`gatetest:verdict:${ctx.verdict.replace(/\s+/g, '_')}`],
      resources: [{
        name: ctx.repo || 'repository', type: 'Repository',
        uid: ctx.commitSha ? `${ctx.repo || 'repository'}@${ctx.commitSha}` : (ctx.repo || 'repository'),
        data: { repo: ctx.repo || null, commitSha: ctx.commitSha || null },
      }],
      unmapped: {
        eventType: 'gate-verdict', verdict: ctx.verdict, notCheckedModules: ctx.notCheckedModules,
        attestationDigest: ctx.attestationDigest || null, repo: ctx.repo || null, commitSha: ctx.commitSha || null,
      },
    })];
  }
  return ctx.findings.map((f, idx) => {
    const sev = OCSF_SEV_BY_LEVEL[f.severity] || { id: 0, label: 'Unknown' };
    const uid = deterministicUid(`${idx}|${ctx.repo}|${ctx.commitSha}|${f.ruleId}|${f.filePath}|${f.line || 0}`);
    return buildOcsfRecord(ctx, {
      uid, sev, statusId: f.suppressed ? 3 : 1, status: f.suppressed ? 'Suppressed' : 'New',
      title: f.ruleId, message: f.message, types: [f.ruleId],
      resources: [{
        name: f.filePath || ctx.repo || 'source', type: f.filePath ? 'Source File' : 'Repository',
        uid: f.filePath ? `${ctx.repo || 'repo'}:${f.filePath}:${f.line || 1}` : (ctx.repo || 'repo'),
        data: { repo: ctx.repo || null, commitSha: ctx.commitSha || null, filePath: f.filePath || null, line: f.line },
      }],
      unmapped: {
        eventType: 'finding', verdict: ctx.verdict, notCheckedModules: ctx.notCheckedModules,
        attestationDigest: ctx.attestationDigest || null, ruleId: f.ruleId, cwe: f.cwe,
        standing: f.standing, repo: ctx.repo || null, commitSha: ctx.commitSha || null,
      },
      vulnerabilities: f.cwe ? [{ cwe: { uid: f.cwe }, severity: sev.label, title: f.ruleId }] : null,
    });
  });
}

function serializeForFormat(format, scanResult, opts) {
  const norm = toStr(format).toLowerCase().trim();
  if (!VALID_FORMATS.has(norm)) {
    throw new RangeError(`Unsupported SIEM export format "${format}". Expected one of: cef, leef, splunk-hec, ocsf`);
  }
  if (norm === 'cef' || norm === 'leef') {
    const events = norm === 'cef' ? toCefEvents(scanResult, opts) : toLeefEvents(scanResult, opts);
    return { format: norm, payload: `${events.join('\n')}\n`, eventCount: events.length };
  }
  if (norm === 'splunk-hec') {
    const ndjson = toSplunkHecNdjson(scanResult, opts);
    return { format: norm, payload: `${ndjson}\n`, eventCount: ndjson ? ndjson.split('\n').length : 0 };
  }
  const findings = toOcsfFindings(scanResult, opts);
  return { format: norm, payload: `${JSON.stringify(findings, null, 2)}\n`, eventCount: findings.length };
}

/** Symlink-safe atomic file write using `O_NOFOLLOW` + `fstatSync` (zero TOCTOU check-then-act). */
function writeSiemExport(outPath, format, scanResult, opts = {}) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) {
    throw new TypeError('outPath must be a non-empty file path without NUL bytes');
  }
  const { format: normalizedFormat, payload, eventCount } = serializeForFormat(format, scanResult, opts);
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const buf = Buffer.from(payload, 'utf8');
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | O_NOFOLLOW, 0o600);
    if (!fs.fstatSync(fd).isFile()) {
      const err = new Error(`Refusing to write SIEM export to non-regular file: ${path.basename(resolved)}`);
      err.code = 'EINVAL';
      throw err;
    }
    fs.ftruncateSync(fd, 0);
    for (let offset = 0; offset < buf.length;) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }

  return {
    path: resolved, format: normalizedFormat, bytesWritten: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'), eventCount,
  };
}

module.exports = {
  escapeCefHeader, escapeCefExtension, escapeLeefValue,
  toCefEvents, toLeefEvents, toSplunkHecNdjson, toOcsfFindings, writeSiemExport,
};
