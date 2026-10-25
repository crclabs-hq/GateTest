'use strict';
/**
 * Step 6 of the Django operator-run proof (src/core/operator-cli-python.js):
 * does any file of the repo start the command itself? How each kind of file
 * is read is src/core/operator-cli-shared.js's; Python is read on the masked
 * text, structurally.
 */

const path = require('path');
const { stripPythonStringsAndComments } = require('./source-strip');
const { callerSources, cached, closeOf, splitArgs, escapeRe, spawnsCommand } = require('./operator-cli-shared');

/** Raw value of a plain one-line string literal at masked/raw span, or null (prefix f/b, escapes, triple quotes). */
function pyStringValue(maskedSpan, rawSpan) {
  if (!/^[rRuU]?(["'])\s*\1$/.test(maskedSpan.trim())) return null;
  const v = /^[rRuU]?(["'])([^"'\\\n]*)\1$/.exec(rawSpan.trim());
  return v ? v[2] : null;
}

/** Step 6: does any file of the repo start this command? true = none does (proven). */
function nobodyElseStartsIt(repo, relPath) {
  const name = path.posix.basename(relPath, '.py');
  if (!/^[A-Za-z_]\w*$/.test(name)) return false;
  return cached(repo, '_operatorCliPython', `${relPath}`, () => {
    const sources = callerSources(repo);
    if (!sources) return false;
    const n = escapeRe(name);
    const program = String.raw`(?:manage\.py|django-admin(?:\.py)?|-m['"]?[\s,'"]+django)\b`;
    const word = `(?<![\\w-])${n}(?![\\w-])`;
    const stringPath = new RegExp(`commands\\.${n}\\b|import_module\\s*\\(\\s*["']\\.?${n}["']`);
    const dir = path.posix.dirname(relPath);
    for (const s of sources) {
      const python = /\.pyw?$/.test(s.rel);
      if (spawnsCommand(s.text, program, word, !python && s.kind !== 'other')) return false;
      if (s.kind === 'prose') continue;
      if (stringPath.test(s.text)) return false;
      if (!python) { if (!rawDispatchLeavesItAlone(s.text, name)) return false; continue; }
      const code = cached(repo, '_operatorCliPyMask', s.rel, () => stripPythonStringsAndComments(s.text));
      if (!dispatchLeavesItAlone(code, s.text, name)) return false;
      if (s.rel === relPath) continue;
      if (new RegExp(`\\bcommands\\s*\\.\\s*${n}\\b`).test(code)) return false;
      for (const imp of code.matchAll(/\bfrom\s+[\w.]*\bcommands\s+import\s+(\([^)]*\)|[^\n]*)/g)) {
        if (new RegExp(`\\b${n}\\b`).test(imp[1])) return false;
      }
      if (path.posix.dirname(s.rel) === dir && new RegExp(`\\bfrom\\s+\\.\\s*${n}\\b|\\bfrom\\s+\\.\\s+import\\s+(?:\\([^)]*|[^\\n]*)\\b${n}\\b`).test(code)) return false;
    }
    return true;
  });
}

const DISPATCH_RE = /(?<![\w])(call_command|load_command_class|execute_from_command_line|ManagementUtility|fetch_command)\s*\(/g;
const DISPATCHER_DEFS = [/^def\s+call_command\s*\(/m, /^def\s+load_command_class\s*\(/m, /^class\s+ManagementUtility\b/m, /^def\s+execute_from_command_line\s*\(/m];

/** Every dispatcher call in one masked Python file leaves command `name` alone. */
function dispatchLeavesItAlone(code, raw, name) {
  const entryBodies = [];
  if (DISPATCHER_DEFS.every((re) => re.test(code))) {
    for (const d of code.matchAll(/^(?:def\s+(?:call_command|load_command_class|execute_from_command_line)\s*\(|class\s+ManagementUtility\b)/gm)) {
      const next = /\n(?=\S)/g;
      next.lastIndex = d.index + 1;
      const nm = next.exec(code);
      entryBodies.push([d.index, nm ? nm.index : code.length]);
    }
  }
  const lit = (a, open) => pyStringValue(a.text, raw.slice(open + 1 + a.at, open + 1 + a.at + a.text.length));
  for (const m of code.matchAll(DISPATCH_RE)) {
    if (/\b(?:def|class)\s+$/.test(code.slice(Math.max(0, m.index - 10), m.index))) continue;
    if (entryBodies.some(([a, b]) => m.index > a && m.index < b)) continue;
    const open = m.index + m[0].length - 1;
    const close = closeOf(code, open);
    if (close < 0) return false;
    const args = splitArgs(code.slice(open + 1, close));
    const fn = m[1];
    if (fn === 'call_command' || fn === 'fetch_command') {
      const v = args[0] ? lit(args[0], open) : null;
      if (v === null || v === name) return false;
    } else if (fn === 'load_command_class') {
      const v = args[1] ? lit(args[1], open) : null;
      if (v === null || v === name) return false;
    } else if (args.length > 0) {
      if (args.length === 1 && /^sys\s*\.\s*argv$/.test(args[0].text)) continue;
      if (args.length !== 1 || !/^\[[\s\S]*\]$/.test(args[0].text)) return false;
      const listOpen = open + 1 + args[0].at;
      const items = splitArgs(args[0].text.slice(1, -1));
      for (const it of items) {
        const v = pyStringValue(it.text, raw.slice(listOpen + 1 + it.at, listOpen + 1 + it.at + it.text.length));
        if (v === null || v === name) return false;
      }
    }
  }
  return true;
}

/**
 * A file that is not Python (a notebook, a template, a workflow) read raw:
 * every dispatcher call must name another command by a plain literal, or be
 * `execute_from_command_line()` / `(sys.argv)`. Anything else is not proven.
 */
function rawDispatchLeavesItAlone(raw, name) {
  for (const m of raw.matchAll(DISPATCH_RE)) {
    const rest = raw.slice(m.index + m[0].length, m.index + m[0].length + 400);
    if (m[1] === 'execute_from_command_line' || m[1] === 'ManagementUtility') {
      if (/^\s*(?:sys\.argv\s*)?\)/.test(rest)) continue;
      return false;
    }
    const lit = (m[1] === 'load_command_class' ? /^[^,()]*,\s*(["'])([^"'\\\n]*)\1\s*[,)]/ : /^\s*(["'])([^"'\\\n]*)\1\s*[,)]/).exec(rest);
    if (!lit || lit[2] === name) return false;
  }
  return true;
}

module.exports = { pyStringValue, nobodyElseStartsIt };
