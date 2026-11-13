/**
 * Universal Checker — pattern-based cross-language issue detector.
 *
 * Powers GateTest's non-JS language modules (Python, Go, Rust, Java,
 * Ruby, PHP, C#, Kotlin, Swift). Zero-dependency, regex-based, fast.
 *
 * Philosophy: catch REAL issues (security holes, bugs, swallowed errors,
 * force unwraps, hardcoded secrets), not style preferences. GateTest is
 * not a linter — deep per-language lint is a separate (optional) native-
 * tool integration for later.
 *
 * Patterns are intentionally conservative. A false positive here damages
 * trust more than a missed issue. Memory-driven agentic exploration is
 * the layer that catches the subtle ones.
 *
 * MEASURED, NOT ASSUMED (2026-10-15). Go, Python, Java and Rust keep their
 * rules in src/core/language-rules/ and are held to planted bugs from public
 * write-ups, each beside the quiet idiom it resembles
 * (reliability-corpus/language-recall/, scripts/language-recall.js, the
 * "Languages" table on /precision). Those four match the MASKED line
 * (`mask: true`): strings and comments are blanked by
 * src/core/source-strip.js before a rule sees the line, and a rule may be a
 * `detect(ctx)` function or carry a `quietIf(ctx)` that names the safe idiom
 * a matched line turned out to be. Ruby, PHP, C#, Kotlin and Swift match the
 * masked line too (src/core/language-rules/literal-mask.js, their own literal
 * syntax; interpolated code is kept, literal text is blanked); their
 * detection tests are tests/rules-lang-*.test.js, not the recall corpus.
 * Any rule, in either group, may also carry an `exempt(line, lines, i, match, content)` PROOF
 * that every match on the line is the legitimate form of the shape
 * (src/core/language-idioms.js, src/core/python-sql-safety.js; see
 * lineIsExempt below).
 *
 * TODO(gluecron): once Gluecron exposes language metadata, prefer that
 * signal over file extension sniffing.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { isTestPath } = require('./test-paths');
const { maskSource } = require('./source-strip');
const { readProjectTexts } = require('./caller-index');
const { neutraliseRustLifetimes } = require('./language-rules/shared');
const { maskLanguage, MASKED_LANGUAGES } = require('./language-rules/literal-mask');
const { detectUnescapedSuper } = require('./language-rules/php-output');
const { detectEmptyCatchAll } = require('./language-rules/csharp');
const { GO_SPEC } = require('./language-rules/go');
const { PYTHON_SPEC } = require('./language-rules/python');
const { JAVA_SPEC } = require('./language-rules/java');
const { RUST_SPEC } = require('./language-rules/rust');
// Proofs for the raw-line specs below (ruby, php, kotlin). The four measured
// languages import theirs inside src/core/language-rules/.
const idioms = require('./language-idioms');

/**
 * Skip these files & directories entirely.
 */
const { WALK_EXCLUDES: DEFAULT_EXCLUDES } = require('./walk-excludes');

/**
 * Patterns are applied per line. Comments that look like examples are
 * stripped before matching to minimise false positives.
 */
const LANGUAGE_SPECS = {
  python: PYTHON_SPEC,
  go: GO_SPEC,
  rust: RUST_SPEC,
  java: JAVA_SPEC,

  ruby: {
    name: 'ruby',
    displayName: 'Ruby',
    extensions: ['.rb'],
    testFilePattern: /(^|\/)(spec|test)\/|_(spec|test)\.rb$/,
    patterns: [
      // eval of a STRING LITERAL is the one safe form (nothing external
      // reaches it); the risk is eval of an expression/variable. The old
      // pattern flagged exactly the safe case (`binding.eval('@_out_buf')`
      // in sinatra) and missed the dangerous one.
      // A `*_eval` whose argument list carries a source location —
      // `__FILE__`, `__LINE__`, or a `.lineno` — is code GENERATION: Rails'
      // attribute accessors do `class_eval reader, __FILE__, reader_line` and
      // `module_eval(definition.join(";"), location.path, location.lineno)`.
      // User input never arrives with its own file and line number. Five of
      // eleven real-source hits on rails @1ec64ce were this shape.
      //
      // Operator-run CLI eval (`rails runner`, `rails query`; django's
      // `manage.py shell` under python:exec) — measured, 2026-10-25, PR
      // #6991. A command evaluating ONLY its own argv or piped stdin is the
      // operator running their own code: a defensible exemption in principle.
      // It is not taken, because its proof must also show nothing in the
      // repo starts the command with input it chose, and a fail-closed form
      // of that (any spawn whose program or command slot is not a literal;
      // the program named in a file that can spawn) does not hold on the
      // repos that ship these commands. Their own code spawns processes with
      // computed arguments: railties test_unit/runner.rb:51
      // `system("rails", test_command, *argv, …)`, command/helpers/editor.rb
      // `system(*Shellwords.split(editor), …)`, activerecord
      // abstract_adapter.rb `exec full_path_command, *args` and tasks
      // `Kernel.system(cmd, *args)`, activesupport `PTY.spawn(*command)`;
      // django core/management/utils.py `subprocess.run([black_path, …])`,
      // db/backends/base/client.py `subprocess.run(args, …)`,
      // utils/autoreload.py, db/backends/mysql/creation.py. An enumerated
      // proof missed forms in four review rounds; a structural one clears
      // nothing. So runner_command.rb:38 and query_command.rb:84/:166 (and
      // django shell.py:262/:272) stay REPORTED as errors — verdicts #70,
      // #71, #84–#86 are unchanged; nothing is exempted. The
      // routes loader (actionpack mapper.rb:1840) is a file loader, not
      // operator input, and is not this question. The ten review inputs
      // that broke the enumerated proof are pinned as blocking in
      // tests/precision-operator-cli-eval-blocks.test.js.
      { name: 'eval', pattern: /(?<![.\w])(?:instance_|class_|module_)?eval(?:\s*\(\s*|\s+)(?!['"])[A-Za-z_([@$:](?![^\n]*(?:__FILE__|__LINE__|\.lineno\b))/, severity: 'error',
        message: 'eval() of a non-literal expression — arbitrary code execution risk',
        suggestion: 'Refactor to call the target method directly; never eval user-controlled strings.' },
      // `exec` only when bare or on Kernel — `pg_conn.exec("NOTIFY #{...}")`
      // is a database query on a PG connection, not a shell. Same defect as
      // RegExp.prototype.exec being read as child_process.exec in JS: a
      // method NAME is not a shell. Backticks keep their own alternative.
      //
      // The backtick form is a COMMAND LITERAL only when the backtick opens
      // an expression — line start, or after `=` `(` `,` — and closes on the
      // same line. A bare `` `[^`]*#\{ `` matched every error message with a
      // backtick-quoted word before an interpolation: rails @1ec64ce has
      // dozens of `raise ArgumentError, "expected Array (got #{x}) for `k`"`,
      // and that one alternative took the repo from 56 to 127 blocking. The
      // closing backtick and the leading context are what separate
      // `out = \`git diff #{sha}\`` from prose about `layout`.
      //
      // Not line-start: a continued multi-line message that begins
      // `\`t.column(.., #{opt}: true)\` from inside a change_table` looks
      // identical to a bare command statement, and Rails has four of those
      // for every real one. A command literal in Ruby is assigned or passed;
      // the bare-statement form is rare enough to be an accepted miss.
      // `(?<!\\)` keeps a regex literal's `\(\`?` out of it.
      //
      // `exempt` — a private helper whose whole body is `` `#{command}` `` and
      // whose every caller in the file passes a string literal (rails
      // generators/app_base.rb `capture_command`): nothing variable reaches
      // the shell. A per-file proof; see isLiteralOnlyCommandWrapper.
      { name: 'system-interp', pattern: /(?:(?<![.\w])(?:system|exec|Kernel\.exec)\s*\(?\s*["'][^"']*#\{|(?<!\\)[=(,]\s*`[^`\n]*#\{[^`\n]*`)/, severity: 'error',
        exempt: idioms.isLiteralOnlyCommandWrapper,
        message: 'Shell command with string interpolation — command injection risk',
        suggestion: 'Use the array form: system("cmd", arg1, arg2) to avoid shell parsing.',
        // `system "kill -9 #{pid}"` where pid came from `fork` cannot inject
        // anything — an Integer has no shell metacharacters. When EVERY
        // interpolation on the line is provably numeric ($$, Process.pid,
        // .to_i/.size/.length/.count, Integer(...), a digit literal, or an
        // identifier the file assigns from fork/Process.*/an integer), keep
        // the finding visible but below the block threshold. 2026-08-18
        // audit residue (sinatra, "debatable").
        downgrade(line, content) {
          const interps = [...line.matchAll(/#\{([^}]*)\}/g)].map((m) => m[1].trim());
          if (interps.length === 0) return null;
          const NUMERIC_RE = /^(?:\$\$|\d+|Process\.pid|Integer\([^)]*\)|[\w.@$[\]]+\.(?:to_i|size|length|count))$/;
          const numericById = (id) => new RegExp(
            `^\\s*${id}\\s*=\\s*(?:fork\\b|Process\\.(?:fork|spawn|pid)\\b|\\d+\\s*$|[^\\n]*\\.to_i\\s*$)`, 'm'
          ).test(content);
          const allNumeric = interps.every((expr) =>
            NUMERIC_RE.test(expr) || (/^[a-z_][\w]*$/.test(expr) && numericById(expr)));
          return allNumeric ? 'every interpolated value is a provable integer (pid/count), which cannot carry shell metacharacters' : null;
        } },
      { name: 'rescue-all', pattern: /^\s*rescue\s*(=>|\n|$)/, severity: 'warning',
        message: 'rescue without a class catches StandardError silently',
        suggestion: 'Rescue a specific exception, e.g. `rescue ArgumentError => e`.' },
      { name: 'puts-in-lib', pattern: /^\s*puts\s+/, severity: 'info',
        message: 'puts in source — consider Rails.logger / a proper logger',
        suggestion: 'Replace with Rails.logger.info or equivalent.' },
    ],
  },

  php: {
    name: 'php',
    displayName: 'PHP',
    extensions: ['.php'],
    testFilePattern: /Test\.php$|(^|\/)tests?\//i,
    patterns: [
      // `(?<![\w$>:])` — `$redis->eval($lua)` and `Redis::eval(...)` are Lua
      // EVAL on a Redis connection, not PHP eval. 23 of laravel/framework's
      // 28 blocking findings (2026-09-05) were that method.
      // `(?<!function\s)` — laravel's PhpRedisConnection DEFINES
      // `public function eval($script, …)`; a method definition is not a call.
      // `exempt` — `eval(` quoted inside a string literal on the same line is
      // text, e.g. laravel's `str_contains($f, 'eval()\'d code')`; and
      // `eval(var_export($v, true).';')` evaluates source PHP's own
      // serialiser wrote, which no value can turn into code (laravel
      // ConfigCacheCommand.php:75; see isVarExportRoundTrip).
      { name: 'eval', pattern: /(?<![\w$>:])(?<!function\s)eval\s*\(/, severity: 'error',
        exempt: (...args) => idioms.isInsideStringLiteral(...args) || idioms.isVarExportRoundTrip(...args),
        message: 'eval() in PHP — arbitrary code execution',
        suggestion: 'Refactor. eval is almost never the right answer.' },
      { name: 'mysql-legacy', pattern: /\bmysql_(query|connect|fetch_)/, severity: 'error',
        message: 'mysql_* functions removed in PHP 7',
        suggestion: 'Migrate to mysqli or PDO with prepared statements.' },
      // A request value anywhere in an echo / print / printf / `<?=` expression
      // (`echo '<p>' . $_GET['name']` too), unless a safe call or numeric cast
      // wraps THAT value. See language-rules/php-output.js.
      { name: 'unescaped-super', detect: detectUnescapedSuper, severity: 'error',
        message: 'Unescaped request value ($_GET/$_POST/$_REQUEST/$_COOKIE/$_SERVER) reaches output — XSS risk (json_encode, trim, strip_tags and sanitize_text_field do not HTML-escape)',
        suggestion: 'Wrap the value: htmlspecialchars($v, ENT_QUOTES, "UTF-8") (WordPress: esc_html() / esc_attr(); a number: (int) or intval()).' },
      { name: 'var-dump', pattern: /^\s*(var_dump|print_r)\s*\(/, severity: 'warning',
        message: 'var_dump / print_r left in code',
        suggestion: 'Remove before shipping, or use a proper logger.' },
    ],
  },

  csharp: {
    name: 'csharp',
    displayName: 'C#',
    extensions: ['.cs'],
    testFilePattern: /Test(s)?\.cs$|(^|\/)(test|tests)\//i,
    patterns: [
      { name: 'console-writeline', pattern: /^\s*Console\.WriteLine\s*\(/, severity: 'info',
        message: 'Console.WriteLine in library code — use a logger',
        suggestion: 'Use ILogger / Serilog / NLog for structured logs.' },
      { name: 'catch-all', detect: detectEmptyCatchAll, severity: 'error',
        message: 'Empty catch — silently swallows errors',
        suggestion: 'Log, re-throw, or handle explicitly. Never swallow.' },
      { name: 'catch-exception', pattern: /catch\s*\(\s*Exception\s+\w+\s*\)/, severity: 'warning',
        message: 'catch (Exception) — too broad',
        suggestion: 'Catch specific exception types.' },
    ],
  },

  kotlin: {
    name: 'kotlin',
    displayName: 'Kotlin',
    extensions: ['.kt', '.kts'],
    testFilePattern: /Test\.kts?$|(^|\/)test\//i,
    patterns: [
      { name: 'not-null-assert', pattern: /!!(?![!=])/, severity: 'warning',
        message: '!! (not-null assertion) throws NullPointerException — defeats Kotlin null safety',
        suggestion: 'Use ?.let { }, ?: (Elvis), or handle null explicitly.' },
      { name: 'println-in-lib', pattern: /^\s*println\s*\(/, severity: 'info',
        message: 'println in source — use a logger',
        suggestion: 'Use SLF4J or a Kotlin logging library.' },
      // `exempt` — TODO("<message> is not supported …") is the deliberate
      // throw for an option a platform does not offer (ktor MediaDevices.kt),
      // and so is TODO("… only available for <platform>") as the body of an
      // `actual` declaration in a source set that excludes that platform
      // (ktor SessionDeferral.web.kt). A bare TODO() or a "not yet
      // implemented" message is still a stub.
      { name: 'todo-call', pattern: /\bTODO\s*\([^)]*\)/, severity: 'error',
        exempt: idioms.isUnsupportedFeatureTodo,
        message: 'TODO() placeholder left in code — throws NotImplementedError at runtime',
        suggestion: 'Replace with real implementation before merge.' },
    ],
  },

  swift: {
    name: 'swift',
    displayName: 'Swift',
    extensions: ['.swift'],
    testFilePattern: /Tests?\.swift$|(^|\/)Tests?\//,
    patterns: [
      { name: 'fatal-error', pattern: /\bfatalError\s*\(/, severity: 'warning',
        message: 'fatalError crashes the app — use only for truly unrecoverable states',
        suggestion: 'Return an optional, throw, or degrade gracefully.' },
      { name: 'force-try', pattern: /\btry!\s/, severity: 'warning',
        message: 'try! crashes on error — handle with do/catch or try?',
        suggestion: 'Use do { try ... } catch { ... } or try? for optional handling.' },
      { name: 'force-unwrap', pattern: /!\s*(\.|\)|\r?$|,)/, severity: 'info',
        message: 'Force-unwrap — verify the value cannot be nil',
        suggestion: 'Use if-let, guard-let, or the nil-coalescing operator.' },
      { name: 'print-in-lib', pattern: /^\s*print\s*\(/, severity: 'info',
        message: 'print() in source — consider os_log or a logger',
        suggestion: 'Use Logger (Apple Unified Logging) for production code.' },
    ],
  },
};

/**
 * A rule may carry an `exempt(line, lines, i, match, content, relPath, repo)` PROOF that a
 * matched occurrence is the legitimate form of the shape
 * (src/core/language-idioms.js). The hook shape `(line, lines, i)` is shared
 * with every other proof (python sql-concat); the extra arguments are for
 * proofs that need the match position, the whole file, the file's
 * repo-relative path (a Kotlin source set, 2026-10-24), or the REPO — `repo`
 * is `{ projectRoot, texts() }`, where `texts()` reads every non-test text
 * file of the project once per run (src/core/caller-index.js
 * `readProjectTexts`, fail closed through its `blind` flag) for a proof
 * about who calls a function (Python cross-definition proofs, 2026-10-24). `line` and
 * `lines` are the RAW text — a proof reads the operator's own words
 * (`"exec"`, a TODO message) — and the match is re-anchored on the raw line
 * at the column where the rule matched, so its text is the real one too.
 *
 * The line is dropped only when EVERY match on it is proven: judging just the
 * first let `$m = "eval("; eval($_GET['x']);` go quiet. The matches are the gluecron:allow-static-scan — doc comment quoting the pattern, not code
 * rule's own — on the masked line for the measured languages, where an
 * `eval(` inside a string was never a match and needs no proof; on the raw gluecron:allow-static-scan — doc comment quoting the pattern, not code
 * line for the rest. A `detect(ctx)` rule has no per-match positions, so
 * its proof judges the line once (python sql-concat's walks every query
 * call itself). A proof that throws answers "not exempt" — the finding is
 * kept, never swallowed, and the scan does not crash on a line a proof could
 * not read.
 */
function lineIsExempt(p, ctx, content) {
  if (typeof p.exempt !== 'function') return false;
  const judge = (m) => {
    try { return Boolean(p.exempt(ctx.raw, ctx.rawLines, ctx.index, m, content, ctx.relPath, ctx.repo)); } catch { return false; }
  };
  if (!(p.pattern instanceof RegExp)) return judge(null);
  const flags = p.pattern.flags.replace(/[gy]/g, '');
  const matches = [...ctx.masked.matchAll(new RegExp(p.pattern.source, `${flags}g`))];
  if (matches.length === 0) return false;
  const atColumn = new RegExp(p.pattern.source, `${flags}y`);
  return matches.every((m) => {
    atColumn.lastIndex = m.index;
    return judge(atColumn.exec(ctx.raw) || m);
  });
}

/**
 * Run universal pattern checks for a given language against a project.
 * Adds checks to the `result` object; returns a small stat block.
 */
function runLanguageChecks(lang, projectRoot, result, options = {}) {
  const spec = LANGUAGE_SPECS[lang];
  if (!spec) {
    result.addCheck(`${lang}:unknown-language`, false, {
      severity: 'warning',
      message: `Unknown language key: ${lang}`,
    });
    return { filesScanned: 0, issuesFound: 0 };
  }

  let files = collectLanguageFiles(projectRoot, spec.extensions);

  // Incremental filter — when caller supplies a Set of absolute paths,
  // restrict the scan to those files only. An empty Set means "no filter"
  // (treat as a full scan to prevent a misconfigured pipeline skipping everything).
  if (options.incrementalFiles instanceof Set && options.incrementalFiles.size > 0) {
    files = files.filter((f) => options.incrementalFiles.has(f));
  }

  if (files.length === 0) {
    const isIncremental = options.incrementalFiles instanceof Set && options.incrementalFiles.size > 0;
    result.addCheck(`${lang}:no-files`, true, {
      severity: 'info',
      message: isIncremental
        ? `No ${spec.displayName} files changed since base ref`
        : `No ${spec.displayName} files found in project`,
    });
    return { filesScanned: 0, issuesFound: 0 };
  }

  let issuesFound = 0;
  let infoFound = 0;
  let filesScanned = 0;
  let quieted = 0;
  // One lazily-read view of the whole repo per run, for proofs that must see
  // every caller (never filtered by the incremental file set). Test code is
  // left out, as the perf:event-cleanup caller index leaves it out: a test
  // that patches or calls a function runs under the test runner, not in
  // what ships (django tests/backends/*/test_creation.py patch
  // `_execute_create_test_db` by name with mock.patch.object).
  let texts = null;
  const repo = { projectRoot, texts: () => (texts || (texts = readProjectTexts(projectRoot, (rel) => isTestFile(spec, rel)))) };

  for (const file of files) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    filesScanned += 1;
    const tally = scanFile(spec, projectRoot, file, content, result, repo);
    issuesFound += tally.issues;
    quieted += tally.quieted;
    infoFound += tally.infoNotes;
  }

  const quietNote = quieted > 0 ? `, ${quieted} matched line(s) judged the documented safe idiom` : '';
  result.addCheck(`${lang}:summary`, true, {
    severity: 'info',
    message: `${spec.displayName}: scanned ${filesScanned} file(s), ${issuesFound} issue(s) found${infoFound > 0 ? `, ${infoFound} informational note(s)` : ''}${quietNote}`,
  });

  return { filesScanned, issuesFound };
}

/**
 * Is this file test code? Judged on the REPO-RELATIVE path. Until
 * 2026-10-15 the language pattern ran on the absolute path, so a checkout
 * that happened to live under a directory named `test/` or `tests/`
 * (a CI workspace named for its job, `/srv/tests/app/`) put every Python,
 * Java and Rust file in test scope: every error dropped to a warning and the
 * gate could not block. The canonical predicate (src/core/test-paths.js)
 * is the one answer, and it knows the language conventions (`_test.go`,
 * `FooTest.java`, `test_x.py`). GT-F.80: the go/python/java/rust specs in
 * language-rules/ no longer carry a pattern of their own. A spec may still
 * declare `testFilePattern` inline here (ruby, php, csharp, kotlin, swift:
 * the table in this file, not yet folded into test-paths.js).
 */
function isTestFile(spec, relPath) {
  return isTestPath(relPath) || Boolean(spec.testFilePattern && spec.testFilePattern.test(relPath));
}

/**
 * The masked twin of a file's lines (strings and comments blanked, offsets
 * kept) for a spec that matches on code only; null for the raw-line specs.
 */
function maskedLinesFor(spec, content, relPath) {
  // Ruby, PHP, C#, Kotlin and Swift have literal syntax the C-like stripper
  // does not know (heredocs, %q, verbatim and interpolated strings); their
  // own masker keeps interpolated code and blanks the rest.
  if (MASKED_LANGUAGES.has(spec.name)) return maskLanguage(spec.name, content).split('\n');
  if (!spec.mask) return null;
  const src = spec.name === 'rust' ? neutraliseRustLifetimes(content) : content;
  return maskSource(src, relPath).split('\n');
}

/** Does rule `p` match this line? A `detect` function decides alone; a regex reads the masked line when there is one. */
function ruleMatches(p, ctx) {
  if (typeof p.detect === 'function') return Boolean(p.detect(ctx));
  return p.pattern.test(ctx.masked);
}

function scanFile(spec, projectRoot, file, content, result, repo = null) {
  const relPath = repoRelative(projectRoot, file);
  const rawLines = content.split('\n');
  const maskedLines = maskedLinesFor(spec, content, relPath);
  let issues = 0;
  let infoNotes = 0;
  let quieted = 0;
  // Rust keeps its unit tests INSIDE the source file, under
  // `#[cfg(test)] mod tests { … }` at the bottom. The path pattern cannot
  // see that; the file's own text can. From that attribute to EOF the
  // rules run at test severity — axum's `todo!()` / `unimplemented!()`
  // inside `mod tests` were 13 of its 28 blocking findings (2026-09-05).
  let inTestScope = isTestFile(spec, relPath);
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (spec.name === 'rust' && !inTestScope && /^\s*#\[cfg\(test\)\]/.test(line)) inTestScope = true;
    // Masked specs skip what the mask blanked (comments, docstrings, blank
    // lines). The raw-line specs keep the old heuristic: we prefer missing a
    // genuine issue to burning trust on a bad warning.
    if (maskedLines ? !maskedLines[i].trim() : isLikelyCommentOrFixture(line, spec)) continue;
    const ctx = { raw: line, masked: maskedLines ? maskedLines[i] : line, rawLines, maskedLines: maskedLines || rawLines, index: i, relPath, repo };

    for (const p of spec.patterns) {
      let severity = p.severity;
      // A test file is not an attack surface. `eval(method)` iterating a
      // table of helper names in actionview/test/, or `cursor.execute("..."
      // + sql)` in django/tests/backends/, exercises the thing under test;
      // it does not expose it. Measured on rails @1ec64ce: 40+ of 54
      // `ruby:eval` blocking findings were test files; on django @b3f4d83,
      // 30 of 39 `sql-concat` were. Errors drop to warning (still reported,
      // no longer a build verdict); warnings and below drop to info.
      if (inTestScope) severity = severity === 'error' ? 'warning' : 'info';
      if (!ruleMatches(p, ctx)) continue;
      // The matched line is the documented safe idiom the rule resembles
      // (a re-raising bare except, a lock guard's unwrap, a commented empty
      // catch), or every match on it is PROVEN the legitimate form of the
      // shape (lineIsExempt). Not a finding; counted in the summary so it is
      // not silent.
      if (typeof p.quietIf === 'function' && p.quietIf(ctx)) { quieted += 1; continue; }
      if (lineIsExempt(p, ctx, content)) { quieted += 1; continue; }

      // A pattern may prove a matched line is materially safer than the
      // rule's headline case (e.g. shell interpolation of a provable
      // integer). It returns a reason string; the finding stays visible
      // but drops below the block threshold instead of gating the build.
      let downgradeNote = '';
      if (severity === 'error' && typeof p.downgrade === 'function') {
        const reason = p.downgrade(line, content);
        if (reason) { severity = 'warning'; downgradeNote = ` — ${reason}`; }
      }

      // An info rule is a finding that does not block: `passed: false` with
      // severity 'info' (TestResult.infoFindingChecks, the engine's one
      // representation). Recording it as PASSED hid every advertised info rule
      // (Console.WriteLine, println, print, puts, force-unwrap) from reports.
      result.addCheck(`${spec.name}:${p.name}:${relPath}:${i + 1}`, false, {
        severity,
        file: relPath,
        line: i + 1,
        message: `[${spec.displayName}] ${p.message}${downgradeNote}`,
        suggestion: p.suggestion,
      });
      if (severity === 'info') infoNotes += 1; else issues += 1;
    }
  }
  return { issues, quieted, infoNotes };
}

function collectLanguageFiles(projectRoot, extensions) {
  const files = [];
  const extSet = new Set(extensions.map((e) => e.toLowerCase()));

  const walk = (dir, depth = 0) => {
    if (depth > 10) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (DEFAULT_EXCLUDES.includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && extSet.has(path.extname(entry.name).toLowerCase())) {
        files.push(full);
      }
    }
  };

  walk(projectRoot);
  return files;
}

function isLikelyCommentOrFixture(line, spec) {
  const t = line.trim();
  if (!t) return true;
  // Common comment leaders across the supported languages.
  if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) return true;
  // Python docstring lines (rough heuristic).
  if (spec.name === 'python' && (t.startsWith('"""') || t.startsWith("'''"))) return true;
  return false;
}

module.exports = {
  LANGUAGE_SPECS,
  runLanguageChecks,
  collectLanguageFiles,
};
