'use strict';
/**
 * The markdown renderer's own `sanitize` option (GT-F.17, 2026-10-27).
 *
 * `marked` documents `sanitize` (and `sanitizer`) as deprecated since 0.7.0 —
 * "it cannot be considered secure" — and removed both in 8.0.0, where the
 * option is silently ignored and raw HTML passes through untouched. Either way
 * the page that sets it believes it sanitises user markdown and does not:
 * `marked.setOptions({ sanitize: true })` is how OWASP NodeGoat renders memos
 * with marked 0.3.5 (server.js:127), whose sanitiser has known bypasses
 * (A9 / A3 stored XSS).
 *
 * This is a statement about the OPTION, not about a version table: no
 * advisory database is read and no version is compared. The proof is two
 * facts in one file, both read as code:
 *
 *   - the file imports marked (`require("marked")`, `import … from "marked"`,
 *     `import("marked")`), which names the local binding(s);
 *   - `sanitize: true` (or a `sanitizer:` function) sits inside a call that
 *     configures or runs that binding — `marked.setOptions({ … })`,
 *     `marked(src, { … })`, `marked.parse(src, { … })`, `marked.use({ … })`,
 *     `new Marked({ … })` — or is assigned (`marked.defaults.sanitize = true`).
 *
 * Quiet: `sanitize: false` or no `sanitize` at all (a separate question —
 * unsanitised output reaching a page — that needs taint, not an option), a
 * real sanitiser run on the output (`DOMPurify.sanitize(marked(src))`), a
 * `sanitize: true` handed to anything but marked (`sanitizeHtml`, a form
 * library), and a file that does not import marked. Not read, listed so
 * nothing is silently dropped: options built in one place and passed by
 * variable (`const opts = { sanitize: true }; marked(src, opts)`), and a
 * wrapper that forwards its own `options` argument.
 *
 * Pure: text in, findings out. The caller decides scope.
 */

const { maskSource } = require('./source-strip');
const { matchForward } = require('./js-functions');

const IMPORT_RES = [
  // const marked = require("marked") / const { marked, Marked: M } = require("marked")
  /(?:const|let|var)\s+(\{[^{}]*\}|[A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*(['"])marked\2\s*\)/g,
  // import marked from "marked" / import { marked, Marked as M } from "marked" / import * as md from "marked"
  /import\s+(?:type\s+)?([\w$]+\s*,\s*)?(\{[^{}]*\}|\*\s*as\s+[\w$]+|[\w$]+)\s*from\s*(['"])marked\3/g,
];

/** Local names `marked` (the function) and `Marked` (the class) are bound to by one import clause. */
function boundNames(clause) {
  const names = new Set();
  const c = clause.trim();
  if (c.startsWith('{')) {
    for (const part of c.slice(1, -1).split(',')) {
      const m = /^\s*([\w$]+)(?:\s*(?::|as)\s*([\w$]+))?\s*$/.exec(part);
      if (m && (m[1] === 'marked' || m[1] === 'Marked')) names.add(m[2] || m[1]);
    }
  } else names.add(c.replace(/^\*\s*as\s+/, ''));
  return names;
}

const lineOf = (text, at) => text.slice(0, at).split('\n').length;

/**
 * Every place the file turns on marked's own sanitiser.
 * @param {string} raw
 * @returns {Array<{line: number, message: string, fix: string}>}
 */
function findMarkedSanitize(raw) {
  const text = String(raw);
  if (!/marked/.test(text) || !/sanitize/.test(text)) return [];
  const masked = maskSource(text);
  const names = new Set();
  for (const re of IMPORT_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (masked[m.index] !== text[m.index]) continue; // inside a comment or string
      // `import def, { marked } from "marked"` binds two clauses; the `require` form one.
      const clauses = re === IMPORT_RES[0] ? [m[1]] : [m[1] ? m[1].replace(/,\s*$/, '') : '', m[2]].filter(Boolean);
      for (const clause of clauses) boundNames(clause).forEach((n) => names.add(n));
    }
  }
  if (names.size === 0) return [];
  const out = [];
  const seen = new Set();
  const hit = (at) => {
    const line = lineOf(text, at);
    if (seen.has(line)) return;
    seen.add(line);
    out.push({
      line,
      message: 'marked\'s `sanitize` option is switched on — marked documents it as deprecated and not secure (removed in 8.0.0, where it is ignored and raw HTML passes through); user markdown rendered with it can still carry script (CWE-79)',
      fix: 'Render with marked, then sanitise the HTML with a maintained sanitiser (`DOMPurify.sanitize(marked.parse(src))`, or sanitize-html), and upgrade marked.',
    });
  };
  for (const name of names) {
    const n = name.replace(/\$/g, '\\$');
    const call = new RegExp(`(?:new\\s+)?(?<![\\w$.])${n}(?:\\s*\\.\\s*(?:setOptions|parse|parseInline|use|marked|Marked|defaults))*\\s*\\(`, 'g');
    let c;
    while ((c = call.exec(masked)) !== null) {
      const open = c.index + c[0].length - 1;
      const close = matchForward(masked, open);
      if (close < 0) continue;
      const args = masked.slice(open + 1, close);
      const opt = /(?<![\w$.])(?:sanitize\s*:\s*true\b|sanitizer\s*:)/.exec(args);
      if (opt) hit(open + 1 + opt.index);
    }
    const assign = new RegExp(`(?<![\\w$.])${n}\\s*\\.\\s*defaults\\s*\\.\\s*sanitize\\s*=\\s*true\\b`, 'g');
    let a;
    while ((a = assign.exec(masked)) !== null) hit(a.index);
  }
  return out;
}

module.exports = { findMarkedSanitize };
