'use strict';
/**
 * Python line rules. Matched on the masked line (strings, f-strings,
 * docstrings and `#` comments blanked by stripPythonStringsAndComments, which
 * keeps the quote delimiters), so a rule sees the CALL SHAPE around a string
 * and never the words inside it. Planted bugs and quiet idioms:
 * reliability-corpus/language-recall/python/, measured by
 * scripts/language-recall.js.
 */

const { indentOf, isCodeAt } = require('./shared');
const { isPythonStartupFileExec, isInteractivePromptEval } = require('../language-idioms');
const { pythonSqlIsBoundOrQuoted } = require('../python-sql-safety');
const { pythonMultilineSqlFlow } = require('../multiline-sql-flow');
const { constantSinkProof } = require('../python-const-sink');
const { isConfigFileExec } = require('../python-config-file-exec');

// The sink's first argument is a constant at that line (constant flow, src/core/const-flow-python.js).
const constantArg = constantSinkProof({ allowGuard: false });
const constantOrQuotedLiteralArg = constantSinkProof({ allowGuard: true });

/**
 * A string literal argument that is FORMATTED: a literal followed by `%`,
 * `+` or `.format(`, or an f-string. On the masked line the literal's
 * content is spaces, so `"…" % x` (interpolation) and `"… %s", (x,)` (a
 * driver placeholder plus a parameter tuple) finally look different — the
 * old raw-line rule saw a `%` in both and called psycopg's documented safe
 * form SQL injection (language-recall python/sql-percent-format).
 */
const FORMATTED_ARG_SRC = String.raw`(?:[rRbBuU]{0,2}(?:"""[^\n]*?"""|'''[^\n]*?'''|"[^"\n]*"|'[^'\n]*')\s*(?:%(?!=)|\+|\.format\s*\()|[fF][rR]?(?:"""|'''|["']))`;

/**
 * The argument text of the call that opens on line `index` at `from`,
 * across continuation lines until its parenthesis closes (masked text, so
 * brackets inside strings do not count). Bounded to 20 lines.
 */
function callArguments(ctx, from) {
  let depth = 0;
  let out = '';
  for (let k = ctx.index; k < ctx.maskedLines.length && k < ctx.index + 20; k += 1) {
    const line = k === ctx.index ? ctx.maskedLines[k].slice(from) : ctx.maskedLines[k];
    for (const ch of line) {
      if (ch === '(') depth += 1;
      else if (ch === ')') { depth -= 1; if (depth === 0) return out; }
      out += ch;
    }
    out += '\n';
  }
  return out;
}

/**
 * The match ended on an f-string's opening quote: read its content from the
 * raw line and require a real `{…}` hole (`{{` is an escaped brace). Any
 * other ending is the `%` / `+` / `.format(` branch, already decided.
 */
function fStringInterpolates(ctx, matchEnd) {
  const quote = ctx.raw[matchEnd - 1];
  if (quote !== '"' && quote !== "'") return true;
  let content = '';
  for (let j = matchEnd; j < ctx.raw.length && ctx.raw[j] !== quote; j += 1) {
    if (ctx.raw[j] === '\\') { j += 1; continue; }
    content += ctx.raw[j];
  }
  return /\{[^{}]+\}/.test(content.replace(/\{\{|\}\}/g, ''));
}

const SQL_VERB_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|WITH|PRAGMA|SHOW|REPLACE|TRUNCATE|MERGE|CALL|EXEC|EXPLAIN|SET)\b/i;

function formattedCall(ctx, callRe, { requireSqlKeyword = false } = {}) {
  const re = new RegExp(callRe.source + String.raw`\s*\(\s*` + FORMATTED_ARG_SRC, 'g');
  let m;
  while ((m = re.exec(ctx.masked)) !== null) {
    if (!isCodeAt(ctx, m.index) || !fStringInterpolates(ctx, m.index + m[0].length)) continue;
    if (requireSqlKeyword && !SQL_VERB_RE.test(ctx.raw.slice(m.index))) continue;
    return true;
  }
  return false;
}

const SQL_EXEC_RE = /(?<![\w])(?:execute|executemany)/;
const SQL_QUERY_RE = /(?<![\w])query/;
const SHELL_CALL_RE = /\b(?:subprocess\.)?(?:call|run|Popen|check_call|check_output)/;
const OS_SHELL_RE = /\bos\.(?:system|popen)/;

/**
 * A bare `except:` whose body re-raises is the one form PEP 8 allows ("if
 * the exception handler will be printing out or logging the traceback …
 * or re-raising") — cleanup, then `raise`.
 */
function bareExceptReraises(ctx) {
  const indent = indentOf(ctx.masked);
  for (let k = ctx.index + 1; k < ctx.maskedLines.length; k += 1) {
    const m = ctx.maskedLines[k];
    if (!m.trim()) continue;
    if (indentOf(m) <= indent) break;
    if (/^\s*raise\s*$/.test(m)) return 'the handler re-raises (PEP 8)';
  }
  return null;
}

const PYTHON_SPEC = {
  name: 'python',
  displayName: 'Python',
  extensions: ['.py'],
  mask: true,
  patterns: [
    // `(?<!def\s)` — django/template/smartif.py defines `def eval(self,
    // context)`; a method DEFINITION named eval is not a call. Masked line:
    // `raise ValueError("never eval() input")` is a message, not a call.
    //
    // `exempt` — two idioms where the code is the OPERATOR's own, at their
    // own terminal (src/core/language-idioms.js): running the PYTHONSTARTUP
    // file a shell was started with (flask/cli.py:1023), and evaluating the
    // line they typed at an `input()` prompt (django questioner.py:168).
    // Each is a per-variable proof; eval of anything else still fires.
    { name: 'eval', pattern: /(?<![.\w])(?<!def\s)eval\s*\(/, severity: 'error',
      exempt: (...args) => isPythonStartupFileExec(...args) || isInteractivePromptEval(...args) || constantOrQuotedLiteralArg(...args) || isConfigFileExec(...args),
      message: 'eval() — arbitrary code execution risk',
      suggestion: 'Use ast.literal_eval for literals, or refactor to avoid eval entirely.' },
    // `(?<![.\w])` — `session.exec(select(...))` (SQLModel) is a method.
    // `exempt` — running the PYTHONSTARTUP file (django shell.py:89); see eval.
    { name: 'exec', pattern: /(?<![.\w])(?<!def\s)exec\s*\(/, severity: 'error',
      exempt: (...args) => isPythonStartupFileExec(...args) || constantOrQuotedLiteralArg(...args) || isConfigFileExec(...args),
      message: 'exec() — arbitrary code execution risk',
      suggestion: 'Refactor to call the target function directly. Exec is rarely needed.' },
    { name: 'bare-except', pattern: /^\s*except\s*:/, severity: 'warning',
      message: 'bare except swallows all exceptions including SystemExit and KeyboardInterrupt',
      suggestion: 'Catch a specific exception class, e.g. `except ValueError:`',
      quietIf: bareExceptReraises },
    // `set()` / `list()` / `dict()` are the same shared-default bug as `[]`
    // and `{}` (the Hitchhiker's Guide "Mutable Default Arguments" gotcha);
    // the old rule saw only the bracket forms.
    { name: 'mutable-default',
      pattern: /\bdef\s+\w+\s*\([^)]*=\s*(?:\[\]|\{\}|(?:list|dict|set|bytearray|(?:collections\.)?(?:defaultdict|OrderedDict|deque))\(\s*\))/,
      severity: 'warning',
      message: 'Mutable default argument — shared across calls, common bug source',
      suggestion: 'Use `None` as the default and construct the mutable inside the function.' },
    // A formatted literal passed to execute()/query(). The f-string form
    // (`execute(f"… {name}")`) was MISSED by the old rule, which required a
    // quote straight after the paren; psycopg's `execute("… %s", (x,))` was
    // FLAGGED as injection. Both measured in language-recall python/.
    //
    // `exempt(line, lines, i)` is a PROOF the matched line builds no SQL from
    // input — a `%s` placeholder with a bound parameter list, or `%`
    // operands that all went through `quote_name()` (django, 2026-10-21;
    // src/core/python-sql-safety.js). The bound-placeholder shape no longer
    // matches at all on the masked line; the quoted-identifier operand
    // (`execute("DELETE FROM %s" % table)` after `table = quote_name(…)`)
    // still does and is what the proof clears. Not a severity change: the
    // line is not reported at all, and everything it cannot prove still
    // fires.
    { name: 'sql-concat', detect: (ctx) => formattedCall(ctx, SQL_EXEC_RE) || formattedCall(ctx, SQL_QUERY_RE, { requireSqlKeyword: true }) || pythonMultilineSqlFlow(ctx), severity: 'error',
      exempt: (line, lines, i, m, content, relPath, repo) => pythonSqlIsBoundOrQuoted(lines, i, repo),
      message: 'Likely SQL string concatenation — SQL injection risk',
      suggestion: 'Use parameterised queries: cursor.execute(sql, params).' },
    { name: 'pickle-load', pattern: /\bpickle\.loads?\s*\(/, severity: 'warning', exempt: constantArg,
      message: 'pickle.load on untrusted input = RCE',
      suggestion: 'Use json, or validate the pickle source cryptographically.' },
    // PyYAML's full loader constructs arbitrary Python objects
    // (CVE-2017-18342); safe_load / Loader=SafeLoader do not.
    { name: 'yaml-unsafe-load', pattern: /\byaml\.(?:load|load_all|unsafe_load|full_load)\s*\(/, severity: 'warning', exempt: constantArg,
      message: 'yaml.load without SafeLoader can construct arbitrary objects (CVE-2017-18342)',
      suggestion: 'Use yaml.safe_load(data), or pass Loader=yaml.SafeLoader.',
      quietIf: (ctx) => {
        const call = /\byaml\.(?:load|load_all)\s*(?=\()/.exec(ctx.masked);
        if (!call) return null; // unsafe_load / full_load have no safe Loader to pass
        const args = callArguments(ctx, call.index + call[0].length);
        return /(?:\bLoader\s*=\s*|,\s*)(?:yaml\.)?C?(?:SafeLoader|BaseLoader)\b/.test(args) ? 'an explicit safe Loader' : null;
      } },
    // A formatted command string handed to a shell: os.system / os.popen
    // always use one; subprocess only with shell=True. A constant string or
    // an argument list cannot be injected into.
    { name: 'shell-injection', severity: 'error',
      detect: (ctx) => formattedCall(ctx, OS_SHELL_RE)
        || (/\bshell\s*=\s*True\b/.test(ctx.masked) && formattedCall(ctx, SHELL_CALL_RE)),
      message: 'Formatted command string run through a shell — command injection risk (CWE-78)',
      suggestion: 'Pass an argument list without shell=True: subprocess.run(["tar", "xf", path]).' },
  ],
};

module.exports = { PYTHON_SPEC, bareExceptReraises };
