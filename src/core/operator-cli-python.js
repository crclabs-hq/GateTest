'use strict';
/**
 * python:exec / python:eval inside a Django management command, evaluating
 * the command's OWN input — its declared option or its piped stdin.
 *
 * Decision (orchestrator, 2026-10-25, under Craig's directive that rules
 * set months ago are overwritten when the engineering says so): a CLI
 * command whose job is to evaluate what its operator hands it is the
 * operator running their own code at their own terminal, not an injection.
 * django/core/management/commands/shell.py:262 `exec(options["command"], …)`
 * (`manage.py shell -c CODE`) and :272 `exec(sys.stdin.read(), …)`
 * (`echo CODE | manage.py shell`) are that command; the verdicts on main
 * a4056b18 (#70, #71) call both fp. The finding is KEPT as a warning with
 * the reason — reported, below the block threshold.
 *
 * Proven from structure, never from a file name or a command name; every
 * step that cannot be read answers "not proven" and the error stands:
 *
 *  1. The call's first argument is exactly `<kw>["<key>"]`, `<kw>.get("<key>")`
 *     or `sys.stdin.read()`. Anything else — a copy, a model field, a
 *     setting, `os.environ`, a request — is not this proof.
 *  2. It sits in `def handle(self, [*args,] **<kw>)`, undecorated, directly
 *     in the body of an undecorated class whose ONLY base is `BaseCommand`
 *     imported from django.core.management(.base) and bound once. A view, a
 *     class with another base or a mixin (which could override execute), a
 *     nested function: not proven.
 *  3. The class overrides nothing that sits between argv and handle()
 *     (execute, run_from_argv, create_parser, __init__, __call__, attribute
 *     hooks), binds `handle` once, and the file never reaches handle another
 *     way (`.handle`, a "handle" string, setattr, __dict__). A computed
 *     `getattr(self, name)(…)` is allowed only when called on the spot with
 *     no `**` — handle(**kw) can receive keywords no other way.
 *  4. `<key>` is declared once, by `parser.add_argument` in this class's
 *     add_arguments, with only help/metavar/choices/dest/required, a literal
 *     default, `type=str` and `action="store"`; the parser is handed nowhere
 *     else and set_defaults is never called. So the value is the operator's
 *     argv or a literal — never an environment variable, a setting or a
 *     `type=` function that fetches something.
 *  5. Before the call, handle only READS `<kw>` (subscript, `.get`, `**`
 *     unpacking); `<kw>` is bound once (the parameter); no loop around the
 *     call could carry a later write back to it.
 *     For stdin: `sys` is bound once, by `import sys`, and the file never
 *     rebinds sys.stdin (assignment, setattr, __dict__, sys.modules, dup2,
 *     closing fd 0).
 *  6. No non-test, non-prose file of the repo — the command's own file
 *     included — starts THIS command
 *     (its name — the module's file name, which is how Django dispatches
 *     it — is used only to look for those callers, never to clear one):
 *     `call_command` / `fetch_command` naming it or naming any command
 *     computed at run time; `load_command_class(…, it)`;
 *     `execute_from_command_line` / `ManagementUtility` with anything but
 *     nothing, `sys.argv`, or a literal list without it; an import of its
 *     module (`commands.<name>`, `from …commands import <name>`, a sibling's
 *     relative import, a string path); or a line that runs `manage.py` /
 *     `django-admin` / `python -m django` with its name (a workflow piping
 *     a webhook into `manage.py shell`, a `subprocess.run([... "shell"],
 *     input=body)`). Django's own dispatcher module — the file that defines
 *     call_command, load_command_class, ManagementUtility and
 *     execute_from_command_line together — forwards its callers' inputs
 *     inside those four bodies; it is the dispatcher, and its callers are
 *     what is judged. A blind repo view is not proven.
 *
 * Out of reach, stated: a project OUTSIDE the repo calling
 * `call_command("shell", command=…)` with request data. That caller is the
 * injection — into an API whose contract is to run code, like exec itself —
 * and lives in that project's scan. Generic argparse/click/optparse scripts
 * are not covered: their eval still blocks.
 */

const path = require('path');
const { stripPythonStringsAndComments } = require('./source-strip');
const { pythonScope } = require('./language-idioms');
const { callerSources, cached, closeOf, splitArgs, escapeRe, spawnsCommand } = require('./operator-cli-shared');

const { pyMaskedLines, pyBindingSites } = pythonScope;
const indentOf = (text) => /^\s*/.exec(text)[0].length;

// Members of BaseCommand that run between argv and handle() — or that can
// replace an attribute lookup — overriding any of them could rewrite options.
const BETWEEN_ARGV_AND_HANDLE = new Set(['execute', 'run_from_argv', 'create_parser', '__init__', '__new__', '__call__', '__getattr__', '__getattribute__', '__setattr__', '__init_subclass__']);
const OPTION_KWARGS = new Set(['help', 'metavar', 'choices', 'dest', 'required', 'default', 'type', 'action']);

/** Raw value of a plain one-line string literal at masked/raw span, or null (prefix f/b, escapes, triple quotes). */
function pyStringValue(maskedSpan, rawSpan) {
  if (!/^[rRuU]?(["'])\s*\1$/.test(maskedSpan.trim())) return null;
  const v = /^[rRuU]?(["'])([^"'\\\n]*)\1$/.exec(rawSpan.trim());
  return v ? v[2] : null;
}

let stateCache = { content: null, state: null };
/** File state: masked lines, joined masked and raw text, line starts — built once per file. */
function fileState(content) {
  if (stateCache.content === content) return stateCache.state;
  const masked = pyMaskedLines(content);
  const code = masked.join('\n');
  const starts = [];
  let at = 0;
  for (const l of masked) { starts.push(at); at += l.length + 1; }
  stateCache = { content, state: { masked, code, raw: content, starts, memo: new Map() } };
  return stateCache.state;
}

/** Last line of the block opened on `line` (indent-based; blank lines do not close it). */
function blockEnd(masked, line) {
  const ind = indentOf(masked[line]);
  let end = line;
  for (let j = line + 1; j < masked.length; j += 1) {
    if (!masked[j].trim()) continue;
    if (indentOf(masked[j]) <= ind) break;
    end = j;
  }
  return end;
}

/** The nearest non-blank line above `line`, or -1. */
function prevCode(masked, line) {
  for (let j = line - 1; j >= 0; j -= 1) if (masked[j].trim()) return j;
  return -1;
}

/** Step 1: the evaluated argument — { form: 'option', kw, key } | { form: 'stdin' } | null. */
function evaluatedInput(st, index, col) {
  const lineAt = st.starts[index];
  const call = /^(?:eval|exec)\s*\(/.exec(st.masked[index].slice(col));
  if (!call) return null;
  const open = lineAt + col + call[0].length - 1;
  const close = closeOf(st.code, open);
  if (close < 0) return null;
  const args = splitArgs(st.code.slice(open + 1, close));
  if (!args.length) return null;
  const a = args[0];
  const argAt = open + 1 + a.at;
  if (/^sys\s*\.\s*stdin\s*\.\s*read\s*\(\s*\)$/.test(a.text)) return { form: 'stdin' };
  const sub = /^([A-Za-z_]\w*)\s*(?:\[\s*([^\]]*?)\s*\]|\.\s*get\s*\(\s*([^()]*?)\s*\))$/.exec(a.text);
  if (!sub) return null;
  const inner = sub[2] !== undefined ? sub[2] : sub[3];
  const innerAt = argAt + a.text.indexOf(inner, sub[1].length);
  const key = pyStringValue(inner, st.raw.slice(innerAt, innerAt + inner.length));
  return key && /^[A-Za-z_]\w*$/.test(key) ? { form: 'option', kw: sub[1], key } : null;
}

/**
 * The innermost OPEN `def` around every line, in one pass: a def's block is
 * closed by the next code line at or above its indent. (-1: module level.)
 */
function enclosingDefs(st) {
  if (st.defs) return st.defs;
  const out = new Array(st.masked.length).fill(-1);
  const stack = [];
  for (let i = 0; i < st.masked.length; i += 1) {
    const text = st.masked[i];
    if (!text.trim()) { out[i] = stack.length ? stack[stack.length - 1].line : -1; continue; }
    const ind = indentOf(text);
    while (stack.length && stack[stack.length - 1].indent >= ind) stack.pop();
    out[i] = stack.length ? stack[stack.length - 1].line : -1;
    if (/^\s*(?:async\s+)?def\s+\w+/.test(text)) stack.push({ indent: ind, line: i });
  }
  st.defs = out;
  return out;
}

/** Step 2: `def handle(self, [*args,] **kw)` and its class — read once per def. */
function handleAndClass(st, index) {
  const defLine = enclosingDefs(st)[index];
  if (defLine < 0) return null;
  const key = `handle:${defLine}`;
  if (!st.memo.has(key)) st.memo.set(key, readHandle(st, defLine));
  return st.memo.get(key);
}

function readHandle(st, defLine) {
  const scope = { start: defLine, end: blockEnd(st.masked, defLine), defLine };
  let headerEnd = scope.defLine;
  while (headerEnd < scope.end && !/:\s*$/.test(st.masked[headerEnd])) headerEnd += 1;
  const header = st.masked.slice(scope.defLine, headerEnd + 1).join(' ');
  const h = /^\s*def\s+handle\s*\(([^()]*)\)\s*(?:->[^:]*)?:\s*$/.exec(header);
  if (!h) return null;
  const params = h[1].split(',').map((p) => p.split(':')[0].trim()).filter(Boolean);
  if (params[0] !== 'self' || params.length < 2 || params.length > 3) return null;
  const kw = /^\*\*([A-Za-z_]\w*)$/.exec(params[params.length - 1]);
  if (!kw || (params.length === 3 && !/^\*[A-Za-z_]\w*$|^\*$/.test(params[1]))) return null;
  const defIndent = indentOf(st.masked[scope.defLine]);
  const before = prevCode(st.masked, scope.defLine);
  if (before >= 0 && /^\s*@/.test(st.masked[before])) return null;
  let classLine = -1;
  for (let j = scope.defLine - 1; j >= 0; j -= 1) {
    if (!st.masked[j].trim() || indentOf(st.masked[j]) >= defIndent) continue;
    classLine = j;
    break;
  }
  if (classLine < 0) return null;
  const c = /^(\s*)class\s+[A-Za-z_]\w*\s*\(\s*([^()]*?)\s*\)\s*:\s*$/.exec(st.masked[classLine]);
  if (!c || c[2] !== 'BaseCommand') return null;
  const beforeClass = prevCode(st.masked, classLine);
  if (beforeClass >= 0 && /^\s*@/.test(st.masked[beforeClass])) return null;
  return { scope, headerEnd, kw: kw[1], defIndent, classLine, classEnd: blockEnd(st.masked, classLine) };
}

/** `BaseCommand` is bound exactly once, by an import from django.core.management(.base). */
function importsDjangoBaseCommand(st) {
  const sites = pyBindingSites(st.masked, { start: 0, end: st.masked.length - 1, defLine: -1 }, 'BaseCommand');
  if (sites.length !== 1) return false;
  const from = /^from\s+django\.core\.management(?:\.base)?\s+import\s+([\s\S]*)$/.exec(st.masked[sites[0]]);
  if (!from) return false;
  let list = from[1];
  if (/^\s*\(/.test(list)) {
    const at = st.starts[sites[0]] + st.masked[sites[0]].indexOf('(');
    const close = closeOf(st.code, at);
    if (close < 0) return false;
    list = st.code.slice(at + 1, close);
  }
  return list.split(',').some((n) => n.trim() === 'BaseCommand');
}

/** Step 3: nothing in the class or file reaches handle() but BaseCommand.execute. */
function handleReachedOnlyByExecute(st, cls) {
  let handles = 0;
  for (let j = cls.classLine + 1; j <= cls.classEnd; j += 1) {
    const text = st.masked[j];
    if (!text.trim() || indentOf(text) !== cls.defIndent) continue;
    const d = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(text);
    if (d && BETWEEN_ARGV_AND_HANDLE.has(d[1])) return false;
    if (d && d[1] === 'handle') handles += 1;
    const a = /^\s*([A-Za-z_]\w*)\s*(?::[^=]*)?=(?!=)/.exec(text);
    if (a && (a[1] === 'handle' || BETWEEN_ARGV_AND_HANDLE.has(a[1]))) return false;
  }
  if (handles !== 1) return false;
  if (/\.\s*handle\b/.test(st.code) || /["']handle["']/.test(st.raw)) return false;
  const body = st.code.slice(st.starts[cls.classLine], st.starts[cls.classEnd] + st.masked[cls.classEnd].length);
  if (/\bsetattr\s*\(|__dict__|__setattr__|\bvars\s*\(/.test(body)) return false;
  const bodyAt = st.starts[cls.classLine];
  const re = /(?<![\w.])getattr\s*\(/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const open = bodyAt + m.index + m[0].length - 1;
    const close = closeOf(st.code, open);
    if (close < 0) return false;
    const args = splitArgs(st.code.slice(open + 1, close));
    if (args.length < 2) return false;
    const nameAt = open + 1 + args[1].at;
    const literal = pyStringValue(args[1].text, st.raw.slice(nameAt, nameAt + args[1].text.length));
    if (literal !== null) { if (literal === 'handle') return false; continue; }
    const call = /^\s*\(/.exec(st.code.slice(close + 1));
    if (!call) return false;
    const callOpen = close + call[0].length;
    const callClose = closeOf(st.code, callOpen);
    if (callClose < 0 || st.code.slice(callOpen, callClose).includes('**')) return false;
  }
  return true;
}

/** Step 4: the option is declared once, plainly, by this class's add_arguments. */
function optionIsPlainArgv(st, cls, key) {
  let defLine = -1;
  let parser = null;
  for (let j = cls.classLine + 1; j <= cls.classEnd; j += 1) {
    const d = /^(\s*)def\s+add_arguments\s*\(\s*self\s*,\s*([A-Za-z_]\w*)\s*\)\s*:\s*$/.exec(st.masked[j]);
    if (d && d[1].length === cls.defIndent) { if (defLine >= 0) return false; defLine = j; parser = d[2]; }
  }
  if (defLine < 0) return false;
  const end = blockEnd(st.masked, defLine);
  const from = st.starts[defLine + 1] === undefined ? st.code.length : st.starts[defLine + 1];
  const to = st.starts[end] + st.masked[end].length;
  const body = st.code.slice(from, to);
  if (/\bset_defaults\b/.test(st.code.slice(st.starts[cls.classLine], st.starts[cls.classEnd] + st.masked[cls.classEnd].length))) return false;
  const mention = new RegExp(`(?<![\\w.])${escapeRe(parser)}(?!\\w)`, 'g');
  let declared = 0;
  let m;
  while ((m = mention.exec(body)) !== null) {
    const after = body.slice(m.index + parser.length, m.index + parser.length + 400);
    if (/^\s*\)/.test(after) && /\bsuper\s*\(\s*\)\s*\.\s*add_arguments\s*\(\s*$/.test(body.slice(Math.max(0, m.index - 200), m.index))) continue;
    const add = /^\s*\.\s*add_argument\s*\(/.exec(after);
    if (!add) return false;
    const open = from + m.index + parser.length + add[0].length - 1;
    const close = closeOf(st.code, open);
    if (close < 0) return false;
    const decl = declaredDest(st, open, close);
    if (!decl) return false;
    if (decl.dest === key) { if (!decl.plain) return false; declared += 1; }
  }
  return declared === 1;
}

/**
 * What one `add_argument(…)` declares: `{ dest, plain }`, where `plain` says
 * every argument is inside the allowlist (step 4). null when the dest itself
 * cannot be read — a computed option string or dest could be any key.
 */
function declaredDest(st, open, close) {
  const flags = [];
  let dest = null;
  let plain = true;
  for (const a of splitArgs(st.code.slice(open + 1, close))) {
    const at = open + 1 + a.at;
    const raw = st.raw.slice(at, at + a.text.length);
    const kw = /^([A-Za-z_]\w*)\s*=(?!=)\s*/.exec(a.text);
    if (!kw) {
      const flag = pyStringValue(a.text, raw);
      if (flag === null) return null;
      flags.push(flag);
      continue;
    }
    const vRaw = raw.slice(kw[0].length).trim();
    const str = pyStringValue(a.text.slice(kw[0].length), raw.slice(kw[0].length));
    if (kw[1] === 'dest') { if (str === null) return null; dest = str; }
    if (!OPTION_KWARGS.has(kw[1])
      || (kw[1] === 'required' && !/^(?:True|False)$/.test(vRaw))
      || (kw[1] === 'default' && str === null && !/^(?:None|True|False|-?\d+(?:\.\d+)?)$/.test(vRaw))
      || (kw[1] === 'type' && vRaw !== 'str')
      || (kw[1] === 'action' && str !== 'store')) plain = false;
  }
  if (!dest) {
    const long = flags.find((f) => /^--[A-Za-z]/.test(f));
    const bare = flags.find((f) => !f.startsWith('-'));
    const chosen = long ? long.slice(2) : bare || (flags[0] ? flags[0].replace(/^-+/, '') : '');
    if (!chosen) return null;
    dest = chosen.replace(/-/g, '_');
  }
  return { dest, plain };
}

/** Step 5 (option): before the call, handle only reads `kw`, never rebinds it, and no loop encloses the call. */
function optionsOnlyRead(st, cls, index, col) {
  const key = `reads:${cls.scope.defLine}`;
  if (!st.memo.has(key)) st.memo.set(key, firstUnsafeMention(st, cls));
  const firstUnsafe = st.memo.get(key);
  return firstUnsafe >= st.starts[index] + col && !insideLoop(st, cls, index);
}

/**
 * Offset of the first mention of `kw` in handle's body that is not a plain
 * read (subscript with a literal key and no assignment, `.get(`, `**`
 * unpacking) — Infinity when there is none; -1 when `kw` is bound anywhere
 * but the parameter. One pass per handle.
 */
function firstUnsafeMention(st, cls) {
  const { scope, kw } = cls;
  const sites = pyBindingSites(st.masked, scope, kw);
  if (sites.length !== 1 || sites[0] !== scope.defLine) return -1;
  const from = st.starts[cls.headerEnd + 1];
  if (from === undefined) return -1;
  const to = st.starts[scope.end] + st.masked[scope.end].length;
  const region = st.code.slice(from, to);
  const re = new RegExp(`(?<![\\w.])${escapeRe(kw)}(?!\\w)`, 'g');
  let m;
  while ((m = re.exec(region)) !== null) {
    const before = region.slice(region.lastIndexOf('\n', m.index) + 1, m.index);
    const after = region.slice(m.index + kw.length, m.index + kw.length + 400);
    if (/\bdel\b/.test(before)) return from + m.index;
    if (/\*\*\s*$/.test(before)) continue;
    if (/^\s*\.\s*get\s*\(/.test(after)) continue;
    const sub = /^\s*\[\s*[rRuU]?(["'])\s*\1\s*\]/.exec(after);
    if (sub && !/^\s*(?:\/\/|\*\*|>>|<<|[-+*/%&|^@])?=(?!=)/.test(after.slice(sub[0].length))) continue;
    return from + m.index;
  }
  return Infinity;
}

/** Is line `index` inside a for/while block that sits inside handle? */
function insideLoop(st, cls, index) {
  return enclosingLoops(st)[index] > cls.headerEnd || /^\s*(?:async\s+)?(?:for|while)\b/.test(st.masked[index]);
}

/** The nearest enclosing for/while header of every line (-1: none), in one pass, like enclosingDefs. */
function enclosingLoops(st) {
  if (st.loops) return st.loops;
  const out = new Array(st.masked.length).fill(-1);
  const stack = [];
  for (let i = 0; i < st.masked.length; i += 1) {
    const text = st.masked[i];
    if (!text.trim()) { out[i] = stack.length ? stack[stack.length - 1].loop : -1; continue; }
    const ind = indentOf(text);
    while (stack.length && stack[stack.length - 1].indent >= ind) stack.pop();
    const outer = stack.length ? stack[stack.length - 1].loop : -1;
    out[i] = outer;
    stack.push({ indent: ind, loop: /^\s*(?:async\s+)?(?:for|while)\b/.test(text) ? i : outer });
  }
  st.loops = out;
  return out;
}

/** Step 5 (stdin): `sys` is `import sys`, once, and sys.stdin is never replaced in this file. */
function stdinIsTheProcesses(st) {
  const sites = pyBindingSites(st.masked, { start: 0, end: st.masked.length - 1, defLine: -1 }, 'sys');
  if (sites.length !== 1 || !/^import\s+(?:[\w.]+\s*,\s*)*sys\s*(?:,\s*[\w.]+\s*)*$/.test(st.masked[sites[0]])) return false;
  return !/(?<![\w.])sys\s*\.\s*(?:stdin\s*(?:\/\/|[-+*/%&|^@])?=(?!=)|__dict__|modules\b)|\bsetattr\s*\(\s*sys\b|\bdup2\s*\(|\bclose\s*\(\s*0\s*\)/.test(st.code);
}

/** Step 6: does any other file of the repo start this command? true = none does (proven). */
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
      if (spawnsCommand(s.text, program, word) || stringPath.test(s.text)) return false;
      if (!s.rel.endsWith('.py')) continue;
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
 * The downgrade proof: a reason string when the eval/exec at the matched
 * column is a Django management command evaluating its own operator input
 * (steps 1–6 above), else null.
 */
function djangoCommandOwnInput(line, lines, index, m, content, relPath, repo) {
  if (!m || !content || !relPath) return null;
  const st = fileState(content);
  const input = evaluatedInput(st, index, m.index);
  if (!input) return null;
  const cls = handleAndClass(st, index);
  // File- and class-level answers are read once per file, whatever the number of calls.
  const once = (key, fn) => { if (!st.memo.has(key)) st.memo.set(key, fn()); return st.memo.get(key); };
  if (!cls || !once('base', () => importsDjangoBaseCommand(st)) || !once(`reach:${cls.classLine}`, () => handleReachedOnlyByExecute(st, cls))) return null;
  if (input.form === 'option') {
    if (input.kw !== cls.kw || !once(`opt:${cls.classLine}:${input.key}`, () => optionIsPlainArgv(st, cls, input.key)) || !optionsOnlyRead(st, cls, index, m.index)) return null;
  } else if (!once('stdin', () => stdinIsTheProcesses(st)) || once(`sys:${cls.scope.defLine}`, () => pyBindingSites(st.masked, cls.scope, 'sys').length) !== 0 || insideLoop(st, cls, index)) {
    return null;
  }
  if (!nobodyElseStartsIt(repo, relPath)) return null;
  const what = input.form === 'option' ? `its own \`${input.key}\` option` : 'the stdin piped to it';
  return `the operator's own code: a Django management command evaluating ${what}, and nothing in the repo starts it with anything else`;
}

module.exports = { djangoCommandOwnInput };
