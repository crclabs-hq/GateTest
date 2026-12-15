'use strict';

/**
 * Deterministic Cross-VCS PR Gate Comment & Inline Annotation Renderer.
 *
 * Pure, zero-egress formatter turning a GateTest sovereign scan result + optional
 * DSSE attestation digest into ready-to-post payloads for GitHub, GitLab, Merjax,
 * Bitbucket Code Insights, and Azure DevOps PR Threads.
 * Enforces strict four-state honesty (PASSED | BLOCKED | ADVISORY | NOT CHECKED),
 * HTML/Markdown/URI injection neutralization, and bounded comment sizes.
 */

const crypto = require('crypto');
const {
  DEFAULT_MAX_COMMENT_ITEMS, MAX_COMMENT_ITEMS_CEILING,
  isStyleNit, applyCommentBudget, decideCommentAction, formatOmittedSummary,
} = require('../../lib/pr-comment-budget');

const STICKY_COMMENT_MARKER = '<!-- gatetest-sovereign-gate:v1 -->';
const GITHUB_COMMENT_MAX_CHARS = 65536;
const DEFAULT_MAX_COMMENT_CHARS = 65000;
const GITHUB_ANNOTATIONS_BATCH_LIMIT = 50;
const BITBUCKET_ANNOTATIONS_LIMIT = 1000;

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const SCRIPT_SCHEME_RE = /\b(?:javascript|vbscript)\s*:/gi;
const DATA_URI_RE = /\bdata\s*:\s*(?:[a-z0-9.+-]+\/[a-z0-9.+-]+|;base64|,)/gi;
const DATA_LINK_RE = /(\(\s*)data\s*:/gi;
const MD_SPECIAL_RE = /([\\`[\]|*_~])/g;

const SEVERITY_RANK = Object.freeze({
  blocker: 5, critical: 5, error: 4, high: 4, major: 3, warning: 3, medium: 3, minor: 2, low: 2, info: 1, note: 1,
});

const BANNER_COPY = Object.freeze({
  PASSED: 'PASSED — All verified checks are clean',
  BLOCKED: 'BLOCKED — Merge halted by blocking security or correctness findings',
  ADVISORY: 'ADVISORY — Non-blocking findings reported for review',
  'NOT CHECKED': 'NOT CHECKED — Incomplete verification; this is not a pass',
});

const sha256Hex = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');

function stripControlChars(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '').replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, '');
}

const neutralizeDangerousUris = (text) => text
  .replace(SCRIPT_SCHEME_RE, '[blocked-uri]:')
  .replace(DATA_URI_RE, '[blocked-uri]:')
  .replace(DATA_LINK_RE, '$1[blocked-uri]:');

const escapeAngles = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function escapeMarkdown(value, opts = {}) {
  const escaped = escapeAngles(neutralizeDangerousUris(stripControlChars(value))).replace(MD_SPECIAL_RE, '\\$1');
  return opts && opts.multiline === true ? escaped.trim() : escaped.replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function sanitizePlainText(value, maxLen = 1000) {
  const cleaned = escapeAngles(neutralizeDangerousUris(stripControlChars(value))).replace(/\n+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return maxLen > 3 && cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function sanitizeFilePath(value) {
  const raw = neutralizeDangerousUris(stripControlChars(value))
    .replace(/\\/g, '/').replace(/\n+/g, '').replace(/[<>"'`|[\]]/g, '')
    .replace(/\/{2,}/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').trim();
  return raw || 'unknown';
}

const positiveInt = (v, fallback = 1) => (Number.isInteger(Number(v)) && Number(v) >= 1 ? Number(v) : fallback);

function normalizeCwe(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return normalizeCwe(raw[0]);
  const str = stripControlChars(raw).trim();
  if (!str) return null;
  const m = str.match(/^(?:CWE-)?(\d{1,5})$/i);
  return m ? `CWE-${m[1]}` : sanitizePlainText(str, 32);
}

function isBlockingFinding(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.blocking === 'boolean') return raw.blocking;
  if (raw.decision && typeof raw.decision === 'object') {
    if (raw.decision.effect === 'block') return true;
    if (raw.decision.effect === 'advisory' || raw.decision.effect === 'allow') return false;
  }
  if (typeof raw.standing === 'string') {
    const st = raw.standing.toLowerCase().trim();
    if (st === 'blocking') return true;
    if (st === 'advisory' || st === 'info' || st === 'suppressed') return false;
  }
  const sev = String(raw.severity || '').toLowerCase().trim();
  return sev === 'error' || sev === 'critical' || sev === 'blocker';
}

function normalizeFinding(raw, defaultModule) {
  if (!raw || typeof raw !== 'object' || raw.passed === true || raw.suppressed === true) return null;
  const blocking = isBlockingFinding(raw);
  const severity = String(raw.severity || (blocking ? 'error' : 'warning')).toLowerCase().trim();
  const ruleId = sanitizePlainText(raw.ruleId || raw.rule || raw.check || raw.id || defaultModule || 'gatetest:finding', 120);
  const file = sanitizeFilePath(raw.file || raw.path || (raw.location && raw.location.path) || 'unknown');
  const startLine = positiveInt(raw.line || raw.startLine || (raw.location && raw.location.line), 1);
  const endLine = Math.max(startLine, positiveInt(raw.endLine || raw.end_line, startLine));
  const out = {
    ruleId, file, startLine, endLine,
    cwe: normalizeCwe(raw.cwe || raw.cweId || (raw.metadata && raw.metadata.cwe)),
    severity, severityRank: SEVERITY_RANK[severity] || (blocking ? 4 : 2), blocking,
    message: sanitizePlainText(raw.message || raw.description || `Finding reported by ${ruleId}`, 500),
    fix: sanitizePlainText(raw.fix || raw.suggestion || raw.remediation || raw.plainEnglishFix || '', 300),
  };
  if (typeof raw.inDiff === 'boolean') out.inDiff = raw.inDiff;
  if (raw.styleNit === true) out.styleNit = true;
  if (typeof raw.category === 'string') out.category = raw.category;
  return out;
}

function extractRawFindings(scan) {
  const out = [];
  const push = (item, mod) => { const n = normalizeFinding(item, mod); if (n) out.push(n); };
  if (Array.isArray(scan.findings)) scan.findings.forEach((f) => push(f, f && f.module));
  else if (Array.isArray(scan.issues)) scan.issues.forEach((f) => push(f, f && f.module));
  if (Array.isArray(scan.results)) {
    for (const mod of scan.results) {
      if (!mod || typeof mod !== 'object') continue;
      const list = Array.isArray(mod.checks) ? mod.checks : (Array.isArray(mod.findings) ? mod.findings : []);
      list.forEach((c) => push(c, mod.module || mod.name));
    }
  }
  if (out.length === 0 && Array.isArray(scan.failures)) {
    for (const f of scan.failures) {
      if (!f || typeof f !== 'object' || f.crashed === true) continue;
      (Array.isArray(f.checks) ? f.checks : [f]).forEach((c) => push(c, f.module));
    }
  }
  out.sort((a, b) => (Number(b.blocking) - Number(a.blocking))
    || (b.severityRank - a.severityRank)
    || a.file.localeCompare(b.file)
    || (a.startLine - b.startLine)
    || a.ruleId.localeCompare(b.ruleId)
    || a.message.localeCompare(b.message));
  return out;
}

function collectNotCheckedModules(scan) {
  const seen = new Set();
  const list = [];
  const push = (mod, reason) => {
    const name = sanitizePlainText(mod || 'scan', 120);
    const why = sanitizePlainText(reason || 'module did not execute', 240);
    const key = `${name}\0${why}`;
    if (!seen.has(key)) { seen.add(key); list.push({ module: name, reason: why }); }
  };
  const addList = (arr, def) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) push(item, def);
      else if (item && typeof item === 'object') push(item.module || item.name || item.domain || item.path || 'module', item.reason || item.message || def);
    }
  };
  const s = scan.summary && typeof scan.summary === 'object' ? scan.summary : {};
  addList(scan.notCheckedModules, 'module was not checked');
  addList(scan.notChecked, 'not checked');
  addList(s.notCheckedModules, 'module was not checked');
  addList(s.skippedNotChecked, 'module skipped (not checked)');
  addList(s.notChecked, 'path or module not checked');
  addList(s.licenseNotChecked, 'entitlement required (not checked)');
  addList(s.licensedNotRun, 'entitlement required (not checked)');
  if (Array.isArray(scan.failures)) {
    for (const f of scan.failures) {
      if (f && f.crashed === true) push(f.module || 'module', f.error || 'module crashed before completing');
    }
  }
  if (s.budget && typeof s.budget === 'object' && Number(s.budget.deferredCount) > 0) {
    push('time-budget', `${Number(s.budget.deferredCount)} module(s) deferred before scan budget expired`);
  }
  if (s.interrupted) push('interrupted', `scan interrupted (${sanitizePlainText(s.interrupted.signal || 'signal', 32)})`);
  if (s.nothingChecked === true || scan.nothingChecked === true) push('repository', 'no source files were inspected');
  if (scan.incomplete === true) push('scan-coverage', sanitizePlainText(scan.incompleteReason || 'scan ended before all modules completed', 200));
  if (scan.errored === true || scan.error) push('scan-engine', sanitizePlainText(scan.error || 'scan encountered an execution error', 200));
  return list;
}

function extractAttestation(scan, opts) {
  const raw = (opts && opts.attestation) || (scan && scan.attestation) || null;
  let digest = (opts && (opts.attestationDigest || opts.dsseDigest)) || (scan && scan.attestationDigest) || null;
  let keyId = (opts && opts.keyId) || null;
  if (typeof raw === 'string' && raw.trim()) {
    digest = digest || raw.trim();
  } else if (raw && typeof raw === 'object') {
    digest = digest || raw.digest || raw.sha256 || raw.dsseDigest || null;
    if (!digest && typeof raw.payload === 'string' && raw.payload.length > 0) {
      digest = sha256Hex(Buffer.from(raw.payload, 'base64').toString('utf8'));
    }
    const sigs = Array.isArray(raw.signatures) ? raw.signatures : [];
    keyId = keyId || raw.keyId || raw.keyid || (sigs[0] && (sigs[0].keyid || sigs[0].keyId)) || null;
  }
  if (!digest) return null;
  return {
    digest: `sha256:${sanitizePlainText(String(digest).replace(/^sha256:/i, ''), 128)}`,
    keyId: keyId ? sanitizePlainText(keyId, 128) : 'unrecorded',
  };
}

function normalizeScanResult(scanResult, opts = {}) {
  const repository = sanitizePlainText((opts && opts.repository) || (scanResult && (scanResult.repository || scanResult.repo)) || '', 160) || null;
  const commitSha = sanitizePlainText((opts && opts.commitSha) || (scanResult && (scanResult.commitSha || scanResult.commit)) || '', 64) || null;
  const rawNoCi = (opts && typeof opts.noCiTestRunSection === 'string' && opts.noCiTestRunSection.trim())
    || (scanResult && typeof scanResult.noCiTestRunSection === 'string' && scanResult.noCiTestRunSection.trim())
    || '';
  const noCiTestRunSection = rawNoCi ? escapeAngles(neutralizeDangerousUris(stripControlChars(rawNoCi))).trim() : null;
  if (!scanResult || typeof scanResult !== 'object' || Array.isArray(scanResult)) {
    return {
      verdict: 'NOT CHECKED', findings: [], blocking: [], advisory: [],
      notCheckedModules: [{ module: 'scan', reason: 'scan result was missing or unreadable' }],
      attestation: extractAttestation(null, opts), repository, commitSha, noCiTestRunSection,
    };
  }
  const hasSignal = Array.isArray(scanResult.findings) || Array.isArray(scanResult.issues) || Array.isArray(scanResult.results) || Array.isArray(scanResult.failures)
    || typeof scanResult.verdict === 'string' || typeof scanResult.gateStatus === 'string'
    || Boolean(scanResult.gatetest && scanResult.gatetest.gateStatus)
    || Boolean(scanResult.summary && typeof scanResult.summary === 'object')
    || Array.isArray(scanResult.notCheckedModules) || scanResult.incomplete === true || scanResult.errored === true || Boolean(scanResult.error);

  const findings = extractRawFindings(scanResult);
  const blocking = findings.filter((f) => f.blocking);
  const advisory = findings.filter((f) => !f.blocking);
  const notCheckedModules = collectNotCheckedModules(scanResult);
  if (!hasSignal) notCheckedModules.push({ module: 'scan', reason: 'no scan findings or verdict supplied' });

  const rawV = String(scanResult.verdict || scanResult.gateStatus || (scanResult.gatetest && scanResult.gatetest.gateStatus) || '').toUpperCase().trim();
  let verdict = 'PASSED';
  if (blocking.length > 0 || rawV === 'BLOCKED' || rawV === 'FAIL' || rawV === 'FAILED') verdict = 'BLOCKED';
  else if (notCheckedModules.length > 0 || rawV === 'NOT CHECKED' || rawV === 'NOT_CHECKED' || rawV === 'PARTIAL' || rawV === 'INCOMPLETE' || rawV === 'ERROR') verdict = 'NOT CHECKED';
  else if (advisory.length > 0 || rawV === 'ADVISORY' || rawV === 'REPORT_ONLY' || rawV === 'WARNING') verdict = 'ADVISORY';

  return { verdict, findings, blocking, advisory, notCheckedModules, attestation: extractAttestation(scanResult, opts), repository, commitSha, noCiTestRunSection };
}

function renderFindingRows(items, cap, label, totalCount) {
  const shown = items.slice(0, cap);
  const total = Number.isInteger(totalCount) && totalCount > items.length ? totalCount : items.length;
  const rows = shown.map((f) => `| \`${escapeMarkdown(f.file)}:${f.startLine}\` | \`${escapeMarkdown(f.ruleId)}\` | ${f.cwe ? `\`${escapeMarkdown(f.cwe)}\`` : '—'} | ${escapeMarkdown(f.fix || f.message)} |`);
  if (total > shown.length) rows.push('', `... and ${total - shown.length} more ${label} findings`);
  return rows;
}

function buildMarkdownBody(state, budget, maxBlockingRows, maxAdvisoryRows) {
  const lines = [STICKY_COMMENT_MARKER, '', `## GateTest Sovereign Gate: \`${state.verdict}\``, '', `> ${BANNER_COPY[state.verdict]}`, ''];
  const meta = [];
  if (state.repository) meta.push(`**Repository:** \`${escapeMarkdown(state.repository)}\``);
  if (state.commitSha) meta.push(`**Commit:** \`${escapeMarkdown(state.commitSha)}\``);
  if (meta.length > 0) lines.push(meta.join(' · '), '');

  lines.push(
    '| Verdict | Blocking | Advisory | Not Checked |',
    '| --- | ---: | ---: | ---: |',
    `| \`${state.verdict}\` | ${state.blocking.length} | ${state.advisory.length} | ${state.notCheckedModules.length} |`,
    '',
  );
  if (state.attestation) {
    lines.push('### Cryptographic Attestation (DSSE)', `- **Digest:** \`${escapeMarkdown(state.attestation.digest)}\``, `- **Key ID:** \`${escapeMarkdown(state.attestation.keyId)}\``, '');
  }
  if (state.notCheckedModules.length > 0 || state.verdict === 'NOT CHECKED') {
    lines.push('### NOT CHECKED — Verification Gaps', '', 'The following checks did not complete and cannot be treated as a pass:', '');
    state.notCheckedModules.slice(0, 25).forEach((nc) => lines.push(`- \`${escapeMarkdown(nc.module)}\`: ${escapeMarkdown(nc.reason)}`));
    if (state.notCheckedModules.length > 25) lines.push(`- ... and ${state.notCheckedModules.length - 25} more unverified items`);
    lines.push('');
  }
  const listedBlocking = budget.listed.filter((f) => f.blocking);
  const listedAdvisory = budget.listed.filter((f) => !f.blocking);
  const totalBlocking = state.blocking.filter((f) => !isStyleNit(f)).length;
  const totalAdvisory = state.advisory.filter((f) => !isStyleNit(f)).length;
  if (listedBlocking.length > 0) {
    lines.push('### Blocking Findings', '', '| Location | Rule | CWE | Plain-English Fix |', '| --- | --- | --- | --- |', ...renderFindingRows(listedBlocking, maxBlockingRows, 'blocking', totalBlocking), '');
  }
  if (state.advisory.length > 0 && maxAdvisoryRows >= 0) {
    lines.push(`<details><summary>Advisory Findings (${state.advisory.length})</summary>`, '');
    if (listedAdvisory.length > 0 && maxAdvisoryRows > 0) {
      lines.push('| Location | Rule | CWE | Guidance |', '| --- | --- | --- | --- |', ...renderFindingRows(listedAdvisory, maxAdvisoryRows, 'advisory', totalAdvisory), '');
    } else if (listedAdvisory.length === 0 && totalAdvisory === 0 && budget.styleNitsFiltered > 0) {
      lines.push(`_${budget.styleNitsFiltered} low-priority style/info note(s) omitted by PR comment budget_`, '');
    } else {
      lines.push(`... and ${totalAdvisory || state.advisory.length} more advisory findings`, '');
    }
    lines.push('</details>', '');
  }
  if (state.noCiTestRunSection) {
    lines.push(state.noCiTestRunSection, '');
  }
  const shown = Math.min(listedBlocking.length, maxBlockingRows) + Math.min(listedAdvisory.length, Math.max(0, maxAdvisoryRows));
  const omitted = Math.max(budget.omittedCount, budget.totalActionable - shown);
  const omittedLine = omitted === budget.omittedCount ? budget.omittedSummary : formatOmittedSummary(omitted, budget.cap);
  if (omittedLine) lines.push(`_${omittedLine}_`, '');
  return `${lines.join('\n').trimEnd()}\n`;
}

function shouldPostComment(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const budget = applyCommentBudget(state.findings, { limit: opts.limit, newOnly: opts.newOnly });
  const forcePost = opts.forcePost === true || state.verdict === 'NOT CHECKED' || state.notCheckedModules.length > 0 || Boolean(state.noCiTestRunSection);
  const decision = decideCommentAction({
    actionableCount: budget.totalActionable,
    hasExistingStickyComment: opts.hasExistingStickyComment === true,
    forcePost,
  });
  return { ...decision, verdict: state.verdict, budget };
}

function renderMarkdownSummary(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const budget = applyCommentBudget(state.findings, { limit: opts.limit, newOnly: opts.newOnly });
  const rawMax = Number(opts.maxChars);
  const maxChars = Number.isFinite(rawMax) && rawMax >= 512 ? Math.min(Math.floor(rawMax), GITHUB_COMMENT_MAX_CHARS - 1) : DEFAULT_MAX_COMMENT_CHARS;
  let blockingCap = Math.min(budget.cap, positiveInt(opts.maxBlockingRows, budget.cap));
  let advisoryCap = opts.maxAdvisoryRows === 0 ? 0 : Math.min(budget.cap, positiveInt(opts.maxAdvisoryRows, budget.cap));

  let md = buildMarkdownBody(state, budget, blockingCap, advisoryCap);
  while (md.length > maxChars && advisoryCap > 0) {
    advisoryCap = Math.floor(advisoryCap / 2);
    md = buildMarkdownBody(state, budget, blockingCap, advisoryCap);
  }
  while (md.length > maxChars && blockingCap > 1) {
    blockingCap = Math.max(1, Math.floor(blockingCap / 2));
    md = buildMarkdownBody(state, budget, blockingCap, 0);
  }
  if (md.length > maxChars) {
    const suffix = `\n\n... and ${Math.max(1, state.findings.length)} more findings (truncated to fit VCS comment limit)\n`;
    const budgetChars = Math.max(STICKY_COMMENT_MARKER.length + 1, maxChars - suffix.length);
    md = `${md.slice(0, budgetChars).trimEnd()}${suffix}`;
  }
  return md;
}

const githubAnnotationLevel = (f) => (f.blocking ? 'failure' : (f.severity === 'info' || f.severity === 'note' || f.severity === 'low' ? 'notice' : 'warning'));

function formatGitHubCheckAnnotations(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const batchLimit = Math.min(GITHUB_ANNOTATIONS_BATCH_LIMIT, positiveInt(opts.batchSize, GITHUB_ANNOTATIONS_BATCH_LIMIT));
  const all = state.findings.map((f) => ({
    path: f.file,
    start_line: f.startLine,
    end_line: f.endLine,
    annotation_level: githubAnnotationLevel(f),
    title: sanitizePlainText(f.cwe ? `${f.ruleId} (${f.cwe})` : f.ruleId, 255),
    message: sanitizePlainText(f.fix ? `${f.message} Fix: ${f.fix}` : f.message, 600),
  }));
  const batches = [];
  for (let i = 0; i < all.length; i += batchLimit) batches.push(all.slice(i, i + batchLimit));
  const conclusion = state.verdict === 'BLOCKED' ? 'failure'
    : (state.verdict === 'NOT CHECKED' ? 'action_required' : (state.verdict === 'ADVISORY' ? 'neutral' : 'success'));
  const annotations = batches[0] || [];
  return { verdict: state.verdict, conclusion, annotations, batches, total: all.length, truncated: all.length > annotations.length };
}

function gitlabSeverity(f) {
  if (f.blocking) return f.severity === 'critical' || f.severity === 'blocker' ? 'blocker' : 'critical';
  if (f.severity === 'high' || f.severity === 'error' || f.severity === 'critical') return 'major';
  return f.severity === 'info' || f.severity === 'note' || f.severity === 'low' ? 'info' : 'minor';
}

function formatGitLabCodeQuality(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const seen = new Map();
  const report = state.findings.map((f) => {
    const base = `${f.ruleId}\0${f.file}\0${f.startLine}\0${f.message}`;
    const idx = seen.get(base) || 0;
    seen.set(base, idx + 1);
    return {
      description: sanitizePlainText(f.fix ? `${f.message} (${f.fix})` : f.message, 500),
      check_name: f.ruleId,
      fingerprint: sha256Hex(idx === 0 ? base : `${base}\0#${idx}`),
      severity: gitlabSeverity(f),
      location: { path: f.file, lines: { begin: f.startLine } },
    };
  });
  if (state.verdict === 'NOT CHECKED' || state.notCheckedModules.length > 0) {
    const summary = state.notCheckedModules.map((nc) => `${nc.module}: ${nc.reason}`).join('; ');
    const desc = sanitizePlainText(`GateTest NOT CHECKED — incomplete verification (${summary || 'no checks ran'})`, 500);
    report.push({
      description: desc,
      check_name: 'gatetest:not-checked',
      fingerprint: sha256Hex(`gatetest:not-checked\0${desc}`),
      severity: 'major',
      location: { path: '.gatetest.json', lines: { begin: 1 } },
    });
  }
  return report;
}

function bitbucketSeverity(f) {
  if (f.blocking && (f.severity === 'critical' || f.severity === 'blocker')) return 'CRITICAL';
  if (f.blocking || f.severity === 'high' || f.severity === 'error') return 'HIGH';
  return f.severity === 'low' || f.severity === 'info' || f.severity === 'note' ? 'LOW' : 'MEDIUM';
}

function formatBitbucketCodeInsights(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const limit = Math.min(BITBUCKET_ANNOTATIONS_LIMIT, positiveInt(opts.maxAnnotations, BITBUCKET_ANNOTATIONS_LIMIT));
  const result = state.verdict === 'BLOCKED' || state.verdict === 'NOT CHECKED' ? 'FAIL' : 'PASS';
  const details = state.verdict === 'NOT CHECKED'
    ? `NOT CHECKED: ${state.notCheckedModules.length} verification gap(s) prevent a passing verdict.`
    : `${state.verdict}: ${state.blocking.length} blocking, ${state.advisory.length} advisory, ${state.notCheckedModules.length} not checked.`;
  const data = [
    { title: 'Verdict', type: 'TEXT', value: state.verdict },
    { title: 'Blocking Findings', type: 'NUMBER', value: state.blocking.length },
    { title: 'Advisory Findings', type: 'NUMBER', value: state.advisory.length },
    { title: 'Not Checked Modules', type: 'NUMBER', value: state.notCheckedModules.length },
  ];
  if (state.attestation) {
    data.push(
      { title: 'DSSE Digest', type: 'TEXT', value: state.attestation.digest },
      { title: 'Attestation Key ID', type: 'TEXT', value: state.attestation.keyId },
    );
  }
  const annotations = state.findings.slice(0, limit).map((f, idx) => ({
    external_id: `gt-${sha256Hex(`${f.ruleId}\0${f.file}\0${f.startLine}\0${idx}`).slice(0, 24)}`,
    path: f.file,
    line: f.startLine,
    annotation_type: f.blocking || Boolean(f.cwe) ? 'VULNERABILITY' : 'CODE_SMELL',
    severity: bitbucketSeverity(f),
    summary: sanitizePlainText(`${f.ruleId}: ${f.message}`, 450),
    details: sanitizePlainText(f.fix || f.message, 2000),
  }));
  return {
    reportType: 'SECURITY', title: 'GateTest Sovereign Verification', reporter: 'GateTest',
    verdict: state.verdict, result, details: sanitizePlainText(details, 450), data, annotations,
  };
}

function formatAzureDevOpsThreads(scanResult, opts = {}) {
  const state = normalizeScanResult(scanResult, opts);
  const maxThreads = positiveInt(opts.maxThreads, 50);
  const threads = [];
  if (opts.includeSummaryThread === true || (state.verdict === 'NOT CHECKED' && state.findings.length === 0)) {
    threads.push({
      comments: [{ parentCommentId: 0, content: renderMarkdownSummary(scanResult, opts), commentType: 1 }],
      threadContext: null,
      status: state.verdict === 'BLOCKED' || state.verdict === 'NOT CHECKED' ? 'active' : 'closed',
    });
  }
  for (const f of state.findings.slice(0, maxThreads)) {
    const tag = f.blocking ? 'BLOCKING' : 'ADVISORY';
    const cwePart = f.cwe ? ` (${escapeMarkdown(f.cwe)})` : '';
    const fixPart = f.fix ? `\n\n**Fix:** ${escapeMarkdown(f.fix)}` : '';
    threads.push({
      comments: [{ parentCommentId: 0, content: `**[GateTest ${tag}]** \`${escapeMarkdown(f.ruleId)}\`${cwePart}\n\n${escapeMarkdown(f.message)}${fixPart}`, commentType: 1 }],
      threadContext: { filePath: `/${f.file}`, rightFileStart: { line: f.startLine, offset: 1 }, rightFileEnd: { line: f.endLine, offset: 1 } },
      status: f.blocking ? 'active' : 'closed',
    });
  }
  return threads;
}

module.exports = {
  STICKY_COMMENT_MARKER, GITHUB_COMMENT_MAX_CHARS, GITHUB_ANNOTATIONS_BATCH_LIMIT,
  DEFAULT_MAX_COMMENT_ITEMS, MAX_COMMENT_ITEMS_CEILING,
  stripControlChars, escapeMarkdown, normalizeScanResult,
  applyCommentBudget, decideCommentAction, shouldPostComment,
  renderMarkdownSummary, formatGitHubCheckAnnotations, formatGitLabCodeQuality,
  formatBitbucketCodeInsights, formatAzureDevOpsThreads,
};
