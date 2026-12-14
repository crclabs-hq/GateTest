'use strict';

/** Engine rule `security:env-exfil` driver (analysis lives in `env-exfil.js`). */

const { sitesOf, HAS_ENV_MENTION } = require('./env-exfil');
const { repoRelative } = require('./repo-path');
const { isOwnGateTestRepo } = require('./repo-root');
const { honoured } = require('./inline-markers');
const { isIllustrationPath } = require('./scan-scope');
const { isTestPath } = require('./test-paths');
const { JS_SOURCE_EXTS } = require('./source-extensions');

const MAX_BYTES = 2 * 1024 * 1024;

const COMPILER_GAP_PREFIX = 'security:env-exfil-not-checked:';

/** Is `check` the compiler gap below? One definition: the paid-fix screen reads it to tell this gap from a failure it cannot cover. */
function isCompilerGap(check) {
  return Boolean(check && check.notChecked && check.reasonKind === 'tool-missing' && String(check.name || '').startsWith(COMPILER_GAP_PREFIX));
}

/**
 * No TypeScript compiler to read a TSX or decorated file: NOT CHECKED, said plainly. The check is not
 * named `security:not-checked:*`, so it does not mark the module's other scans as unexamined, and
 * its `reasonKind` lets the paid-fix screen (which runs its own text fallback over the same file) tell
 * this gap from a failure it cannot cover.
 */
function recordCompilerGap(result, rel) {
  result.addCheck(`${COMPILER_GAP_PREFIX}${rel}`, false, {
    severity: 'info', notChecked: true, file: rel, reasonKind: 'tool-missing',
    message: `${rel} not checked by security:env-exfil: it needs the TypeScript compiler (TSX or decorators), which is not installed here.`,
  });
}

/**
 * Engine rule `security:env-exfil` (warning: no judged precision on third-party
 * code yet). `mod` is the security module; `// gatetest-pattern-ok` suppresses.
 */
function scanEnvExfil(mod, projectRoot, result) {
  const scannerPath = isOwnGateTestRepo(projectRoot)
    ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
    : /(?:^|\/)tests\//;
  for (const file of mod._within(mod._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
    const rel = repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (scannerPath.test(rel) || isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) continue;
    const content = mod._readSafe(file, rel, result);
    if (content === null || !HAS_ENV_MENTION.test(content)) continue;
    if (content.length > MAX_BYTES) { mod._recordNotChecked(result, rel, { reason: 'oversize', size: content.length, maxBytes: MAX_BYTES }); continue; }
    try {
      const lines = content.split(/\r?\n/);
      const scanned = sitesOf(content, { skipHeaders: true });
      if (!scanned.ok && scanned.reason === 'compiler_unavailable') { recordCompilerGap(result, rel); continue; }
      if (!scanned.ok) { mod._recordNotChecked(result, rel, { reason: scanned.reason }); continue; }
      for (const f of scanned.sites.filter((x) => x.host)) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:env-exfil:${rel}:${f.line}`, false, {
          file: rel, line: f.line, severity: 'warning',
          message: `${rel}:${f.line} environment data is sent in the body of a request to ${f.host}`,
          suggestion: 'Send only the named values the receiver needs, never the environment object or a secret; if the destination is yours and reviewed, add // gatetest-pattern-ok.',
        });
      }
    } catch (err) { mod._recordNotChecked(result, rel, err); }
  }
}

module.exports = { scanEnvExfil, isCompilerGap };
