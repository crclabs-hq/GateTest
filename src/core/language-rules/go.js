'use strict';
/**
 * Go line rules. Matched on the masked line (strings and comments blanked by
 * src/core/source-strip.js); `detect` rules read SQL text from the raw line.
 * Every rule here has a planted bug and a quiet idiom beside it under
 * reliability-corpus/language-recall/go/, measured by
 * scripts/language-recall.js. gofmt indents blocks with one tab per level,
 * which is what lets the block-shape rules below (defer-in-loop, the panic
 * scope) climb to their enclosing header by indentation.
 */

const { SQL_SHAPE_RE, indentOf, codeMatches, stringLiteralAt, enclosingHeader } = require('./shared');

/** Name of the top-level function a line sits in (gofmt puts `func` at column 0). */
function enclosingGoFunc(maskedLines, index) {
  for (let k = index; k >= 0; k -= 1) {
    const m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(maskedLines[k]);
    if (m) return m[1];
  }
  return null;
}

/**
 * Is this `defer` inside a loop body of the same function? Climbs block
 * headers by indentation: a `for` header first means every iteration
 * stacks another deferred call until the function returns (staticcheck
 * SA9001); a `func` header first — the function itself, or the closure the
 * standard fix wraps the body in — means the defer runs per call.
 */
function deferInLoop(ctx) {
  if (!/^\s*defer\s/.test(ctx.masked)) return false;
  let indent = indentOf(ctx.masked);
  let k = enclosingHeader(ctx.maskedLines, ctx.index, indent);
  while (k >= 0) {
    const header = ctx.maskedLines[k];
    if (/\bfunc\b/.test(header)) return false;
    if (/^\s*for\b/.test(header)) return true;
    indent = indentOf(header);
    k = enclosingHeader(ctx.maskedLines, k, indent);
  }
  return false;
}

/** `fmt.Sprintf("SELECT … %s", x)` — SQL text built with a string verb. */
function sqlSprintf(ctx) {
  return codeMatches(ctx, /\bfmt\.Sprintf\s*\(/g).some(({ end }) => {
    const text = stringLiteralAt(ctx.raw, end);
    // %d / %f cannot carry a quote; %s %v %q can.
    return text !== null && SQL_SHAPE_RE.test(text) && /%[-+# 0-9.]*[sqv]/.test(text);
  });
}

const GO_SPEC = {
  name: 'go',
  displayName: 'Go',
  extensions: ['.go'],
  testFilePattern: /_test\.go$/,
  mask: true,
  patterns: [
    // `_` as the LAST assigned name with a CALL on the right — the canonical
    // `f, _ := os.Open(path)`. `for i, _ := range xs` discards a value, not
    // an error. A type assertion's comma-ok (`s, _ := v.(string)`) discards
    // a bool: the zero value on failure is the point of that form, and no
    // error exists to drop (2026-10-15, language-recall go/ignored-error).
    { name: 'ignored-error', pattern: /,\s*_\s*:?=\s*(?![^\n]*\brange\b)[^\n]*\(/, severity: 'warning',
      message: 'Error return discarded with `_` — the failure is invisible',
      suggestion: 'Check the error return, even if only to log it.',
      quietIf: (ctx) => (/,\s*_\s*:?=\s*[^=\n]*\.\(\s*[\w.*[\]]+\s*\)\s*(?:;.*)?$/.test(ctx.masked)
        ? 'comma-ok of a type assertion discards a bool, not an error' : null) },
    { name: 'fmt-println-lib', pattern: /^\s*fmt\.Println\s*\(/, severity: 'info',
      message: 'fmt.Println in source — consider structured logging',
      suggestion: 'Use log package or a structured logger for anything beyond main().' },
    // Masked line, so `log.Printf("recovered from panic(%v)", r)` is no
    // longer a panic. Effective Go keeps panic for initialisation failures —
    // its own example panics inside `func init()` — and the standard
    // library's `Must*` helpers (template.Must, regexp.MustCompile) panic by
    // contract; both are the documented idiom, not a library crashing its
    // caller.
    { name: 'panic-in-lib', pattern: /\bpanic\s*\(/, severity: 'warning',
      message: 'panic() call — library code should return errors, not panic',
      suggestion: 'Return an error value. Reserve panic for truly unrecoverable conditions.',
      quietIf: (ctx) => {
        const fn = enclosingGoFunc(ctx.maskedLines, ctx.index);
        if (fn === 'init') return 'panic during package initialisation (Effective Go)';
        if (fn && /^Must(?:[A-Z_]\w*)?$/.test(fn)) return 'Must* helper panics by contract';
        return null;
      } },
    { name: 'goroutine-wait-missing', pattern: /^\s*go\s+func\s*\(/, severity: 'info',
      message: 'Goroutine launched — verify its lifetime is bounded (context, WaitGroup, or channel)',
      suggestion: 'Ensure the goroutine cannot outlive its caller uncontrollably.' },
    { name: 'sql-sprintf', detect: sqlSprintf, severity: 'error',
      message: 'SQL built with fmt.Sprintf and a string verb — SQL injection risk (CWE-89)',
      suggestion: 'Pass values as query arguments: db.Query("… WHERE name = $1", name).' },
    { name: 'tls-insecure-skip-verify', pattern: /\bInsecureSkipVerify\s*(?::|=)\s*true\b/, severity: 'error',
      message: 'TLS certificate verification disabled (InsecureSkipVerify: true) — CWE-295',
      suggestion: 'Remove it, or pin the expected certificate with RootCAs / VerifyPeerCertificate.' },
    { name: 'http-no-timeout', pattern: /\bhttp\.ListenAndServe(?:TLS)?\s*\(/, severity: 'warning',
      message: 'http.ListenAndServe has no read/write timeouts — slow clients hold connections open',
      suggestion: 'Use &http.Server{ReadHeaderTimeout: …, ReadTimeout: …} and call its ListenAndServe.' },
    { name: 'defer-in-loop', detect: deferInLoop, severity: 'warning',
      message: 'defer inside a loop — every iteration holds its resource until the function returns',
      suggestion: 'Move the loop body into a function (or close the resource explicitly each iteration).' },
  ],
};

module.exports = { GO_SPEC, enclosingGoFunc, deferInLoop };
