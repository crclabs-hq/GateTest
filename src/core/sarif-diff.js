'use strict';

/**
 * Deterministic SARIF 2.1.0 Differential Regression & Ratchet Engine (`sarif-diff.js`).
 * Offline, zero-dep SARIF 2.1.0 validator, line-shift-resistant fingerprinter,
 * multiset differential ratchet (PASSED | BLOCKED | ADVISORY | NOT CHECKED),
 * symlink-safe O_NOFOLLOW + fstatSync file reader, and Markdown renderer.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const SARIF_VERSION = '2.1.0';
const MAX_SARIF_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const VALID_LEVELS = new Set(['error', 'warning', 'note', 'none']);
const LEVEL_RANK = { error: 0, warning: 1, note: 2 };
const MAX_MD_ROWS = 20;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const sha256Hex = (str) => crypto.createHash('sha256').update(str, 'utf8').digest('hex');

function normalizePosixPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) p = p.replace(/^file:\/\/+/i, '');
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  p = p.replace(/^\/+/, '');
  return p.split('/').filter((seg) => seg && seg !== '.').join('/');
}

function normalizeText(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim() : '';
}

function normalizeLevel(rawLevel, fallbackLevel) {
  for (const val of [rawLevel, fallbackLevel]) {
    const c = typeof val === 'string' ? val.trim().toLowerCase() : '';
    if (VALID_LEVELS.has(c)) return c === 'none' ? 'note' : c;
  }
  return 'warning';
}

function canonicalPartialFingerprints(pf) {
  if (!isPlainObject(pf)) return '';
  const entries = [];
  for (const key of Object.keys(pf).sort()) {
    if (typeof pf[key] === 'string' && pf[key].trim()) entries.push(`${key}=${pf[key].trim()}`);
  }
  return entries.join('\x1f');
}

function computeFindingFingerprint(finding) {
  const f = isPlainObject(finding) ? finding : {};
  const ruleId = typeof f.ruleId === 'string' ? f.ruleId.trim() : '';
  const loc = Array.isArray(f.locations) && isPlainObject(f.locations[0]) ? f.locations[0] : null;
  const phys = loc && isPlainObject(loc.physicalLocation) ? loc.physicalLocation : null;
  const rawPath = typeof f.filePath === 'string'
    ? f.filePath
    : (phys && isPlainObject(phys.artifactLocation) ? phys.artifactLocation.uri : '');
  const normalizedPath = normalizePosixPath(rawPath);

  const pfCanonical = canonicalPartialFingerprints(f.partialFingerprints);
  if (pfCanonical) return sha256Hex(`pf\0${ruleId}\0${normalizedPath}\0${pfCanonical}`);

  const rawSnippet = typeof f.snippet === 'string'
    ? f.snippet
    : (phys && isPlainObject(phys.region) && isPlainObject(phys.region.snippet) ? phys.region.snippet.text : '');
  const rawMessage = typeof f.message === 'string'
    ? f.message
    : (isPlainObject(f.message) ? (f.message.text || f.message.markdown || '') : '');
  const basis = normalizeText(rawSnippet) || normalizeText(rawMessage);
  return sha256Hex(`${ruleId}\0${normalizedPath}\0${basis}`);
}

function extractRuleDefaultLevels(run) {
  const map = new Map();
  const rules = run && isPlainObject(run.tool) && isPlainObject(run.tool.driver) && Array.isArray(run.tool.driver.rules)
    ? run.tool.driver.rules
    : [];
  for (const rule of rules) {
    if (!isPlainObject(rule) || typeof rule.id !== 'string' || !rule.id.trim()) continue;
    const lvl = isPlainObject(rule.defaultConfiguration) ? rule.defaultConfiguration.level : undefined;
    if (typeof lvl === 'string' && VALID_LEVELS.has(lvl.trim().toLowerCase())) {
      map.set(rule.id.trim(), lvl.trim().toLowerCase());
    }
  }
  return map;
}

function extractSarifFindings(sarifObj) {
  const errors = [];
  const incompleteRuns = [];
  const findings = [];
  const toolNames = [];

  if (!isPlainObject(sarifObj)) {
    return { ok: false, valid: false, complete: false, executionSuccessful: false, errors: ['SARIF payload must be a plain JSON object'], incompleteRuns, findings, runCount: 0, toolNames };
  }
  if (sarifObj.version !== SARIF_VERSION) {
    errors.push(`Unsupported SARIF version "${String(sarifObj.version)}" (expected "${SARIF_VERSION}")`);
  }
  if (!Array.isArray(sarifObj.runs)) {
    errors.push('SARIF "runs" property must be an array');
    return { ok: false, valid: false, complete: false, executionSuccessful: false, errors, incompleteRuns, findings, runCount: 0, toolNames };
  }

  sarifObj.runs.forEach((run, runIdx) => {
    if (!isPlainObject(run)) { errors.push(`runs[${runIdx}] must be an object`); return; }
    const driverName = isPlainObject(run.tool) && isPlainObject(run.tool.driver) && typeof run.tool.driver.name === 'string'
      ? run.tool.driver.name.trim() : '';
    if (driverName) toolNames.push(driverName);

    if (run.invocations !== undefined) {
      if (!Array.isArray(run.invocations)) {
        errors.push(`runs[${runIdx}].invocations must be an array`);
      } else {
        run.invocations.forEach((inv, invIdx) => {
          if (!isPlainObject(inv)) errors.push(`runs[${runIdx}].invocations[${invIdx}] must be an object`);
          else if (inv.executionSuccessful === false) incompleteRuns.push(`runs[${runIdx}].invocations[${invIdx}] reported executionSuccessful=false`);
        });
      }
    }

    if (run.results !== undefined && !Array.isArray(run.results)) {
      errors.push(`runs[${runIdx}].results must be an array`);
      return;
    }

    const ruleDefaults = extractRuleDefaultLevels(run);
    const results = Array.isArray(run.results) ? run.results : [];

    results.forEach((result, resIdx) => {
      if (!isPlainObject(result)) { errors.push(`runs[${runIdx}].results[${resIdx}] must be an object`); return; }
      if (result.kind === 'pass' || result.kind === 'notApplicable') return;

      const ruleId = typeof result.ruleId === 'string' && result.ruleId.trim() ? result.ruleId.trim() : 'unknown';
      const level = normalizeLevel(result.level, ruleDefaults.get(ruleId));
      const loc = Array.isArray(result.locations) && isPlainObject(result.locations[0]) ? result.locations[0] : null;
      const phys = loc && isPlainObject(loc.physicalLocation) ? loc.physicalLocation : null;
      const art = phys && isPlainObject(phys.artifactLocation) ? phys.artifactLocation : null;
      const reg = phys && isPlainObject(phys.region) ? phys.region : null;

      const filePath = normalizePosixPath(art && typeof art.uri === 'string' ? art.uri : '');
      const startLine = reg && Number.isInteger(reg.startLine) && reg.startLine >= 1 ? reg.startLine : null;
      const snippet = reg && isPlainObject(reg.snippet) && typeof reg.snippet.text === 'string' ? normalizeText(reg.snippet.text) : '';
      const message = isPlainObject(result.message) && typeof result.message.text === 'string'
        ? normalizeText(result.message.text)
        : (isPlainObject(result.message) && typeof result.message.markdown === 'string' ? normalizeText(result.message.markdown) : '');
      const partialFingerprints = isPlainObject(result.partialFingerprints) ? { ...result.partialFingerprints } : undefined;

      const finding = {
        ruleId,
        level,
        filePath,
        startLine,
        message,
        snippet,
        fingerprint: computeFindingFingerprint({ ruleId, filePath, snippet, message, partialFingerprints }),
      };
      if (partialFingerprints) finding.partialFingerprints = partialFingerprints;
      findings.push(finding);
    });
  });

  const valid = errors.length === 0;
  const complete = incompleteRuns.length === 0;
  return { ok: valid && complete, valid, complete, executionSuccessful: complete, errors, incompleteRuns, findings, runCount: sarifObj.runs.length, toolNames };
}

function compareFindings(a, b) {
  const rankDiff = (LEVEL_RANK[a.level] ?? 3) - (LEVEL_RANK[b.level] ?? 3);
  if (rankDiff !== 0) return rankDiff;
  if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
  const lineDiff = (a.startLine ?? 0) - (b.startLine ?? 0);
  if (lineDiff !== 0) return lineDiff;
  if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
  return a.fingerprint < b.fingerprint ? -1 : (a.fingerprint > b.fingerprint ? 1 : 0);
}

function groupByFingerprint(findings) {
  const buckets = new Map();
  for (const finding of findings) {
    let list = buckets.get(finding.fingerprint);
    if (!list) { list = []; buckets.set(finding.fingerprint, list); }
    list.push(finding);
  }
  for (const list of buckets.values()) list.sort(compareFindings);
  return buckets;
}

function buildNotCheckedResult(reasons, opts = {}) {
  const failOnWarning = Boolean(opts && opts.failOnWarning);
  return {
    verdict: 'NOT CHECKED',
    reasons,
    newFindings: [],
    fixedFindings: [],
    persistentFindings: [],
    newBlockingCount: 0,
    newAdvisoryCount: 0,
    deltaTotal: 0,
    deltaBlocking: 0,
    burndownRatePct: 0,
    summary: {
      baselineTotal: 0, currentTotal: 0, baselineBlocking: 0, currentBlocking: 0,
      newCount: 0, newBlockingCount: 0, newAdvisoryCount: 0,
      fixedCount: 0, persistentCount: 0, deltaTotal: 0, deltaBlocking: 0, burndownRatePct: 0,
    },
    options: { failOnWarning },
  };
}

function diffSarifReports(baselineSarif, currentSarif, opts = {}) {
  const failOnWarning = Boolean(opts && opts.failOnWarning);
  const baseline = extractSarifFindings(baselineSarif);
  const current = extractSarifFindings(currentSarif);

  const reasons = [
    ...baseline.errors.map((e) => `baseline invalid: ${e}`),
    ...baseline.incompleteRuns.map((e) => `baseline incomplete: ${e}`),
    ...current.errors.map((e) => `current invalid: ${e}`),
    ...current.incompleteRuns.map((e) => `current incomplete: ${e}`),
  ];
  if (reasons.length > 0) return buildNotCheckedResult(reasons, { failOnWarning });

  const baseBuckets = groupByFingerprint(baseline.findings);
  const currBuckets = groupByFingerprint(current.findings);
  const allFingerprints = new Set([...baseBuckets.keys(), ...currBuckets.keys()]);

  const newFindings = [];
  const fixedFindings = [];
  const persistentFindings = [];

  for (const fp of allFingerprints) {
    const baseList = baseBuckets.get(fp) || [];
    const currList = currBuckets.get(fp) || [];
    const matched = Math.min(baseList.length, currList.length);
    for (let i = 0; i < matched; i += 1) {
      persistentFindings.push({ ...currList[i], baselineStartLine: baseList[i].startLine });
    }
    for (let i = matched; i < currList.length; i += 1) newFindings.push(currList[i]);
    for (let i = matched; i < baseList.length; i += 1) fixedFindings.push(baseList[i]);
  }

  newFindings.sort(compareFindings);
  fixedFindings.sort(compareFindings);
  persistentFindings.sort(compareFindings);

  const isBlocking = (f) => f.level === 'error' || (failOnWarning && f.level === 'warning');
  const newBlockingCount = newFindings.filter(isBlocking).length;
  const newAdvisoryCount = newFindings.length - newBlockingCount;
  const baselineTotal = baseline.findings.length;
  const currentTotal = current.findings.length;
  const baselineBlocking = baseline.findings.filter(isBlocking).length;
  const currentBlocking = current.findings.filter(isBlocking).length;
  const deltaTotal = currentTotal - baselineTotal;
  const deltaBlocking = currentBlocking - baselineBlocking;
  const burndownRatePct = baselineTotal === 0
    ? 0
    : Number((((baselineTotal - currentTotal) / baselineTotal) * 100).toFixed(2));

  let verdict = 'PASSED';
  if (newBlockingCount > 0) verdict = 'BLOCKED';
  else if (newAdvisoryCount > 0) verdict = 'ADVISORY';

  return {
    verdict,
    reasons: [],
    newFindings,
    fixedFindings,
    persistentFindings,
    newBlockingCount,
    newAdvisoryCount,
    deltaTotal,
    deltaBlocking,
    burndownRatePct,
    summary: {
      baselineTotal, currentTotal, baselineBlocking, currentBlocking,
      newCount: newFindings.length, newBlockingCount, newAdvisoryCount,
      fixedCount: fixedFindings.length, persistentCount: persistentFindings.length,
      deltaTotal, deltaBlocking, burndownRatePct,
    },
    options: { failOnWarning },
  };
}

function readBoundedJsonNoFollow(filePath, maxBytes) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return { ok: false, error: 'invalid file path' };
  }
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, error: 'target is not a regular file' };
    if (stat.size > maxBytes) return { ok: false, error: `file exceeds ${maxBytes} byte limit` };

    const chunks = [];
    let totalBytes = 0;
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, stat.size + 1)));
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return { ok: false, error: `file exceeds ${maxBytes} byte limit` };
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    try {
      return { ok: true, data: JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) };
    } catch {
      return { ok: false, error: 'malformed JSON payload' };
    }
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_IO';
    return { ok: false, error: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `unable to read file (${code})` };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* error-ok: fd already closed */ }
    }
  }
}

function diffSarifFiles(baselinePath, currentPath, opts = {}) {
  const maxBytes = opts && Number.isInteger(opts.maxBytes) && opts.maxBytes > 0
    ? Math.min(opts.maxBytes, MAX_SARIF_BYTES)
    : MAX_SARIF_BYTES;
  const baseRead = readBoundedJsonNoFollow(baselinePath, maxBytes);
  const currRead = readBoundedJsonNoFollow(currentPath, maxBytes);

  const reasons = [];
  if (!baseRead.ok) reasons.push(`baseline file: ${baseRead.error}`);
  if (!currRead.ok) reasons.push(`current file: ${currRead.error}`);
  if (reasons.length > 0) return buildNotCheckedResult(reasons, opts);
  return diffSarifReports(baseRead.data, currRead.data, opts);
}

function escapeMdCell(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\|/g, '\\|')
    .replace(/\r\n?|\n/g, ' ')
    .trim();
}

function renderFindingsTable(title, findings) {
  if (!Array.isArray(findings) || findings.length === 0) return '';
  const shown = findings.slice(0, MAX_MD_ROWS);
  const lines = [`### ${title} (${findings.length})`, '', '| Level | Rule | Location | Message |', '| --- | --- | --- | --- |'];
  for (const f of shown) {
    const loc = f.filePath ? `${f.filePath}${f.startLine ? `:${f.startLine}` : ''}` : '-';
    lines.push(`| ${escapeMdCell(f.level)} | \`${escapeMdCell(f.ruleId)}\` | \`${escapeMdCell(loc)}\` | ${escapeMdCell(f.message)} |`);
  }
  if (findings.length > shown.length) lines.push('', `_Showing top ${shown.length} of ${findings.length} findings._`);
  return lines.join('\n');
}

function renderSarifDiffMarkdown(diffResult) {
  const res = isPlainObject(diffResult) ? diffResult : buildNotCheckedResult(['missing diff result']);
  const verdict = typeof res.verdict === 'string' ? res.verdict : 'NOT CHECKED';
  const s = isPlainObject(res.summary) ? res.summary : {};
  const deltaSign = (n) => (n > 0 ? `+${n}` : `${n || 0}`);
  const sections = [`## SARIF 2.1.0 Differential Ratchet — \`[${verdict}]\``];

  if (verdict === 'NOT CHECKED') {
    const reasons = Array.isArray(res.reasons) && res.reasons.length > 0 ? res.reasons : ['Verification could not complete.'];
    sections.push('', '> **Fail-Closed Notice:** Ratchet evaluation did not complete cleanly and returned `NOT CHECKED`.', '', ...reasons.map((r) => `- ${escapeMdCell(r)}`));
    return `${sections.join('\n')}\n`;
  }

  sections.push(
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Verdict | **${escapeMdCell(verdict)}** |`,
    `| Baseline Findings | ${s.baselineTotal ?? 0} (${s.baselineBlocking ?? 0} blocking) |`,
    `| Current Findings | ${s.currentTotal ?? 0} (${s.currentBlocking ?? 0} blocking) |`,
    `| Net Delta | ${deltaSign(s.deltaTotal ?? 0)} total / ${deltaSign(s.deltaBlocking ?? 0)} blocking |`,
    `| Burndown Rate | ${s.burndownRatePct ?? 0}% |`,
    `| New Regressions | ${s.newCount ?? 0} (${s.newBlockingCount ?? 0} blocking, ${s.newAdvisoryCount ?? 0} advisory) |`,
    `| Fixed (Burndown) | ${s.fixedCount ?? 0} |`,
    `| Persistent Debt | ${s.persistentCount ?? 0} |`,
  );

  const newTable = renderFindingsTable('New Findings (Regressions)', res.newFindings);
  if (newTable) sections.push('', newTable);
  const fixedTable = renderFindingsTable('Fixed Findings (Burndown)', res.fixedFindings);
  if (fixedTable) sections.push('', fixedTable);
  return `${sections.join('\n')}\n`;
}

module.exports = {
  SARIF_VERSION,
  MAX_SARIF_BYTES,
  extractSarifFindings,
  computeFindingFingerprint,
  diffSarifReports,
  diffSarifFiles,
  renderSarifDiffMarkdown,
};
