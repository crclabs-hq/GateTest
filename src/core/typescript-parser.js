'use strict';

/**
 * Is the TypeScript parser resolvable? One definition, three readers: the AST/CFG prover (a `.ts` file
 * it cannot parse is NOT CHECKED with this reason), the tech-dd pack (carries the reason into its
 * notChecked list, so a verdict never reads PASSED while .ts went unparsed) and `gatetest doctor`.
 *
 * `typescript` is an optional peer (about 23 MB, one feature), so a missing parser is a stated gap with
 * the fix in the message, never a silent skip.
 */

const TYPESCRIPT_MISSING_REASON = 'TypeScript files not analysed: install typescript (npm i -D typescript)';

/** `resolve` is injectable for tests; the default is this package's own module resolution. */
function typescriptStatus(resolve = require.resolve) {
  try {
    return { available: true, path: resolve('typescript'), reason: null };
  } catch {
    return { available: false, path: null, reason: TYPESCRIPT_MISSING_REASON };
  }
}

const CLASS_FRAGMENT_PREFIX = 'class __GatetestClassFragment__ { ';

function isClassFragmentMember(ts, node) {
  return ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node);
}

/**
 * Parse TypeScript/TSX/JSX source cleanly. If standalone `.ts` fails top-level
 * parsing (e.g. an extracted class-method snippet), retries once inside a single
 * class shell starting on line 1 so line numbers remain exact, attaching
 * `__gtPrefixLen` so ESTree adapters keep byte/column offsets aligned. Any
 * source that still produces parse diagnostics stays a `parse_error` (NOT CHECKED).
 */
function parseTypeScriptSource(ts, filePath, code, scriptKind) {
  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, scriptKind);
  const diagnostics = sf.parseDiagnostics || [];
  if (diagnostics.length === 0) return { ok: true, ast: sf, error: null };
  if (scriptKind === ts.ScriptKind.TS && typeof code === 'string' && code.trim().length > 0) {
    const wrapped = `${CLASS_FRAGMENT_PREFIX}${code}\n}`;
    const sfWrapped = ts.createSourceFile(filePath, wrapped, ts.ScriptTarget.Latest, true, scriptKind);
    const wDiag = sfWrapped.parseDiagnostics || [];
    if (wDiag.length === 0 && sfWrapped.statements.length === 1
        && ts.isClassDeclaration(sfWrapped.statements[0])
        && sfWrapped.statements[0].members.length > 0
        && sfWrapped.statements[0].members.every((m) => isClassFragmentMember(ts, m))) {
      Object.defineProperty(sfWrapped, '__gtPrefixLen', { value: CLASS_FRAGMENT_PREFIX.length });
      return { ok: true, ast: sfWrapped, error: null };
    }
  }
  const first = diagnostics[0];
  const msg = typeof first.messageText === 'string'
    ? first.messageText
    : (first.messageText && first.messageText.messageText) || 'syntax error';
  return { ok: false, ast: null, error: msg };
}

module.exports = { TYPESCRIPT_MISSING_REASON, typescriptStatus, parseTypeScriptSource };
