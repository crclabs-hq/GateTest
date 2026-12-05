'use strict';

/**
 * Shared file-size OOM guard, config root resolver, and honest NOT CHECKED
 * helper for static-analysis modules (prevents null-deref crashes and multi-MB
 * string/Int32Array OOM allocations in hosted workers).
 */

const fs = require('fs');
const { failureDetails } = require('./diagnostic');

const DEFAULT_MAX_MODULE_FILE_BYTES = 5 * 1024 * 1024;

function resolveProjectRoot(config) {
  return (config && typeof config.projectRoot === 'string' && config.projectRoot) || process.cwd();
}

function ensureResult(result) {
  return result && typeof result.addCheck === 'function' ? result : { checks: [], addCheck() {} };
}

const ALLOWED_NOT_CHECKED_REASONS = new Set(['oversize', 'read-error', 'scan-error']);

function safeReadTextFile(filePath, maxBytes = DEFAULT_MAX_MODULE_FILE_BYTES) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { ok: false, reason: 'read-error', error: 'Not a regular file' };
    }
    if (stat.size > maxBytes) {
      return { ok: false, reason: 'oversize', size: stat.size, maxBytes };
    }
    return { ok: true, content: fs.readFileSync(filePath, 'utf8'), size: stat.size };
  } catch (err) {
    return {
      ok: false,
      reason: 'read-error',
      error: err && err.message ? err.message : String(err),
    };
  }
}

function recordFileNotChecked(result, prefix, rel, detail) {
  if (!result || typeof result.addCheck !== 'function') return;
  const rawReason = detail && typeof detail === 'object' && !(detail instanceof Error) ? detail.reason : null;
  const reason = ALLOWED_NOT_CHECKED_REASONS.has(rawReason) ? rawReason : 'scan-error';
  let sentence;
  let err = null;
  if (reason === 'oversize') {
    sentence = `${rel} not checked: file size (${detail.size} bytes) exceeds the ${detail.maxBytes}-byte scan limit.`;
  } else if (reason === 'read-error') {
    sentence = `${rel} not checked: file could not be read.`;
    err = detail && !(detail instanceof Error) && detail.error ? detail.error : null;
  } else {
    sentence = `${rel} not checked: analysis failed unexpectedly.`;
    err = detail && !(detail instanceof Error) && detail.error !== undefined ? detail.error : detail;
  }
  result.addCheck(`${prefix}:not-checked:${rel}`, false, failureDetails(sentence, err, {
    severity: 'info',
    notChecked: true,
    file: rel,
    reason,
  }));
}

module.exports = {
  DEFAULT_MAX_MODULE_FILE_BYTES,
  resolveProjectRoot,
  ensureResult,
  safeReadTextFile,
  recordFileNotChecked,
};
