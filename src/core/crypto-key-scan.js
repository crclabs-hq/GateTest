'use strict';

/**
 * File walk for CWE-321, a hard-coded cryptographic key (`security:hardcoded-crypto-key`).
 * The analysis is src/core/ast-crypto-keys.js (JS/TS) and
 * src/core/ast-crypto-keys-python.js; this walks the tree with the security
 * module's own file collection, skips test and scanner paths through the one
 * canonical helper (`mod._isTestPath`), and says what it could not parse.
 */

const { analyzeJsCryptoKeys } = require('./ast-crypto-keys');
const { analyzePythonCryptoKeys } = require('./ast-crypto-keys-python');
const { repoRelative } = require('./repo-path');
const { isOwnGateTestRepo } = require('./repo-root');
const { honoured } = require('./inline-markers');
const { isIllustrationPath } = require('./scan-scope');
const { safeReadTextFile, recordFileNotChecked } = require('./module-file-guard');

const EXTS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.py'];
// A file that is itself an example (`config.example.js`, `settings.sample.py`) carries placeholders such as `changeme` by design.
const EXAMPLE_BASENAME_RE = /(?:^|[._-])(?:example|examples|sample|samples)(?:[._-]|$)/;
const SUGGESTION = 'Load the key from an environment variable or a secrets manager (KMS, vault), generate it with crypto.randomBytes / secrets.token_bytes, and rotate the one that was committed: it is in git history.';

/** Files where the existing `security:jwt-hardcoded-secret` rule already fired, so one defect is one finding. */
function jwtAlreadyReported(result) {
  const seen = new Set();
  for (const c of (result && result.checks) || []) {
    const m = c && c.passed === false && /^security:jwt-hardcoded-secret:(.+):\d+$/.exec(String(c.name));
    if (m) seen.add(m[1]);
  }
  return seen;
}

/** `gatetest-pattern-ok` on the line or the one above, when this scan honours inline markers. */
function marked(lines, at) {
  return honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')));
}

function scanHardcodedCryptoKeys(mod, projectRoot, result) {
  const scannerPath = isOwnGateTestRepo(projectRoot) ? /(?:^|\/)(?:src\/modules|src\/core|tests)\// : /(?:^|\/)tests\//;
  const jwtSeen = jwtAlreadyReported(result);
  const unparsed = [];
  for (const file of mod._within(mod._collectFiles(projectRoot, EXTS))) {
    const rel = repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (scannerPath.test(rel) || mod._isTestPath(rel) || isIllustrationPath(rel.toLowerCase()) || EXAMPLE_BASENAME_RE.test(rel.slice(rel.lastIndexOf('/') + 1).toLowerCase())) continue;
    let text;
    if (typeof mod._readSafe === 'function') {
      text = mod._readSafe(file, rel, result);
      if (text === null) continue;
    } else {
      const read = safeReadTextFile(file);
      if (!read.ok) { recordFileNotChecked(result, 'security', rel, read); continue; }
      text = read.content;
    }
    let res;
    try {
      res = rel.endsWith('.py') ? analyzePythonCryptoKeys(text) : analyzeJsCryptoKeys(text, rel);
    } catch (err) {
      if (typeof mod._recordNotChecked === 'function') mod._recordNotChecked(result, rel, err);
      else recordFileNotChecked(result, 'security', rel, err);
      continue;
    }
    if (!res.ok) unparsed.push(rel);
    if (!res.findings || res.findings.length === 0) continue;
    const lines = text.split(/\r?\n/);
    const seen = new Set();
    for (const hit of res.findings) {
      if (hit.jwt && !rel.endsWith('.py') && jwtSeen.has(rel)) continue;
      if (seen.has(hit.line) || marked(lines, hit.line - 1)) continue;
      seen.add(hit.line);
      result.addCheck(`security:hardcoded-crypto-key:${rel}:${hit.line}`, false, {
        file: rel,
        line: hit.line,
        impact: 'high',
        severity: 'error',
        message: `${rel}:${hit.line} HIGH: a literal is used as the key in ${hit.sink}() (CWE-321) — anyone who can read the source or its git history can decrypt the data or forge the signature`,
        suggestion: SUGGESTION,
      });
    }
  }
  if (unparsed.length > 0) {
    result.addCheck('security:hardcoded-crypto-key-not-checked', true, {
      severity: 'info',
      notChecked: true,
      partial: true,
      message: `Hard-coded crypto key rule: ${unparsed.length} file(s) that call a crypto API could not be parsed and were not checked (${unparsed.slice(0, 3).join(', ')}${unparsed.length > 3 ? ', ...' : ''})`,
    });
  }
}

module.exports = { scanHardcodedCryptoKeys };
