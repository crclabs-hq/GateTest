/**
 * ReDoS / Catastrophic-Regex Detector Module.
 *
 * User submits crafted input, a "simple" regex takes seconds to complete,
 * the request worker pool fills up, and the service is effectively DoSed
 * with nothing in the access log more suspicious than a long request
 * body. Classic CVE-generating class — Express body-parser 2017,
 * moment.js 2022, node-fetch 2021, trim 2020, every-url-parser-regex
 * ever written. The fix is always trivial (rewrite the pattern) but the
 * detection is what fails: most teams only find out when a prod box
 * goes to 100% CPU.
 *
 * The formal problem of "is this regex catastrophic?" is NP-hard, but
 * three syntactic anti-patterns catch ~90% of real-world ReDoS
 * vulnerabilities with zero false positives:
 *
 *   1. Nested quantifier where the inner element can match empty or has
 *      its own quantifier: `(a+)+`, `(a*)*`, `(a+)*`, `(a*)+`,
 *      `(.+)+`, `([abc]+)*`
 *   2. Alternation inside a quantifier where branches overlap:
 *      `(a|a)*`, `(\d|\d+)*`, `(abc|abcd)*`
 *   3. Greedy `.*` followed by a long required literal — can trigger
 *      backtracking explosion with specific inputs.
 *
 * Plus one behavioural rule that isn't about the regex shape but about
 * data flow:
 *
 *   4. `new RegExp(userInput)` / `RegExp(req.body.x)` — user-controlled
 *      regex construction is an injection vector (CWE-1333 /
 *      CWE-185). Even a safe-looking regex becomes catastrophic if
 *      the user provides the source.
 *
 * Competitors:
 *   - ESLint `no-misleading-character-class` catches a narrow subset,
 *     nothing about backtracking.
 *   - `safe-regex` (npm) is unmaintained (last published 2021) and
 *     has a high false-positive rate.
 *   - `recheck` is accurate but requires CI integration most teams
 *     never set up.
 *   - SonarQube has one "Denial-of-Service via regex" rule; Semgrep
 *     has a few narrow patterns; nothing unifies shape + data-flow.
 *
 * Rules:
 *
 *   error:   Nested quantifier on an inner element that is itself
 *            quantified or can match empty string.
 *            (rule: `redos:nested-quantifier:<rel>:<line>`)
 *
 *   error:   Alternation with overlapping branches inside a
 *            quantified group — `(a|a)*`, `(\d|\d+)*`.
 *            (rule: `redos:overlapping-alternation:<rel>:<line>`)
 *
 *   error:   `new RegExp(x)` / `RegExp(x)` where `x` is a
 *            request/body/query/param source — user-controlled
 *            regex construction.
 *            (rule: `redos:user-controlled-regex:<rel>:<line>`)
 *
 *   warning: Greedy `.*` / `.+` followed by a required literal
 *            further in the pattern — backtracking-prone.
 *            (rule: `redos:greedy-backtrack:<rel>:<line>`)
 *
 * Suppressions:
 *   - `// redos-ok` on the same or preceding line.
 *   - Test / spec / fixture paths downgrade error → warning.
 *   - Content inside line / block comments is ignored.
 *
 * TODO(gluecron): host-neutral — pure static source scan.
 */

const BaseModule = require('./base-module');
const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const { analyzeRegex } = require('../core/regex-ambiguity');
const { provable } = require('../core/regex-provable');
const { UNKNOWN_TEXT } = require('../core/regex-ast');

// Analysis work allowed for ONE FILE, in meter steps (src/core/regex-ast.js): a file full of hostile patterns cannot pin the scanner.
// The largest real file used 43,742 steps in total (a jarvis-platform test) across this repo, the 330-package sample and three other repos: this is 45x that.
const FILE_ANALYSIS_BUDGET = 2000000;
const REASON_TEXT = {
  length: 'longer than 4000 characters',
  depth: 'nested too deeply',
  width: 'with more than 64 alternatives',
  budget: 'over the per-pattern analysis budget',
  'file-budget': 'skipped by the per-file analysis budget',
  syntax: 'a back-reference with no such group in u/v mode (a syntax error)',
  error: 'not analysable',
  unparseable: 'not parseable',
};

// main's shape checks (before the ambiguity analysis), kept as the fallback for a pattern the analysis could NOT check
// (unparseable, too deep, over budget): such a pattern is still counted as not checked, and it is never caught less
// often than main caught it (review 34ddfe45). They test the pattern's text; they never build a RegExp from it.
const LEGACY_SHAPES = [
  ['nested-quantifier', /\(\s*(?:\?\s*:)?(?:\\[wds]|\.|\[\^?[^\]]*\])[*+](?:\?)?\s*\)\s*[*+]/],
  ['nested-quantifier', /\(\?\s*:\s*(?:\\[wds]|\.|\[\^?[^\]]*\])[*+](?:\?)?\s*\)\s*[*+]/],
  ['overlapping-alternation', /\((?:\?\s*:)?\s*([^()|]+)\s*\|\s*\1[+*]?\s*\)\s*[*+]/],
  ['overlapping-alternation', /\((?:\?\s*:)?\s*(\\[dws]|[A-Za-z])\s*\|\s*\1[+*]\s*\)\s*[*+]/],
];
const legacyShape = (pat) => (LEGACY_SHAPES.find(([, re]) => re.test(pat)) || [])[0] || null;
const LEGACY_LEAD = { 'nested-quantifier': 'Nested quantifier in regex', 'overlapping-alternation': 'Alternation with overlapping branches inside quantifier' };
const SEVERITY_RANK = { info: 0, warning: 1, error: 2 };

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs',
  '.ts', '.tsx', '.mts', '.cts',
  '.py',
]);


// Request-taint sources. Narrow on purpose — we only want to flag the
// classic injection shapes.
const TAINT_RE = /\b(?:req|request|ctx|event|input|body|query|params?|headers?|cookies?|userInput|rawInput|user[A-Za-z]*)(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])*\b/;

// ---- Shape-based catastrophic-regex patterns ------------------------
//
// These run against the *source text* of a regex, not via `new RegExp`
// (we don't want to actually execute untrusted patterns). Each pattern
// is conservative — matches must be syntactically unambiguous.

// Greedy `.*` / `.+` with trailing literal — only flag when the
// expression is truly unanchored AND contains the `.*` twice with a
// non-anchor-character between them (polynomial backtracking risk in
// the worst case). Anchored patterns (`^...$`) back off in linear
// time and are NOT flagged.
const GREEDY_BACKTRACK_RE = /^[^^].*\.[*+][^*+?|)]+\.[*+][^$]*$/;
// A regex literal used in place: the receiver of .test/.exec called on the literal itself (review 394152fe).
const IN_PLACE_RECEIVER = /^\s*\.\s*(?:test|exec)\s*\(/;
// String literal text whose only escape is `\\`: it decodes to exactly the regex text the module reads.
const PLAIN_STRING_RE = /^(?:[^\\]|\\\\)*$/;
// JS flags under which the allowlisted tokens mean the same as in the model (no i, m, s, u, v).
const PLAIN_FLAGS_RE = /^[dgy]*$/;
// How many arguments after the pattern a re.* call takes before its flags.
const PY_ARGS_BEFORE_FLAGS = { compile: 0, sub: 2, split: 1 };

// The argument of a call matched on the masked line, read from the raw line
// over the same span — the finding quotes what the author wrote, not the
// blanks the mask left where a string literal sat.
function rawCallArgument(line, m) {
  const call = line.slice(m.index, m.index + m[0].length);
  return call.slice(call.indexOf('(') + 1, -1).trim();
}

/** A template literal's text with each `${...}` (braces counted, so `${s.replace(/[{}]/g, '')}` is one) as UNKNOWN_TEXT. */
function withoutSubstitutions(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '$' || text[i + 1] !== '{') { out += text[i]; continue; }
    let depth = 0;
    let k = i + 1;
    for (; k < text.length; k += 1) {
      if (text[k] === '{') depth += 1;
      else if (text[k] === '}' && (depth -= 1) === 0) break;
    }
    out += UNKNOWN_TEXT;
    i = k;
  }
  return out;
}

class RedosModule extends BaseModule {
  constructor() {
    super('redos', 'ReDoS / catastrophic-regex detector');
  }

  async run(result, config) {
    const projectRoot = (config && config.projectRoot) || process.cwd();
    const files = this._collect(projectRoot);

    if (files.length === 0) {
      result.addCheck('redos:no-files', true, {
        severity: 'info',
        message: 'No source files to scan',
      });
      return;
    }

    result.addCheck('redos:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} file(s)`,
      fileCount: files.length,
    });

    let issues = 0;
    this._unknownPatterns = 0;
    this._unknownReasons = {};
    this._fileBudgetSkipped = 0;
    for (const abs of files) {
      const rel = repoRelative(projectRoot, abs);
      let text;
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      if (text.length > 5 * 1024 * 1024) continue; // skip >5MB
      const lineIssues = this._scanFile(rel, text, result);
      issues += lineIssues;
    }

    result.addCheck('redos:summary', true, {
      severity: 'info',
      message: `${files.length} file(s) scanned, ${issues} issue(s)`,
      fileCount: files.length,
      issueCount: issues,
    });
    if (this._unknownPatterns > 0) {
      const why = Object.entries(this._unknownReasons).map(([r, n]) => `${n} ${REASON_TEXT[r] || r}`).join(', ');
      this._notChecked(result, `${this._unknownPatterns} regex pattern(s) were NOT checked by the ambiguity analysis (${why})`);
    }
  }

  _collect(root) {
    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104).
    // The old private walk also skipped every dot-named entry (.github,
    // .venv, .eslintrc.js, …); that is kept here as a path filter so the
    // file set is unchanged.
    return this._collectFiles(root, [...SOURCE_EXTS], EXTRA_EXCLUDES).filter(
      (f) => !repoRelative(root, f).split('/').some((seg) => seg.startsWith('.')),
    );
  }


  _scanFile(rel, text, result) {
    const isTest = this._isTestPath(rel);
    const lines = text.split(/\r?\n/);
    const masked = this._maskedLines(text, rel);
    let issues = 0;
    let fileSteps = 0;
    // names whose `.source` this file reads: a regex literal assigned to one is joined into some other pattern
    this._sourceNames = new Set();
    for (const code of masked) for (const x of (code || '').matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*source\b/g)) this._sourceNames.add(x[1]);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];        // raw: the pattern text, the RegExp argument, suppressions
      const code = masked[i] || ''; // masked: where a regex literal or RegExp call really sits

      // A `// redos-ok` comment on this line or the comment-only line above is honoured by the runner through
      // src/core/foreign-markers.js (comment text only, trusted scans only, counted like every inline marker).

      // Regex literals and RegExp / re.compile arguments, located on the
      // masked line: a pattern quoted inside another string literal is
      // fixture / example data (a test writing `'const re = /(a|a)*/;'` as a
      // sample file's contents), not a live pattern — and neither is one in
      // a template literal or a block comment, which the per-line quote
      // counter this replaced (2026-09-05) could not see when they spanned
      // lines. Found via self-scan: redos flagging its own test fixtures as
      // real findings (same class as tls-security/cookie-security 2026-07-15).
      const patterns = this._extractRegexSources(code, line);

      for (const { pattern: pat, flags, endAnchored, fullmatchShown, python, direct } of patterns) {
        const lineNo = i + 1;
        const sev = isTest ? 'warning' : 'error';

        // main's shape check: the fallback when the analysis cannot judge a pattern, and the severity floor when it can
        const legacy = legacyShape(pat);
        const legacyFinding = (why) => {
          result.addCheck(`redos:${legacy}:${rel}:${lineNo}`, false, {
            severity: sev,
            message: `${LEGACY_LEAD[legacy]} — catastrophic backtracking risk (shape check; ${why}): /${this._truncate(pat)}/`,
            file: rel,
            line: lineNo,
            pattern: this._truncate(pat),
            complexity: 'exponential-unconfirmed',
          });
          issues += 1;
        };
        if (fileSteps > FILE_ANALYSIS_BUDGET) {
          // the file's share of analysis work is spent: the remaining patterns are counted, never silently passed,
          // and still get main's shape checks (review 290f019c, B1)
          this._fileBudgetSkipped += 1;
          this._countUnknown('file-budget');
          if (legacy) legacyFinding('the per-file analysis budget was spent before this pattern');
          else if (GREEDY_BACKTRACK_RE.test(pat)) { this._greedyFinding(result, rel, lineNo, pat, isTest); issues += 1; }
          continue;
        }
        // An end-anchored call is analysed as if a `$` followed the pattern; messages still show the source pattern.
        const verdict = analyzeRegex(pat, flags, { endAnchored: endAnchored === true, python: python === true });
        fileSteps += verdict.steps || 0;
        if (verdict.unknown) this._countUnknown(verdict.reason || 'unparseable');
        if (legacy && verdict.unknown && !verdict.kind) {
          legacyFinding('the ambiguity analysis could not check this pattern');
          continue;
        }
        // A compiled pattern is judged as if used with .fullmatch; when only that assumed anchor makes it fail and
        // the call site does not show `.fullmatch`, the finding is a warning (review 34ddfe45, F4).
        let assumedAnchor = false;
        if (verdict.kind && endAnchored && !fullmatchShown) {
          const plain = analyzeRegex(pat, flags, { python: python === true });
          fileSteps += plain.steps || 0;
          assumedAnchor = !plain.kind && !plain.unknown;
        }
        // Adjacent overlapping repeats (`a*a*b`) are quadratic by construction and ubiquitous (297 on this
        // repo alone): the analysis classifies them, the report does not carry them.
        // A bounded outer repeat of degree < 3 over an ambiguous inner repeat is quadratic at worst: also analysed, not reported.
        if (verdict.kind && verdict.shape !== 'adjacent' && !(verdict.degree && verdict.degree < 3)) {
          const exponential = verdict.kind === 'exponential' && !verdict.uncertain;
          const shape = verdict.shape === 'alternation' ? 'overlapping-alternation' : 'nested-quantifier';
          // exponential stays an error; quadratic, an unmodelled guard or an assumed .fullmatch is a warning, except
          // that a pattern main's shape check flags is never reported below main's severity (review 290f019c, B2/N1)
          const own = exponential && !assumedAnchor ? sev : (isTest ? 'info' : 'warning');
          const floored = legacy !== null && SEVERITY_RANK[own] < SEVERITY_RANK[sev];
          const text = floored && verdict.uncertain && !verdict.conditional && !verdict.flagSets
            ? `${LEGACY_LEAD[legacy]} — catastrophic backtracking risk (shape check; the analysis could not decide what follows the repeat): /${this._truncate(pat)}/`
            : this._verdictMessage(verdict, pat) + (assumedAnchor ? ' Only when the compiled pattern is used with .fullmatch (the end anchor it adds).' : '');
          result.addCheck(`redos:${shape}:${rel}:${lineNo}`, false, {
            severity: floored ? sev : own,
            message: text,
            file: rel,
            line: lineNo,
            pattern: this._truncate(pat),
            complexity: verdict.kind === 'exponential' && !verdict.uncertain ? 'exponential' : (verdict.kind === 'polynomial' ? 'polynomial' : 'exponential-unconfirmed'),
          });
          issues += 1;
          continue;
        }
        // The analysis may report less than main only where it proves the pattern safe: a pattern used directly, made only
        // of tokens it implements exactly in V8 and CPython (src/core/regex-provable.js; review 394152fe). Otherwise main's finding stands.
        if (legacy && !(direct === true && provable(pat, python === true))) {
          legacyFinding('the analysis proves a pattern safe only when it is used directly and every token in it is modelled exactly');
          continue;
        }
        if (GREEDY_BACKTRACK_RE.test(pat)) {
          this._greedyFinding(result, rel, lineNo, pat, isTest);
          issues += 1;
        }
      }

      // Data-flow rule: new RegExp(tainted) / RegExp(tainted)
      const ctorMatch = /\b(?:new\s+)?RegExp\s*\(\s*([^)]+?)\s*\)/.exec(code);
      if (ctorMatch) {
        const arg = rawCallArgument(line, ctorMatch);
        // Only flag if arg looks like user input, not a string literal
        const isLiteral = /^['"`]/.test(arg.trim());
        if (!isLiteral && TAINT_RE.test(arg)) {
          const lineNo = i + 1;
          result.addCheck(`redos:user-controlled-regex:${rel}:${lineNo}`, false, {
            severity: isTest ? 'warning' : 'error',
            message: `User-controlled source passed to RegExp constructor — injection risk (CWE-1333): ${arg.trim().slice(0, 60)}`,
            file: rel,
            line: lineNo,
            source: arg.trim().slice(0, 80),
          });
          issues += 1;
        }
      }
    }

    return issues;
  }

  /**
   * Regex sources on one line. Every shape is located on the masked line
   * (`code`); the pattern text itself is string or regex-literal content the
   * mask blanked, so it is read from the raw `line` over the offsets the
   * masked match reports (`d` flag) — the two are the same length.
   */
  _extractRegexSources(code, line = code) {
    const out = [];
    const raw = (m) => line.slice(m.indices[2][0], m.indices[2][1]);

    // Regex literal: `/pattern/flags` — must be preceded by an
    // expression-start context, not a division.
    // Conservative heuristic: preceded by one of `=([,!&|?:;` or start-of-line.
    const literalRe = /(^|[=([,!&|?:;{}]|\breturn\b|\btypeof\b|=>\s*)\s*\/((?:\\.|[^/\n\\])+?)\/([dgimsuvy]*)/gd;
    let m;
    while ((m = literalRe.exec(code)) !== null) {
      // `/…/.source` is joined into a pattern whose rest is not read here (`+ '$'`, a template, a join): unknown text follows (review a1505c4f, B4)
      const named = /([A-Za-z_$][\w$]*)\s*[=:]\s*$/.exec(code.slice(0, m.indices[2][0] - 1));
      const joined = /^\s*\.\s*source\b/.test(code.slice(m.indices[0][1])) || (named !== null && (this._sourceNames || new Set()).has(named[1]));
      const flags = line.slice(m.indices[3][0], m.indices[3][1]);
      const direct = !joined && IN_PLACE_RECEIVER.test(code.slice(m.indices[0][1])) && PLAIN_FLAGS_RE.test(flags);
      out.push({ pattern: raw(m) + (joined ? UNKNOWN_TEXT : ''), flags, index: m.index, direct });
    }

    // `new RegExp("pattern"...)` / `RegExp("pattern"...)`
    // Inside a string literal, regex metacharacters are double-escaped
    // (e.g. `"\\d+"` represents the regex `\d+`). Collapse one level of
    // backslash escaping before pattern-matching.
    const ctorRe = /\b(?:new\s+)?RegExp\s*\(\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/gd;
    while ((m = ctorRe.exec(code)) !== null) {
      const arg = this._patternArgument(code, line, m, false);
      // '' (no second argument), the letters of a constant string (`'g' + 'i'` folds), or null: flags not statically known
      const flags = arg.open ? null : this._flagsArgument(code, line, arg.end);
      // direct: one quote-delimited literal, `\\` its only escape, constant plain flags
      const direct = m[1] !== '`' && arg.end === m.indices[0][1] && flags !== null && PLAIN_FLAGS_RE.test(flags)
        && PLAIN_STRING_RE.test(line.slice(m.indices[2][0], m.indices[2][1]));
      out.push({ pattern: arg.pattern, flags, index: m.index, direct });
    }

    // Python: `re.compile(r"pattern")` / `re.compile("pattern")`
    // Raw strings (prefix `r`) don't need unescaping; regular ones do.
    // `re.fullmatch` is anchored at the end without a `$`, and a compiled pattern can be used with
    // `.fullmatch` anywhere, so both are judged as end-anchored (`endAnchored`): a repeat with nothing
    // after it still backtracks there when the match fails (review of 1e2915fd).
    const anchoredCall = (m) => /^re\.(?:compile|fullmatch)\b/.test(m[0]);
    // `re.fullmatch(...)` or `re.compile(...).fullmatch(...)` on the line: the anchor is shown, not assumed
    const shown = (m, end) => /^re\.fullmatch\b/.test(m[0]) || /^\s*\)\s*\.\s*fullmatch\s*\(/.test(code.slice(end).replace(/^\s*,[^)]*/, ''));
    const pyRawRe = /\bre\.(?:compile|match|search|findall|finditer|sub|fullmatch)\s*\(\s*r(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1/gd;
    while ((m = pyRawRe.exec(code)) !== null) {
      const arg = this._patternArgument(code, line, m, true, true);
      const direct = arg.end === m.indices[0][1] && this._pythonNoFlags(code, m, arg.end);
      out.push({ pattern: arg.pattern, index: m.index, endAnchored: anchoredCall(m), fullmatchShown: shown(m, arg.end), python: true, direct });
    }
    const pyStrRe = /\bre\.(?:compile|match|search|findall|finditer|sub|fullmatch)\s*\(\s*(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1/gd;
    while ((m = pyStrRe.exec(code)) !== null) {
      // Skip raw strings (already captured above)
      const prefixIdx = m.index + m[0].indexOf(m[1]) - 1;
      if (prefixIdx >= 0 && code[prefixIdx] === 'r') continue;
      const arg = this._patternArgument(code, line, m, true, false);
      const direct = arg.end === m.indices[0][1] && this._pythonNoFlags(code, m, arg.end)
        && PLAIN_STRING_RE.test(line.slice(m.indices[2][0], m.indices[2][1]));
      out.push({ pattern: arg.pattern, index: m.index, endAnchored: anchoredCall(m), fullmatchShown: shown(m, arg.end), python: true, direct });
    }

    return out;
  }

  /**
   * The whole pattern argument whose first string literal `m` matched (content in group 2): literal parts joined by
   * `+` (JS, Python) or written next to each other (Python `r"a" r"b"`) are one pattern. A part that is not a literal
   * (a name, a call, a template substitution, an f-string) is UNKNOWN_TEXT, and so is the rest of an argument that
   * goes on past the end of the line: the analysis reads it as an unmodelled guard, never as nothing (review 1fc9597a).
   * @returns {{ pattern: string, end: number, open: boolean }} `end`: where the argument's parts end in `code`;
   * `open`: the argument continues on the next line (its flags cannot be read here)
   */
  _patternArgument(code, line, m, python, firstRaw = false) {
    const part = (body, isRaw, template) => {
      const text = isRaw ? body : this._unescapeStringLiteral(body);
      return template ? withoutSubstitutions(text) : text;
    };
    let pattern = part(line.slice(m.indices[2][0], m.indices[2][1]), firstRaw, m[1] === '`');
    let at = m.indices[0][1];
    for (;;) {
      const rest = code.slice(at);
      const plus = /^\s*\+\s*/.exec(rest);
      const from = at + (plus ? plus[0].length : 0);
      const lit = /^\s*([A-Za-z]{0,2})(['"`])((?:\\[\s\S]|(?!\2)[^\\])*)\2/d.exec(code.slice(from));
      const literal = lit !== null && (python ? /^[rRuUbB]{0,2}$/.test(lit[1]) : lit[1] === '');
      if (!plus && !(python && literal)) {
        if (/^\s*[,)]/.test(rest)) return { pattern, end: at, open: false };
        return { pattern: pattern + UNKNOWN_TEXT, end: at, open: true };
      }
      if (literal) {
        pattern += part(line.slice(from + lit.indices[3][0], from + lit.indices[3][1]), /[rR]/.test(lit[1]), lit[2] === '`');
        at = from + lit[0].length;
        continue;
      }
      // a non-literal part: skip the expression up to the next `+`, `,` or `)` at its own depth
      let k = from;
      for (let depth = 0; k < code.length; k += 1) {
        const ch = code[k];
        if ('([{'.includes(ch)) depth += 1;
        else if (')]}'.includes(ch)) { if (depth === 0) break; depth -= 1; } else if (depth === 0 && (ch === ',' || ch === '+')) break;
      }
      pattern += UNKNOWN_TEXT;
      if (k >= code.length) return { pattern, end: k, open: true };
      at = k;
    }
  }

  /** Does the re.* call `m`, whose pattern argument ends at `end`, close before its flags argument (which is not read)? */
  _pythonNoFlags(code, m, end) {
    const fn = /^re\.(\w+)/.exec(m[0])[1];
    const allowed = Object.prototype.hasOwnProperty.call(PY_ARGS_BEFORE_FLAGS, fn) ? PY_ARGS_BEFORE_FLAGS[fn] : 1;
    let args = 0;
    for (let k = end, depth = 0; k < code.length; k += 1) {
      const ch = code[k];
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { if (depth === 0) return args <= allowed; depth -= 1; } else if (ch === ',' && depth === 0) args += 1;
    }
    return false; // the call goes on past the line: its arguments are not all seen
  }

  /** The flags argument (the second) of a RegExp constructor call: '' when absent, constant letters when knowable, else null. */
  _flagsArgument(code, line, from) {
    if (!/^\s*,/.test(code.slice(from))) return '';
    const start = code.indexOf(',', from) + 1;
    let depth = 0;
    let end = code.length;
    for (let k = start; k < code.length; k += 1) {
      const ch = code[k];
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { if (depth === 0) { end = k; break; } depth -= 1; } else if (ch === ',' && depth === 0) { end = k; break; }
    }
    const arg = line.slice(start, end).trim();
    if (arg === '') return '';
    const constant = /^(?:(['"`])[a-z]*\1\s*\+\s*)*(['"`])[a-z]*\2$/.test(arg);
    return constant ? [...arg.matchAll(/(['"`])([a-z]*)\1/g)].map((x) => x[2]).join('') : null;
  }

  _greedyFinding(result, rel, lineNo, pat, isTest) {
    result.addCheck(`redos:greedy-backtrack:${rel}:${lineNo}`, false, {
      severity: isTest ? 'info' : 'warning',
      message: `Multiple greedy wildcards in regex — backtracking-prone: /${this._truncate(pat)}/`,
      file: rel,
      line: lineNo,
      pattern: this._truncate(pat),
    });
  }

  _countUnknown(reason) {
    this._unknownPatterns += 1;
    this._unknownReasons[reason] = (this._unknownReasons[reason] || 0) + 1;
  }

  _verdictMessage(verdict, pat) {
    const shown = this._truncate(pat);
    const rest = verdict.incomplete ? ' The analysis reached its work limit before the whole pattern was examined, so other places in it were not checked.' : '';
    if (verdict.flagSets) {
      const sets = (list) => list.map((f) => `"${f}"`).join(', ') || 'none';
      return `Regex flags are not statically known: ${verdict.kind === 'polynomial' ? 'polynomial' : 'catastrophic'} backtracking under the flag sets ${sets(verdict.flagSets.found)}; not evaluated (work limit): ${sets(verdict.flagSets.notEvaluated)}: /${shown}/.${rest}`;
    }
    if (verdict.conditional) {
      const flags = verdict.conditional.flags.join('/');
      const how = verdict.conditional.when === 'unless' ? `exponential unless the runtime flags include ${flags}` : `exponential only when the runtime flags include ${flags}`;
      return `Regex flags are not statically known: ${how} (${verdict.kind === 'polynomial' ? 'polynomial' : 'catastrophic backtracking'}): /${shown}/`;
    }
    if (verdict.kind === 'polynomial') {
      const degree = verdict.degree ? `degree ${verdict.degree} (the outer repeat's bound)` : 'at least quadratic';
      return `Overlapping repeats in regex — polynomial backtracking, ${degree}, on a failing match: /${shown}/`;
    }
    const lead = verdict.shape === 'alternation' ? 'Alternation with overlapping branches inside quantifier' : 'Nested quantifier in regex';
    if (verdict.uncertain) return `${lead} — possible exponential backtracking; part of the pattern decides it that the analysis does not model (a lookaround, a back-reference, a word boundary, or text not known at scan time): /${shown}/`;
    return `${lead} — catastrophic (exponential) backtracking risk: /${shown}/`;
  }

  _truncate(raw) {
    const pat = raw.split(UNKNOWN_TEXT).join('${…}'); // a part not known at scan time
    if (pat.length <= 60) return pat;
    return pat.slice(0, 57) + '...';
  }

  _unescapeStringLiteral(s) {
    // Collapse a single level of backslash escaping so `\\d` → `\d`.
    // This mirrors what JavaScript's string parser would do when it
    // evaluates the string at runtime before handing it to RegExp().
    return s.replace(/\\(.)/g, '$1');
  }
}

module.exports = RedosModule;
