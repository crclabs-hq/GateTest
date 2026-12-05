const { stripStringsAndComments, literalKindAt, splitTopLevel: splitTopLevelMasked } = require('./source-strip');
/**
 * One definition of "this `.innerHTML =` cannot inject markup".
 *
 * The engine had TWO independent innerHTML rules — `src/modules/security.js`
 * and the forbidden-pattern list in `src/core/config.js` (run by codeQuality).
 * Both were bare sink matches. Guarding only the security one on 2026-09-01
 * left codeQuality still failing the gate on this line:
 *
 *     el.innerHTML = "<div>" + escapeHtml(name) + "</div>";
 *
 * which is correctly escaped. Two rules for one concept means fixing the
 * concept once is not enough — so the predicate lives here and both import
 * it. Do not re-inline a copy.
 *
 * The contract is deliberately conservative: return true ONLY when the
 * assignment provably cannot inject. Anything unparseable returns false and
 * the finding stands, because a rule that guesses "safe" when unsure fails
 * silently, and silence is invisible.
 */

// Recognised escapers. A NAMED list, not a substring test for "escape" or
// "clean" — trusting any reassuring-sounding function name is trusting the
// author's naming rather than the code. encodeURIComponent qualifies: it
// percent-encodes `<` and `>`, so its output cannot open a tag.
// `escHtml` / `escapeHtml` / `htmlEscape` are the same function under three
// spellings; `escHtml` was added 2026-09-01 after the cross-engine diff found
// src/lib/mention-autocomplete.ts:46 on Gluecron using it correctly and being
// reported anyway.
//
// Still a NAMED list. A bare `esc(` is deliberately NOT here: it appears in
// the same repo (src/routes/demo.tsx:177) and could equally be "escape",
// "escaped", or something with no HTML semantics at all. Trusting a
// three-letter abbreviation is trusting the author's naming, which is the
// thing this list exists not to do.
// Server-side escapers (added 2026-11-13 for the reflected-XSS rule): lodash
// `_.escape`, `he.encode`/`he.escape`, `validator.escape`, the `xss` package's
// `xss()`/`filterXSS()`, and the global `escape()` (percent-encodes `<`).
// Each is a NAMED, qualified call: a bare `escape(` is accepted only as the
// global (not preceded by a dot), so `db.escape(` (SQL) is not an HTML escaper.
const ESCAPER = /\b(?:escapeHtml|escapeHTML|escHtml|escHTML|htmlEscape|escapeHtmlAttr|sanitizeHtml|sanitizeHTML|sanitize|escapeExpression|encodeURIComponent)\s*\(|\bDOMPurify\s*\.\s*sanitize\s*\(|\bpurify\s*\.\s*sanitize\s*\(|(?<![\w$.])(?:_|lodash|validator|he)\s*\.\s*(?:escape|encode)\s*\(|(?<![\w$.])(?:xss|filterXSS|escape)\s*\(/;

// One definition of a static literal (src/core/static-literal.js).
const { STATIC_LITERAL } = require('./static-literal');

/**
 * Split `expr` on a separator appearing at bracket depth 0 and outside any
 * string literal. Returns null when the expression is unbalanced or a quote
 * never closes — the caller must then decline to judge rather than work from
 * a bad parse.
 */
function splitTopLevel(expr, sep) {
  // One walk (src/core/source-strip.js): depth and separators on the masked
  // expression, pieces from the raw one. Unbalanced brackets, or a string
  // that never closes, mean the caller must decline to judge.
  const code = stripStringsAndComments(expr);
  let depth = 0;
  for (const ch of code) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
  }
  if (depth !== 0 || /['"`]\s*$/.test(code.replace(/['"`]\s*['"`]/g, '')) && (code.match(/['"`]/g) || []).length % 2 === 1) return null;
  return splitTopLevelMasked(expr, sep).map((p) => p.trim()).filter(Boolean);
}

/**
 * Take just the assignment's own expression from the text after the `=`.
 *
 * Stops at the first top-level `;` — and also at a closing bracket that has no
 * opener in this text, which is what a single-line if-block leaves behind:
 *
 *     if (!d.items.length) { el.innerHTML = '<li>none</li>'; return; }
 *                                          ^^^^^^^^^^^^^^^^ this much
 *
 * Splitting with the general splitTopLevel helper does not work here, because
 * that trailing `}` makes the fragment unbalanced and the helper correctly
 * refuses to parse it — so the caller fell back to the whole line, and a
 * provably static assignment was reported. Four findings on
 * ccantynz/Gluecron.com @e168803 were exactly this shape.
 *
 * Returns null when a string literal never closes, so the caller can decline
 * rather than judge a fragment.
 */
function takeExpression(text) {
  // Brackets and `;` are judged on the masked twin (string, template and
  // regex bodies blanked, offsets kept); the expression is sliced from the
  // raw text at the same offsets. A literal that never closes leaves its
  // last character blanked, and literalKindAt reports it as a string.
  const masked = stripStringsAndComments(text);
  let depth = 0;
  let end = text.length;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) { end = i; break; } // belongs to an enclosing block, not to us
      depth--;
      continue;
    }
    if (ch === ';' && depth === 0) { end = i; break; }
  }
  if (end > 0 && literalKindAt([text], [masked], 0, end - 1) === 'string') return null;
  return text.slice(0, end).trim();
}

/**
 * An `.innerHTML` ASSIGNMENT — the sink both innerHTML rules match (security
 * `security:innerHTML assignment`, codeQuality `quality:innerHTML …` via
 * src/core/config.js). One definition: codeQuality's copy was
 * `/\.innerHTML\s*=/`, which also matched the comparison
 * `element.innerHTML == newElement.innerHTML` (rails
 * guides/assets/javascripts/@hotwired--turbo.js:2711, verdict #40,
 * 2026-10-24) — a read, not a write — while security's already excluded it.
 * Global: callers reset `lastIndex` or copy it.
 */
const INNER_HTML_ASSIGN_RE = /\.innerHTML\s*=(?!=)/g;

/**
 * True when an `.innerHTML = …` assignment provably cannot inject markup.
 *
 * Two safe shapes, and only two:
 *   1. The right-hand side is a single static literal — `''` (clearing a
 *      node) or `"<hr>"`. No user input can reach it.
 *   2. Every DYNAMIC segment is wrapped in a recognised escaper. Segments are
 *      the `${…}` holes of a template literal, or the non-literal operands of
 *      a `+` chain. One unescaped segment and the assignment still fires —
 *      `escapeHtml(a) + b` is not safe.
 */
function innerHtmlAssignmentIsSafe(line, lines, at) {
  // EVERY `.innerHTML =` on the line is proven, not the first: a static
  // clear beside `el.innerHTML = req.query.x;` must not vouch for it
  // (review of #6803). A line with no assignment at all is "not safe" — the
  // caller only asks about lines its sink regex matched.
  const sinks = [...line.matchAll(INNER_HTML_ASSIGN_RE)];
  if (sinks.length === 0) return false;
  return sinks.every((m) => oneAssignmentIsSafe(line, lines, at, m.index));
}

function oneAssignmentIsSafe(line, lines, at, sink) {
  const eq = line.indexOf('=', sink);
  if (eq === -1) return false;

  // Take the assignment's own expression, not the rest of the line. A
  // single-line if-block puts further statements after the semicolon:
  //
  //     if (!d.items.length) { el.innerHTML = '<li>none</li>'; return; }
  //
  // Running to end-of-line captured `'<li>none</li>'; return; }`, which is not
  // a static literal, so a demonstrably safe constant assignment was reported.
  // Found 2026-09-01 auditing our own side of the cross-engine diff against
  // ccantynz/Gluecron.com @e168803 (gluecron.com) — src/routes/demo.tsx:181,
  // 182, 187, 188 are all this shape.
  //
  // Split at the first TOP-LEVEL semicolon so a `;` inside a string or a call
  // argument does not truncate the expression early.
  const afterEq = line.slice(eq + 1);
  const rhs = takeExpression(afterEq);
  if (rhs === null) return false; // unterminated string — decline to judge
  // Assignment continues on another line — we only see part of it.
  if (!rhs) return false;

  if (STATIC_LITERAL.test(rhs)) return true;

  // Balance gate. `escapeHtml(name` — truncated or continued — otherwise
  // reached the bare-expression check below, matched the escaper regex, and
  // was cleared as safe. Silencing a finding on an expression we could not
  // parse is the invisible failure this predicate must never introduce.
  if (splitTopLevel(rhs, ' ') === null) return false;

  // Template literal — inspect each ${…} hole.
  if (/^`[\s\S]*`$/.test(rhs)) {
    const holes = rhs.match(/\$\{[^{}]*\}/g);
    if (!holes) return true; // no interpolation at all
    // A nested brace defeats this extraction; don't guess.
    if (/\$\{[^{}]*\{/.test(rhs)) return false;
    return holes.every((h) => ESCAPER.test(h));
  }

  // `+` chain — every operand that is not a static literal must be escaped.
  // A plain split('+') is wrong twice over: it cuts a `+` inside a string
  // ("a + b") and one inside a call argument (escapeHtml(a + b)).
  if (rhs.includes('+')) {
    const operands = splitTopLevel(rhs, '+');
    if (!operands) return false;
    // Two or more operands means it really is a concatenation. A single
    // operand means every `+` was nested, so the bare check below judges it.
    if (operands.length >= 2) {
      return operands.every((op) => STATIC_LITERAL.test(op) || ESCAPER.test(op));
    }
  }

  // The framework's own implementation of the opt-in (hono render.ts:188).
  if (isFrameworkOptIn(rhs, lines, at)) return true;

  // A single bare expression: safe if it is itself an escaper call, or a local built only from safe parts.
  return ESCAPER.test(rhs) || localIsBuiltFromSafeParts(rhs, lines, at);
}

// A count (`rows.length - 1`, `3`): a number cannot carry markup.
const NUMERIC_OPERAND = /^\(?\s*(?:\d+(?:\.\d+)?|[A-Za-z_$][\w$.]*\.length)(?:\s*[-+*/]\s*(?:\d+|[A-Za-z_$][\w$.]*\.length))*\s*\)?$/;
const LOCAL_LOOKBACK = 40;

function everyPartIsSafe(expr) {
  const parts = splitTopLevel(expr, '+');
  return Boolean(parts) && parts.length > 0 && parts.every((p) => STATIC_LITERAL.test(p) || ESCAPER.test(p) || NUMERIC_OPERAND.test(p));
}

/**
 * `el.innerHTML = html` where `html` is a local whose EVERY assignment in the preceding lines
 * (`var html = ''`, `html = '<p>' + (rows.length - 1) + '</p>'`, `html += ...`) is a static literal,
 * an escaper call or a count. Positive and total: at least one assignment is seen, each is one
 * complete line judged by the same parts rule, and the name is not a parameter in the lookback
 * (its value would come from a caller). Anything else, including an unseen assignment, is "not safe".
 */
function localIsBuiltFromSafeParts(rhs, lines, at) {
  if (!/^[A-Za-z_$][\w$]*$/.test(rhs) || !Array.isArray(lines) || !Number.isInteger(at)) return false;
  const name = rhs.replace(/\$/g, '\\$');
  const assign = new RegExp(`(?<![\\w$.])${name}\\s*(\\+?=)(?!=)\\s*([^;]*)(;|$)`);
  const param = new RegExp(`(?:function\\b[^(]*\\(|\\()[^()]*(?<![\\w$.])${name}(?![\\w$])[^()]*\\)\\s*(?:=>|\\{)`);
  let seen = 0;
  for (let l = Math.max(0, at - LOCAL_LOOKBACK); l < at; l += 1) {
    const text = String(lines[l] || '');
    if (param.test(text)) return false;
    for (const stmt of splitStatements(text)) {
      const m = assign.exec(stmt);
      if (!m) continue;
      const value = m[2].trim();
      // A value that runs on (`'a' +` / a next line opening with an operator) is only part of the assignment.
      if (!value || /[-+*/,(?:&|]$/.test(value) || /^\s*[-+*/?:&|.]/.test(String(lines[l + 1] || ''))) return false;
      if (!everyPartIsSafe(value)) return false;
      seen += 1;
    }
  }
  return seen > 0;
}

/** The statements of one line, cut at top-level `;` (a `;` inside a string stays). */
function splitStatements(text) {
  return splitTopLevelMasked(text, ';').map((x) => `${x};`);
}

/**
 * `container.innerHTML = value.__html` written in the branch that handles the
 * `dangerouslySetInnerHTML` prop. React-shaped renderers (hono/jsx/dom, preact)
 * ARE the opt-in: a caller asks for raw markup by wrapping it in `{ __html }`,
 * and the renderer writes it where asked. The injection, if any, is at the
 * call site that builds the object from input - a different line, found by a
 * different rule - not in the code that honours the contract.
 *
 * Three halves are required (review of #6803: a comment saying
 * `// dangerouslySetInnerHTML` above `el.innerHTML = req.body.__html` cleared gluecron:allow-static-scan — doc comment describing the detector, not code
 * a request-body sink):
 *   1. the right-hand side is a bare `.__html` member read (not
 *      `value.__html + x`, not `value.html`);
 *   2. the opt-in name is REAL CODE on this line or one of the three above —
 *      an identifier, or a string literal that is exactly the name (the
 *      `key === 'dangerouslySetInnerHTML'` header). A mention in a comment or gluecron:allow-static-scan — doc comment describing the detector, not code
 *      inside a longer string is judged by the one source-strip definition
 *      and does not count;
 *   3. the right-hand side is rooted at the opt-in's value object: its root
 *      identifier appears on the opt-in line (`&& value`), or the chain itself
 *      passes through `.dangerouslySetInnerHTML`. `req.body.__html` is neither. gluecron:allow-static-scan — doc comment describing the detector, not code
 * Without the surrounding lines the answer is "not safe".
 */
const OPT_IN_NAME = /(?<![\w$])dangerouslySetInnerHTML(?![\w$])/g;
const BARE_HTML_READ = /^([A-Za-z_$][\w$]*)((?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*)\s*(?:\?\.|\.)\s*__html$/;

function optInLines(lines, at) {
  const masked = stripStringsAndComments(lines.join('\n')).split('\n');
  const hits = [];
  for (let l = Math.max(0, at - 3); l <= at; l += 1) {
    const raw = lines[l] || '';
    for (const m of raw.matchAll(OPT_IN_NAME)) {
      const kind = literalKindAt(lines, masked, l, m.index);
      const q = raw[m.index - 1];
      const wholeLiteral = kind === 'string' && (q === "'" || q === '"') && raw[m.index + m[0].length] === q;
      if (kind === 'code' || wholeLiteral) hits.push(masked[l] || '');
    }
  }
  return hits;
}

function isFrameworkOptIn(rhs, lines, at) {
  if (!Array.isArray(lines) || !Number.isInteger(at)) return false;
  const read = BARE_HTML_READ.exec(rhs);
  if (!read) return false;
  const hits = optInLines(lines, at);
  if (hits.length === 0) return false;
  if (/(?<![\w$])dangerouslySetInnerHTML(?![\w$])/.test(read[2])) return true;
  const root = new RegExp(`(?<![\\w$.])${read[1].replace(/\$/g, '\\$')}(?![\\w$])`);
  return hits.some((h) => root.test(h));
}

module.exports = { INNER_HTML_ASSIGN_RE, innerHtmlAssignmentIsSafe, splitTopLevel, ESCAPER };
