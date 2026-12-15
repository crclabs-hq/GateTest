'use strict';

/**
 * Engine rule `security:string-timer` driver (analysis lives in `js-security-guards.js`).
 * Mirrors `src/core/env-exfil-scan.js`: enforces three-state honesty by recording an
 * explicit `notChecked` check whenever parsing fails, times out, hits budget, or lacks
 * the TypeScript compiler — never returning a silent clean pass.
 */

const { repoRelative } = require('./repo-path');
const { isOwnGateTestRepo } = require('./repo-root');
const { honoured } = require('./inline-markers');
const { isIllustrationPath } = require('./scan-scope');
const { isTestPath } = require('./test-paths');
const { JS_SOURCE_EXTS } = require('./source-extensions');

const MAX_BYTES = 2 * 1024 * 1024;
const COMPILER_GAP_PREFIX = 'security:string-timer-not-checked:';

/** True iff `check` is a compiler-unavailable gap emitted by `scanStringTimers`. */
function isStringTimerCompilerGap(check) {
  return Boolean(check && check.notChecked && check.reasonKind === 'tool-missing' && String(check.name || '').startsWith(COMPILER_GAP_PREFIX));
}

function recordCompilerGap(result, rel) {
  result.addCheck(`${COMPILER_GAP_PREFIX}${rel}`, false, {
    severity: 'info',
    notChecked: true,
    file: rel,
    reasonKind: 'tool-missing',
    message: `${rel} not checked by security:string-timer: it needs the TypeScript compiler (TSX or decorators), which is not installed here.`,
  });
}

/**
 * Engine rule `security:string-timer` (warning: no judged third-party precision
 * standing yet). `mod` is `SecurityModule`; `// gatetest-pattern-ok` suppresses.
 */
function scanStringTimers(mod, projectRoot, result, scanSites, hasTimerMention) {
  const scannerPath = isOwnGateTestRepo(projectRoot)
    ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
    : /(?:^|\/)tests\//;
  for (const file of mod._within(mod._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
    const rel = repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (scannerPath.test(rel) || isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) continue;
    const content = mod._readSafe(file, rel, result);
    if (content === null || !hasTimerMention.test(content)) continue;
    if (content.length > MAX_BYTES) {
      mod._recordNotChecked(result, rel, { reason: 'oversize', size: content.length, maxBytes: MAX_BYTES });
      continue;
    }
    try {
      const lines = content.split(/\r?\n/);
      const scanned = scanSites(content);
      if (!scanned.ok && scanned.reason === 'compiler_unavailable') {
        recordCompilerGap(result, rel);
        continue;
      }
      if (!scanned.ok) {
        mod._recordNotChecked(result, rel, { reason: scanned.reason });
        continue;
      }
      for (const f of scanned.findings) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:string-timer:${rel}:${f.line}`, false, {
          file: rel,
          line: f.line,
          severity: 'warning',
          message: `${rel}:${f.line} ${f.callee}() called with a string or request-controlled code argument (equivalent to eval)`,
          suggestion: 'Pass a function reference or arrow function to timers instead of a string or request value.',
        });
      }
    } catch (err) { mod._recordNotChecked(result, rel, err); }
  }
}

module.exports = { scanStringTimers, isStringTimerCompilerGap, COMPILER_GAP_PREFIX };
