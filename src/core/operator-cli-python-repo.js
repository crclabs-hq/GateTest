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
const { tokenVerdict, pythonView, STRING } = require('./operator-cli-tokens');

// The Django program, for operator-cli-tokens' rule 1.
const DJANGO_PROGRAM = /(?<![\w-])(?:manage\.py|django-admin(?:\.py)?)(?![\w-])|-m['"]?[\s,'"]+django(?![\w.-])/g;
// Rule 2's primitives: process spawn, Django dispatch, reflection.
const PY_PRIMITIVE = /\b(?:subprocess|os\s*\.\s*(?:system|exec\w*|spawn\w*|popen|posix_spawn\w*)|system\s*\(|exec[lv]\w*|spawn[lv]\w*|[pP]open\w*|runpy|run_path|run_module|call_command|execute_from_command_line|ManagementUtility|fetch_command|load_command_class|get_commands|management|getattr|importlib|import_module|__import__|pexpect|create_subprocess_\w+|pty|check_output|check_call)\b/;
const DISPATCH_NAME_RE = /\b(?:call_command|load_command_class|execute_from_command_line|ManagementUtility|fetch_command)\b/g;

/**
 * Rule 3 for Django: every mention of a dispatcher name, in code or in a
 * string, is a direct call (read by dispatchLeavesItAlone), a `def` /
 * `class`, or a name imported plainly (`from … import call_command`, never
 * `as cc`). And a file that binds the management MODULE itself must not
 * reach into it by reflection (`getattr(management, name)`).
 */
function djangoClosure(view) {
  // A format not read (a notebook, a template's tags) is judged on its raw
  // text: there a call is read by rawDispatchLeavesItAlone.
  const code = view.opaque ? view.live : view.code;
  for (const m of view.live.matchAll(DISPATCH_NAME_RE)) {
    if (!view.opaque && view.kinds[m.index] === STRING) return `dispatcher \`${m[0]}\` named in a string`;
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (/^\s*\(/.test(after)) continue;
    const before = code.slice(Math.max(0, m.index - 2000), m.index);
    if (CONSOLE_SCRIPT_RE.test(before.slice(before.lastIndexOf('\n') + 1) + m[0] + after.split('\n')[0])) continue;
    if (/\b(?:def|class)\s+$/.test(before)) continue;
    if (/(?:^|\n)[ \t]*from\s+[\w.]+\s+import\s+[\w\s,()\\]*$/.test(before) && !/^\s+as\b/.test(after)) continue;
    return `dispatcher \`${m[0]}\` used other than by a direct call or a plain import`;
  }
  const bindsModule = /\bfrom\s+django\.core\s+import\s+[^\n]*\bmanagement\b|\bimport\s+django\.core\.management\b(?!\.)/.test(view.code)
    || /django\.core\.management(?![\w.])/.test(view.live.replace(/\bfrom\s+django\.core\.management\s+import\b/g, ''));
  if (bindsModule && /\b(?:getattr|vars|import_module|__import__|globals|locals)\s*\(|__dict__/.test(view.code)) return 'the management module reached by reflection';
  return null;
}

// The framework's own executable: a console-script entry (pyproject.toml,
// setup.cfg) mapping the program to execute_from_command_line, which reads
// sys.argv.
const CONSOLE_SCRIPT_RE = /^\s*["']?django-admin(?:\.py)?["']?\s*=\s*["']?django\.core\.management:execute_from_command_line["']?\s*,?\s*$/;

const DJANGO = {
  name: 'django',
  isLang: (rel) => /\.pyw?$/.test(rel),
  langView: pythonView,
  program: DJANGO_PROGRAM,
  primitive: PY_PRIMITIVE,
  entryOk: (text, m) => {
    const ls = text.lastIndexOf('\n', m.index) + 1;
    let le = text.indexOf('\n', m.index); if (le === -1) le = text.length;
    return CONSOLE_SCRIPT_RE.test(text.slice(ls, le));
  },
  closure: djangoClosure,
};

/**
 * Django's own dispatcher module (django/core/management/__init__.py),
 * named per framework: it defines call_command, load_command_class,
 * ManagementUtility and execute_from_command_line, ManagementUtility takes
 * `argv or sys.argv[:]`, and execute_from_command_line(argv=None) only runs
 * ManagementUtility(argv) — so what it hands a command is exactly the
 * argv its caller passes, and its callers are each judged.
 */
function isDjangoDispatcher(text) {
  if (!DISPATCHER_DEFS.every((re) => re.test(text))) return false;
  const code = pythonView(text).code;
  return /^[ \t]+self\.argv\s*=\s*argv\s+or\s+sys\.argv\[:\]\s*$/m.test(code)
    && /^def\s+execute_from_command_line\(argv=None\):\s*utility\s*=\s*ManagementUtility\(argv\)\s*utility\.execute\(\)\s*(?:\n(?=\S)|$)/m.test(code);
}

/** Raw value of a plain one-line string literal at masked/raw span, or null (prefix f/b, escapes, triple quotes). */
function pyStringValue(maskedSpan, rawSpan) {
  if (!/^[rRuU]?(["'])\s*\1$/.test(maskedSpan.trim())) return null;
  const v = /^[rRuU]?(["'])([^"'\\\n]*)\1$/.exec(rawSpan.trim());
  return v ? v[2] : null;
}

/** Step 6: does any file of the repo start this command? true = none does (proven). */
function nobodyElseStartsIt(repo, relPath) {
  return callerVerdict(repo, relPath).ok;
}

/** Step 6 with its reason: { ok } or { ok: false, rel, reason } — the first file that fails it. */
function callerVerdict(repo, relPath) {
  const name = path.posix.basename(relPath, '.py');
  if (!/^[A-Za-z_]\w*$/.test(name)) return { ok: false, rel: relPath, reason: 'command name not read' };
  return cached(repo, '_operatorCliPython', `${relPath}`, () => {
    const sources = callerSources(repo);
    if (!sources) return { ok: false, rel: null, reason: 'repo view missing or blind' };
    const no = (rel, reason) => ({ ok: false, rel, reason });
    const n = escapeRe(name);
    const program = String.raw`(?:manage\.py|django-admin(?:\.py)?|-m['"]?[\s,'"]+django)\b`;
    const word = `(?<![\\w-])${n}(?![\\w-])`;
    const wordRe = new RegExp(word);
    const names = new Set([name.toLowerCase()]);
    const stringPath = new RegExp(`commands\\.${n}\\b|import_module\\s*\\(\\s*["']\\.?${n}["']`);
    const dir = path.posix.dirname(relPath);
    for (const s of sources) {
      const python = /\.pyw?$/.test(s.rel);
      if (spawnsCommand(s.text, program, word, !python && s.kind !== 'other')) return no(s.rel, 'a command line or spawn names it');
      if (s.kind === 'prose') continue;
      if (s.rel !== relPath && !(python && isDjangoDispatcher(s.text))) {
        const v = tokenVerdict(s, DJANGO, names, wordRe);
        if (v) return no(v.rel, v.reason);
      }
      if (stringPath.test(s.text)) return no(s.rel, 'its module named by a string path');
      if (!python) { if (!rawDispatchLeavesItAlone(s.text, name)) return no(s.rel, 'a dispatch call not read as another command'); continue; }
      const code = cached(repo, '_operatorCliPyMask', s.rel, () => stripPythonStringsAndComments(s.text));
      if (!dispatchLeavesItAlone(code, s.text, name)) return no(s.rel, 'a dispatch call not read as another command');
      if (s.rel === relPath) continue;
      if (new RegExp(`\\bcommands\\s*\\.\\s*${n}\\b`).test(code)) return no(s.rel, 'its module imported');
      for (const imp of code.matchAll(/\bfrom\s+[\w.]*\bcommands\s+import\s+(\([^)]*\)|[^\n]*)/g)) {
        if (new RegExp(`\\b${n}\\b`).test(imp[1])) return no(s.rel, 'its module imported');
      }
      if (path.posix.dirname(s.rel) === dir && new RegExp(`\\bfrom\\s+\\.\\s*${n}\\b|\\bfrom\\s+\\.\\s+import\\s+(?:\\([^)]*|[^\\n]*)\\b${n}\\b`).test(code)) return no(s.rel, 'its module imported');
    }
    return { ok: true };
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

module.exports = { pyStringValue, nobodyElseStartsIt, callerVerdict };
