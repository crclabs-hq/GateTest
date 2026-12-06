'use strict';

/**
 * Shared crash-hardening helpers for SecurityModule: safe cached reads with
 * deduplicated per-file NOT CHECKED reporting, aggregate memory caps, and
 * regex metacharacter escaping.
 */

const { failureDetails } = require('./diagnostic');
const { safeReadTextFile, recordFileNotChecked } = require('./module-file-guard');

const MAX_AGGREGATE_TEXT_BYTES = 16 * 1024 * 1024;
const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function recordSecurityNotChecked(mod, result, rel, detail) {
  if (!result || typeof result.addCheck !== 'function') return;
  const key = String(rel || '').replace(/\\/g, '/');
  if (mod && mod._notCheckedFiles) {
    if (mod._notCheckedFiles.has(key)) return;
    mod._notCheckedFiles.add(key);
  }
  if (detail && !(detail instanceof Error) && detail.reason === 'memory-cap') {
    const checkName = `security:not-checked:${key}`;
    if (Array.isArray(result.checks) && result.checks.some((c) => c && c.name === checkName)) return;
    result.addCheck(checkName, false, failureDetails(`${key} not checked: aggregate scan memory limit exceeded.`, detail.error || null, {
      severity: 'info',
      notChecked: true,
      file: key,
      reason: 'memory-cap',
    }));
    return;
  }
  recordFileNotChecked(result, 'security', key, detail);
}

function readCachedResult(mod, file, cacheChars) {
  const c = mod && mod._cache;
  if (c && c.reads.has(file)) return c.reads.get(file);
  const res = safeReadTextFile(file);
  if (c) {
    if (!res.ok) c.reads.set(file, res);
    else if (c.readChars + res.content.length <= cacheChars) { c.reads.set(file, res); c.readChars += res.content.length; }
  }
  return res;
}

function readSecurityFile(mod, file, rel, result, cacheChars) {
  const res = readCachedResult(mod, file, cacheChars);
  if (!res.ok) { recordSecurityNotChecked(mod, result, rel, res); return null; }
  return res.content;
}

function hasFileNotChecked(mod, result) {
  if (mod && mod._notCheckedFiles && mod._notCheckedFiles.size > 0) return true;
  return Boolean(result && Array.isArray(result.checks) && result.checks.some((c) => c && c.notChecked && String(c.name || '').startsWith('security:not-checked:')));
}

function propagateSecurityNotChecked(mod, result) {
  if (!hasFileNotChecked(mod, result) || !result || !Array.isArray(result.checks)) return;
  for (const c of result.checks) {
    if (c && c.passed === true && /^security:(?:source-scan|sql-injection-scan|secrets-scan|licenses)$/.test(String(c.name || ''))) c.notChecked = true;
  }
}

function collectBoundedSources(mod, files, projectRoot, result, repoRelative, shouldSkip, maxFileBytes, maxTotalBytes = MAX_AGGREGATE_TEXT_BYTES) {
  const items = [];
  let totalBytes = 0;
  for (const file of mod._within(files)) {
    const relPath = repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (shouldSkip(relPath, file)) continue;
    const content = mod._readSafe(file, relPath, result);
    if (content === null) continue;
    if (maxFileBytes && content.length > maxFileBytes) {
      recordSecurityNotChecked(mod, result, relPath, { reason: 'oversize', size: content.length, maxBytes: maxFileBytes });
      continue;
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (totalBytes + bytes > maxTotalBytes) {
      recordSecurityNotChecked(mod, result, relPath, { reason: 'memory-cap', error: `Aggregate text cap (${maxTotalBytes} bytes) exceeded` });
      continue;
    }
    totalBytes += bytes;
    items.push({ relPath, content });
  }
  return items;
}

module.exports = {
  MAX_AGGREGATE_TEXT_BYTES, escapeRegExp, recordSecurityNotChecked, readCachedResult,
  readSecurityFile, hasFileNotChecked, propagateSecurityNotChecked, collectBoundedSources,
};
