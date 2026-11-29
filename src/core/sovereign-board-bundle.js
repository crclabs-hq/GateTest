'use strict';

/** Offline Zero-Egress Executive Board Audit-Report Bundle Generator (CSP HTML, Markdown, Canonical JSON, Ed25519 DSSE v1). */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDir } = require('./walk-excludes');
const PKG_VERSION = require('../../package.json').version;

const SCHEMA_VERSION = 'gatetest.sovereign-board-bundle/v1';
const BUNDLE_PREDICATE_TYPE = 'https://gatetest.io/schemas/sovereign-board-bundle/v1';
const CSP_POLICY = "default-src 'none'; style-src 'unsafe-inline';";
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const closeQuiet = (fd) => { try { fs.closeSync(fd); } catch { /* error-ok: fd cleanup */ } };
const isWithinRoot = (root, cand) => { const r = path.relative(root, cand); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b)
  && crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'utf8'), Buffer.from(b.toLowerCase(), 'utf8'));
const decodeStrictBase64 = (v) => (typeof v === 'string' && v.length > 0 && v.length % 4 === 0 && STRICT_B64_RE.test(v)
  ? (() => { const b = Buffer.from(v, 'base64'); return b.toString('base64') === v ? b : null; })() : null);
// One Markdown escape for every untrusted string: CR/LF collapse to a space (no injected blocks),
// & < > become entities, and every Markdown metacharacter is backslash-escaped (no live links, images, headings or table breaks).
const escapeMd = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
// Text inside a code span: backslash escapes do not apply there, so no backslashes are added. Backticks are dropped,
// newlines flattened, and angle brackets swapped for look-alikes so a viewer that renders HTML in spans sees none.
const codeSpan = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/`/g, '').replace(/</g, '\u2039').replace(/>/g, '\u203a');
const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function readRegularFileAtomic(filePath, maxBytes = MAX_REPORT_BYTES, rootReal = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { ok: false, code: 'invalid-path', reason: 'Empty or invalid path' };
  const abs = path.resolve(filePath);
  if (rootReal) {
    let parentReal;
    try { parentReal = fs.realpathSync(path.dirname(abs)); } catch (err) {
      return { ok: false, code: err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', reason: `Parent unavailable: ${filePath}` };
    }
    if (!isWithinRoot(rootReal, parentReal) || !isWithinRoot(rootReal, abs)) return { ok: false, code: 'path-traversal', reason: `Path escapes root: ${filePath}` };
  }
  let fd;
  try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, code: 'symlink-refused', reason: `Symlink refused: ${filePath}` };
    return { ok: false, code: err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', reason: `Cannot open ${filePath}: ${err.code || err.message}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'not-regular-file', reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, code: 'file-too-large', reason: `File exceeds ${maxBytes} bytes: ${filePath}` };
    return { ok: true, buffer: fs.readFileSync(fd), bytes: st.size };
  } catch (err) { return { ok: false, code: 'file-unreadable', reason: `Cannot read ${filePath}: ${err.code || err.message}` }; }
  finally { closeQuiet(fd); }
}

function writeFileAtomic(outPath, text) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, abs);
    return abs;
  } catch (err) {
    if (fd !== undefined) closeQuiet(fd);
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp cleanup */ }
    throw err;
  }
}

function verifyDsseEnvelopeSig(envelope, pubKey, expectedKeyId) {
  if (typeof envelope.payloadType !== 'string' || !envelope.payloadType) return { ok: false, reason: 'DSSE envelope missing payloadType' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return { ok: false, reason: 'DSSE payload is not valid canonical base64' };
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, reason: 'DSSE envelope contains no signatures' };
  const pae = dssePae(envelope.payloadType, payloadBuf);
  for (const s of envelope.signatures) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.keyid === 'string' && s.keyid.trim() && !safeHexEqual(s.keyid.trim(), expectedKeyId)) continue;
    const sigBuf = decodeStrictBase64(s.sig);
    if (sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf)) return { ok: true, keyId: expectedKeyId, payloadBuf };
  }
  return { ok: false, reason: 'Ed25519 DSSE PAE signature verification failed against trusted public key' };
}

function extractFindings(doc, source) {
  const out = [];
  const normSev = (r) => (/^(BLOCKED|ERROR|CRITICAL|HIGH|FAIL)$/.test(String(r || '').toUpperCase().trim()) ? 'BLOCKED' : 'ADVISORY');
  const add = (f, fallback) => {
    if (!f || typeof f !== 'object' || f.passed === true || f.suppressed === true) return;
    out.push({
      ruleId: String(f.ruleId || f.rule || f.id || f.name || fallback || 'audit-finding'),
      severity: normSev(f.severity || f.level || (f.blocking ? 'BLOCKED' : 'ADVISORY')),
      title: String(f.title || f.name || f.ruleId || f.rule || 'Audit finding'),
      message: String(f.message || f.reason || f.description || ''),
      path: String(f.path || f.file || ''),
      line: typeof f.line === 'number' && Number.isFinite(f.line) ? f.line : null, source,
    });
  };
  if (Array.isArray(doc.findings)) doc.findings.forEach((f) => add(f, 'audit-finding'));
  else if (Array.isArray(doc.failures)) doc.failures.forEach((f) => add({ ...f, severity: f.severity || 'BLOCKED' }, 'audit-failure'));
  for (const mod of Array.isArray(doc.results) ? doc.results : []) for (const c of (mod && mod.checks) || []) add(c, mod && mod.module ? `${mod.module}:check` : 'audit-check');
  return out;
}

function deriveReportVerdict(doc, findings) {
  if (!doc || typeof doc !== 'object') return 'NOT CHECKED';
  const h = doc.honesty && typeof doc.honesty === 'object' ? doc.honesty : doc;
  if (h.nothingChecked === true || h.interrupted || h.budgetLimited === true || h.reportOnly === true) return 'NOT CHECKED';
  if (findings.some((f) => f.severity === 'BLOCKED')) return 'BLOCKED';
  const raw = String(doc.verdict || doc.gateStatus || doc.status || '').toUpperCase().trim();
  if (raw === 'NOT CHECKED' || raw === 'NOT_CHECKED' || raw === 'INCOMPLETE') return 'NOT CHECKED';
  if (raw === 'BLOCKED' || raw === 'FAILED' || raw === 'FAIL' || doc.passed === false || (typeof doc.blockingFailures === 'number' && doc.blockingFailures > 0)) return 'BLOCKED';
  if (raw === 'ADVISORY' || raw === 'WARN' || raw === 'WARNING' || findings.some((f) => f.severity === 'ADVISORY')) return 'ADVISORY';
  if (raw === 'PASSED' || raw === 'PASS' || doc.passed === true || Array.isArray(doc.findings) || (Array.isArray(doc.results) && doc.results.length > 0)) return 'PASSED';
  return 'NOT CHECKED';
}

function collectJsonFiles(rootReal) {
  const files = []; const refused = [];
  const walk = (dirAbs) => {
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (err) { refused.push({ source: path.relative(rootReal, dirAbs) || '.', code: 'dir-unreadable', reason: err.message }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = path.join(dirAbs, e.name);
      const rel = path.relative(rootReal, full).split(path.sep).join('/');
      if (e.isSymbolicLink()) { refused.push({ source: rel, code: 'symlink-refused', reason: `Symlink refused: ${rel}` }); continue; }
      if (e.isDirectory()) { if (!isExcludedDir(e.name)) walk(full); continue; }
      if (e.isFile() && e.name.toLowerCase().endsWith('.json')) files.push({ abs: full, rel });
    }
  };
  walk(rootReal);
  return { files, refused };
}

function computePosture(verdict, reports, findings) {
  if (verdict === 'NOT CHECKED') return { postureScore: null, grade: 'N/A' };
  const blk = findings.filter((f) => f.severity === 'BLOCKED');
  const adv = findings.filter((f) => f.severity === 'ADVISORY');
  const badSigs = blk.filter((f) => f.ruleId === 'board-envelope-signature-invalid').length;
  const blkNoF = reports.filter((r) => r.verdict === 'BLOCKED' && r.blockingCount === 0).length;
  const advNoF = reports.filter((r) => r.verdict === 'ADVISORY' && r.advisoryCount === 0).length;
  let score = 100 - (blk.length + blkNoF) * 25 - badSigs * 30 - (adv.length + advNoF) * 5;
  if (verdict === 'BLOCKED' && score > 69) score = 69;
  score = Math.max(0, Math.min(100, score));
  return { postureScore: score, grade: score >= 90 ? 'A' : (score >= 80 ? 'B' : (score >= 70 ? 'C' : (score >= 60 ? 'D' : 'F'))) };
}

function renderMarkdown(s) {
  const e = escapeMd; // every untrusted string is HTML-neutralised: board-brief.md may be rendered by a Markdown viewer
  const lines = [
    `# Executive Board Audit Briefing — ${e(s.organization)}`, '',
    `- **Verdict:** ${s.verdict} | **Posture Score:** ${s.postureScore === null ? 'N/A' : `${s.postureScore}/100`} | **Grade:** ${s.grade}`,
    `- **Generated:** ${s.generatedAt} | **Summary SHA-256:** \`${s.summaryDigestSha256}\``,
    `- **Coverage:** ${s.counts.reports} reports (${s.counts.verifiedEnvelopes}/${s.counts.envelopes} DSSE verified, ${s.counts.invalidEnvelopes} invalid) | **Findings:** ${s.counts.blockingFindings} Blocking, ${s.counts.advisoryFindings} Advisory`, '',
    '## Ingested Audit Reports', '', '| Source | Kind | Subject | Verdict | Signature | Blocking | Advisory |', '| --- | --- | --- | --- | --- | ---: | ---: |',
    ...(s.reports.length ? s.reports.map((r) => `| ${e(r.source)} | ${e(r.kind)} | ${e(r.subject)} | ${e(r.verdict)} | ${e(r.signatureStatus)} | ${r.blockingCount} | ${r.advisoryCount} |`) : ['| *(none)* | — | — | NOT CHECKED | — | 0 | 0 |']),
    '', '## Key Findings', '',
    ...(s.findings.length ? s.findings.map((f) => `- **[${e(f.severity)}] \`${codeSpan(f.ruleId)}\`** — ${e(f.title)}${f.path ? ` (${e(f.path)}${f.line ? `:${f.line}` : ''})` : ''}: ${e(f.message) || 'See source report.'}`) : ['No blocking or advisory findings recorded.']),
  ];
  if (s.notChecked.length) lines.push('', '## Not Checked / Scope Gaps', '', ...s.notChecked.map((n) => `- **${e(n.source)}** (\`${codeSpan(n.code)}\`): ${e(n.reason)}`));
  return `${lines.join('\n')}\n`;
}

function renderHtml(s) {
  const cls = (v) => (v === 'PASSED' ? 'p' : (v === 'BLOCKED' ? 'x' : (v === 'ADVISORY' ? 'a' : 'n')));
  const rRows = !s.reports.length ? '<tr><td colspan="7">No audit reports ingested.</td></tr>'
    : s.reports.map((r) => `<tr><td>${escapeHtml(r.source)}</td><td>${escapeHtml(r.kind)}</td><td>${escapeHtml(r.subject)}</td><td><span class="b ${cls(r.verdict)}">${escapeHtml(r.verdict)}</span></td><td>${escapeHtml(r.signatureStatus)}</td><td>${r.blockingCount}</td><td>${r.advisoryCount}</td></tr>`).join('');
  const fRows = !s.findings.length ? '<tr><td colspan="5">No blocking or advisory findings recorded.</td></tr>'
    : s.findings.map((f) => `<tr><td><span class="b ${cls(f.severity)}">${escapeHtml(f.severity)}</span></td><td><code>${escapeHtml(f.ruleId)}</code></td><td>${escapeHtml(f.title)}</td><td>${escapeHtml(f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.source)}</td><td>${escapeHtml(f.message)}</td></tr>`).join('');
  const ncSec = !s.notChecked.length ? '' : `<section><h2>Not Checked &amp; Scope Gaps</h2><ul>${s.notChecked.map((n) => `<li><strong>${escapeHtml(n.source)}</strong> (<code>${escapeHtml(n.code)}</code>): ${escapeHtml(n.reason)}</li>`).join('')}</ul></section>`;
  const score = s.postureScore === null ? 'N/A' : `${s.postureScore}/100`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP_POLICY}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Executive Board Audit Report — ${escapeHtml(s.organization)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:24px;background:#f8fafc;color:#0f172a;line-height:1.5}.w{max-width:1080px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:28px}h1{font-size:22px;margin:0 0 8px}h2{font-size:16px;margin:24px 0 10px;border-bottom:1px solid #e2e8f0;padding-bottom:6px}.m{color:#475569;font-size:13px;margin-bottom:18px}.g{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:18px}.c{border:1px solid #e2e8f0;border-radius:8px;padding:12px;background:#f8fafc}.k{font-size:11px;text-transform:uppercase;color:#64748b}.v{font-size:22px;font-weight:700;margin-top:4px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #e2e8f0;padding:8px;text-align:left;vertical-align:top}th{background:#f1f5f9}.b{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:700}.p{background:#dcfce7;color:#166534}.x{background:#fee2e2;color:#991b1b}.a{background:#fef3c7;color:#92400e}.n{background:#e2e8f0;color:#334155}code{font-family:ui-monospace,Menlo,monospace;font-size:12px}</style></head><body><div class="w"><h1>Executive Board Audit Report — ${escapeHtml(s.organization)}</h1><div class="m">Generated: ${escapeHtml(s.generatedAt)} | Engine: GateTest ${escapeHtml(s.engineVersion)} | Digest: <code>${escapeHtml(s.summaryDigestSha256)}</code></div><div class="g"><div class="c"><div class="k">Verdict</div><div class="v"><span class="b ${cls(s.verdict)}">${escapeHtml(s.verdict)}</span></div></div><div class="c"><div class="k">Posture Score</div><div class="v">${escapeHtml(score)}</div></div><div class="c"><div class="k">Board Grade</div><div class="v">${escapeHtml(s.grade)}</div></div><div class="c"><div class="k">Reports / Verified DSSE</div><div class="v">${s.counts.reports} / ${s.counts.verifiedEnvelopes}</div></div><div class="c"><div class="k">Blocking / Advisory</div><div class="v">${s.counts.blockingFindings} / ${s.counts.advisoryFindings}</div></div></div><section><h2>Ingested Audit Reports</h2><table><thead><tr><th>Source</th><th>Kind</th><th>Subject</th><th>Verdict</th><th>Signature</th><th>Blocking</th><th>Advisory</th></tr></thead><tbody>${rRows}</tbody></table></section><section><h2>Findings Register</h2><table><thead><tr><th>Severity</th><th>Rule ID</th><th>Title</th><th>Location</th><th>Detail</th></tr></thead><tbody>${fRows}</tbody></table></section>${ncSec}</div></body></html>\n`;
}

function buildBoardReportBundle(inputDir, options = {}) {
  const organization = String(options.org || 'Sovereign Enterprise').trim() || 'Sovereign Enterprise';
  const generatedAt = options.generatedAt || new Date().toISOString();
  const reports = []; const findings = []; const notChecked = [];
  let pubKey = null; let expectedKeyId = null; let rootReal = null;
  if (options.verifyPublicKeyPem) {
    try {
      pubKey = crypto.createPublicKey(options.verifyPublicKeyPem);
      if (pubKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 key, got "${pubKey.asymmetricKeyType}"`);
      expectedKeyId = keyIdForPublicKey(pubKey);
    } catch (err) { notChecked.push({ source: 'verifyPublicKeyPem', code: 'invalid-pubkey', reason: `Invalid Ed25519 public key: ${err.message}` }); }
  }
  if (typeof inputDir !== 'string' || !inputDir.trim() || inputDir.includes('\0')) {
    notChecked.push({ source: String(inputDir || ''), code: 'invalid-input-dir', reason: 'Input directory path is empty or invalid' });
  } else {
    try {
      rootReal = fs.realpathSync(path.resolve(inputDir));
      if (!fs.statSync(rootReal).isDirectory()) { notChecked.push({ source: inputDir, code: 'not-a-directory', reason: `Not a directory: ${inputDir}` }); rootReal = null; }
    } catch (err) { notChecked.push({ source: inputDir, code: 'input-dir-unavailable', reason: `Cannot access input directory: ${err.code || err.message}` }); }
  }
  let envelopes = 0; let verifiedEnvelopes = 0; let invalidEnvelopes = 0;
  if (rootReal && !notChecked.length) {
    const { files, refused } = collectJsonFiles(rootReal);
    notChecked.push(...refused);
    for (const f of files) {
      const rr = readRegularFileAtomic(f.abs, MAX_REPORT_BYTES, rootReal);
      if (!rr.ok) { notChecked.push({ source: f.rel, code: rr.code, reason: rr.reason }); continue; }
      let parsed;
      try { parsed = JSON.parse(rr.buffer.toString('utf8')); } catch (err) { notChecked.push({ source: f.rel, code: 'invalid-json', reason: `Invalid JSON: ${err.message}` }); continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { notChecked.push({ source: f.rel, code: 'invalid-report', reason: 'JSON root must be an object' }); continue; }
      const isDsse = typeof parsed.payloadType === 'string' && typeof parsed.payload === 'string' && Array.isArray(parsed.signatures);
      let doc = parsed; let subject = String(parsed.subject || parsed.repo || parsed.project || path.basename(f.rel, '.json'));
      let signatureStatus = 'UNSIGNED'; let keyId = null; let sigInvalid = false;
      if (isDsse) {
        envelopes += 1;
        let payloadBuf = decodeStrictBase64(parsed.payload);
        if (pubKey) {
          const v = verifyDsseEnvelopeSig(parsed, pubKey, expectedKeyId);
          if (v.ok) { signatureStatus = 'VERIFIED'; keyId = v.keyId; verifiedEnvelopes += 1; payloadBuf = v.payloadBuf; }
          else {
            signatureStatus = 'INVALID'; invalidEnvelopes += 1; sigInvalid = true;
            findings.push({ ruleId: 'board-envelope-signature-invalid', severity: 'BLOCKED', title: 'Invalid or tampered DSSE envelope signature', message: v.reason, path: f.rel, line: null, source: f.rel });
          }
        } else signatureStatus = 'UNVERIFIED';
        if (payloadBuf) {
          try {
            const inner = JSON.parse(payloadBuf.toString('utf8'));
            if (inner && inner._type === IN_TOTO_STATEMENT_TYPE && inner.predicate && typeof inner.predicate === 'object') {
              doc = inner.predicate;
              if (Array.isArray(inner.subject) && inner.subject[0] && inner.subject[0].name) subject = String(inner.subject[0].name);
            } else if (inner && typeof inner === 'object') doc = inner;
          } catch (err) { if (!sigInvalid) notChecked.push({ source: f.rel, code: 'invalid-dsse-payload', reason: `Invalid DSSE payload JSON: ${err.message}` }); doc = null; }
        } else if (!sigInvalid) { notChecked.push({ source: f.rel, code: 'invalid-dsse-base64', reason: 'DSSE payload is not valid base64' }); doc = null; }
      }
      const repFindings = doc ? extractFindings(doc, f.rel) : [];
      findings.push(...repFindings);
      const blockingCount = repFindings.filter((x) => x.severity === 'BLOCKED').length + (sigInvalid ? 1 : 0);
      const advisoryCount = repFindings.filter((x) => x.severity === 'ADVISORY').length;
      reports.push({ source: f.rel, kind: isDsse ? 'dsse-envelope' : 'json-report', subject, verdict: sigInvalid ? 'BLOCKED' : deriveReportVerdict(doc, repFindings), signatureStatus, keyId, blockingCount, advisoryCount });
    }
  }
  findings.sort((a, b) => (a.severity === b.severity ? 0 : (a.severity === 'BLOCKED' ? -1 : 1)) || a.source.localeCompare(b.source) || a.ruleId.localeCompare(b.ruleId) || a.title.localeCompare(b.title));
  const hasBlocked = findings.some((f) => f.severity === 'BLOCKED') || reports.some((r) => r.verdict === 'BLOCKED');
  const hasNotChecked = !reports.length || notChecked.length > 0 || reports.some((r) => r.verdict === 'NOT CHECKED');
  const hasAdvisory = findings.some((f) => f.severity === 'ADVISORY') || reports.some((r) => r.verdict === 'ADVISORY');
  const verdict = hasBlocked ? 'BLOCKED' : (hasNotChecked ? 'NOT CHECKED' : (hasAdvisory ? 'ADVISORY' : 'PASSED'));
  const { postureScore, grade } = computePosture(verdict, reports, findings);
  const core = {
    schemaVersion: SCHEMA_VERSION, engineVersion: PKG_VERSION, organization, generatedAt, verdict, postureScore, grade,
    counts: {
      reports: reports.length, envelopes, verifiedEnvelopes, invalidEnvelopes,
      passedReports: reports.filter((r) => r.verdict === 'PASSED').length, advisoryReports: reports.filter((r) => r.verdict === 'ADVISORY').length,
      blockedReports: reports.filter((r) => r.verdict === 'BLOCKED').length, notCheckedReports: reports.filter((r) => r.verdict === 'NOT CHECKED').length,
      blockingFindings: findings.filter((f) => f.severity === 'BLOCKED').length, advisoryFindings: findings.filter((f) => f.severity === 'ADVISORY').length, notCheckedItems: notChecked.length,
    },
    reports, findings, notChecked,
  };
  const summary = { ...core, summaryDigestSha256: sha256Hex(canonicalJson(core)) };
  return { summary, markdown: renderMarkdown(summary), html: renderHtml(summary) };
}

function signBoardBundleEnvelope(bundleOrSummary, privateKeyPem) {
  const summary = bundleOrSummary && bundleOrSummary.summary ? bundleOrSummary.summary : bundleOrSummary;
  if (!summary || typeof summary !== 'object' || !summary.summaryDigestSha256) throw new TypeError('Valid board bundle summary is required');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got "${privKey.asymmetricKeyType}"`);
  const stmt = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: String(summary.organization || 'board-bundle'), digest: { sha256: summary.summaryDigestSha256 } }], predicateType: BUNDLE_PREDICATE_TYPE, predicate: summary };
  const payloadBuf = Buffer.from(canonicalJson(stmt), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyBoardBundleEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, status: 'invalid', reason: 'Envelope must be a JSON object' };
  if (!publicKeyPem) return { ok: false, status: 'not-checked', reason: 'No Ed25519 public key PEM provided' };
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, status: 'invalid', reason: `Unsupported payloadType "${envelope.payloadType}"` };
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, status: 'invalid', reason: `Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"` };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, status: 'invalid', reason: `Invalid public key PEM: ${err.message}` }; }
  const sigCheck = verifyDsseEnvelopeSig(envelope, pubKey, expectedKeyId);
  if (!sigCheck.ok) return { ok: false, status: 'invalid', reason: sigCheck.reason };
  let stmt;
  try { stmt = JSON.parse(sigCheck.payloadBuf.toString('utf8')); } catch (err) { return { ok: false, status: 'invalid', reason: `Invalid payload JSON: ${err.message}` }; }
  if (!stmt || stmt._type !== IN_TOTO_STATEMENT_TYPE || stmt.predicateType !== BUNDLE_PREDICATE_TYPE || !stmt.predicate) return { ok: false, status: 'invalid', reason: 'Invalid board bundle in-toto statement' };
  const { summaryDigestSha256, ...core } = stmt.predicate;
  const expectedDigest = sha256Hex(canonicalJson(core));
  const subjDigest = Array.isArray(stmt.subject) && stmt.subject[0] && stmt.subject[0].digest && stmt.subject[0].digest.sha256;
  if (!safeHexEqual(summaryDigestSha256, expectedDigest) || !safeHexEqual(subjDigest, expectedDigest)) return { ok: false, status: 'invalid', reason: 'Board bundle digest mismatch inside signed statement' };
  return { ok: true, status: 'verified', keyId: expectedKeyId, verdict: stmt.predicate.verdict, grade: stmt.predicate.grade, postureScore: stmt.predicate.postureScore, statement: stmt, summary: stmt.predicate };
}

function writeBoardReportBundle(bundle, outDir, options = {}) {
  if (!bundle || !bundle.summary) throw new TypeError('Valid board report bundle is required');
  if (typeof outDir !== 'string' || !outDir.trim() || outDir.includes('\0')) throw new TypeError('Valid output directory is required');
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const summaryPath = writeFileAtomic(path.join(absOut, 'board-summary.json'), `${JSON.stringify(bundle.summary, null, 2)}\n`);
  const markdownPath = writeFileAtomic(path.join(absOut, 'board-brief.md'), bundle.markdown);
  const htmlPath = writeFileAtomic(path.join(absOut, 'board-dashboard.html'), bundle.html);
  const envelope = options.signKeyPem ? signBoardBundleEnvelope(bundle, options.signKeyPem) : (bundle.envelope || null);
  const envelopePath = envelope ? writeFileAtomic(path.join(absOut, 'board-bundle.dsse.json'), `${JSON.stringify(envelope, null, 2)}\n`) : null;
  return { outDir: absOut, summaryPath, markdownPath, htmlPath, envelopePath, envelope };
}

module.exports = {
  SCHEMA_VERSION, BUNDLE_PREDICATE_TYPE, CSP_POLICY, escapeHtml, readRegularFileAtomic, writeFileAtomic,
  buildBoardReportBundle, writeBoardReportBundle, signBoardBundleEnvelope, verifyBoardBundleEnvelope,
};
