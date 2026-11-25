/**
 * Code Quality Module - Enforces coding standards and quality metrics.
 * Catches console.log, debugger, TODO/FIXME, eval, and complexity issues.
 */

const BaseModule = require('./base-module');
const { honoured } = require('../core/inline-markers');
const { deliberateConsoleReason } = require('../core/console-intent');
const { readProjectTexts } = require('../core/caller-index');
const { isPartialTree } = require('../core/tree-coverage');
const { vendoredBundle, asVendoredFinding } = require('../core/vendored');
const { splitLines, joinLines } = require('../core/text-lines');
const { JS_SOURCE_EXTS } = require('../core/source-extensions');
const { isIllustrationPath, HARNESS_DIR_RE } = require('../core/scan-scope');
const { nearestManifest } = require('../core/workspaces');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');

/**
 * True when a (neutralised: strings/comments blanked) line is exactly one
 * `console.log|debug|info(...)` call or `debugger` statement whose parens
 * open and close on this line — the only lines the deterministic fixer may
 * delete without changing what the program does.
 */
function isRemovableStatementLine(neutralisedLine) {
  const t = String(neutralisedLine || '').trim();
  if (/^debugger\s*;?$/.test(t)) return true;
  if (!/^console\.(?:log|debug|info)\s*\(/.test(t) || !/\)\s*;?$/.test(t)) return false;
  let depth = 0;
  const body = t.replace(/;\s*$/, '');
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '(') depth++;
    else if (body[i] === ')') {
      depth--;
      // Closing the console call before the end means more code follows it
      // on this line (`console.log(x) || run()`), which must stay.
      if (depth === 0 && i !== body.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

class CodeQualityModule extends BaseModule {
  constructor() {
    super('codeQuality', 'Code Quality Analysis');
  }

  async run(result, config) {
    this._cfg = config; // read by `_repoView` (a caller may sit in an unread file; src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    const moduleConfig = config.getModuleConfig('codeQuality');
    const thresholds = config.config.thresholds;
    const excludePaths = moduleConfig.excludePaths || [];

    const sourceFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS);

    // Accumulators for grouped findings (file-length, func-length)
    const fileLengthViolations = [];
    const funcLengthViolations = [];
    let scanned = 0;

    for (const file of sourceFiles) {
      const relPath = repoRelative(projectRoot, file);
      const relFwd = relPath.replace(/\\/g, '/');

      // Skip files matching excludePaths patterns
      if (excludePaths.some(pattern => relFwd.startsWith(pattern) || relFwd.includes(`/${pattern}`))) {
        continue;
      }

      scanned += 1;
      const content = fs.readFileSync(file, 'utf-8');
      const lines = content.split(/\r?\n/);
      // Neutralised version for pattern checks — block comments, strings, and
      // regex literals replaced with spaces so the line numbers still line up,
      // but content inside those contexts can't trigger forbidden-pattern hits.
      const neutralisedLines = this._neutraliseContent(content).split(/\r?\n/);

      // Check forbidden patterns
      this._checkForbiddenPatterns(file, relPath, content, lines, neutralisedLines, moduleConfig, result, projectRoot);

      // Check function length — collect violations for grouped summary
      this._collectFunctionLengthViolations(relPath, lines, thresholds.maxFunctionLength, funcLengthViolations);

      // Check file length — collect violations for grouped summary
      if (lines.length > thresholds.maxFileLength && !honoured('quality:file-length-ok', content.includes('quality:file-length-ok'))) {
        fileLengthViolations.push({ file: relPath, lines: lines.length, max: thresholds.maxFileLength });
      }

      // Check for commented-out code blocks
      this._checkCommentedCode(file, relPath, lines, result);

      // Check for unused imports (basic heuristic)
      this._checkUnusedImports(relPath, content, lines, result);
    }

    // Emit grouped file-length finding (one observation, not N identical entries)
    if (fileLengthViolations.length > 0) {
      const worst = fileLengthViolations.sort((a, b) => b.lines - a.lines);
      const examples = worst.slice(0, 5).map(v => `\`${v.file}\` (${v.lines} lines)`).join(', ');
      const tail = worst.length > 5 ? ` and ${worst.length - 5} more` : '';
      result.addCheck('quality:file-length:summary', false, {
        severity: 'warning',
        message: `${worst.length} file(s) exceed ${worst[0].max}-line limit — architectural observation, not a bug. Top offenders: ${examples}${tail}`,
        suggestion: 'Consider splitting large files into smaller focused modules. Add `// quality:file-length-ok` to suppress for intentionally large files.',
        count: worst.length,
      });
    }

    // Emit grouped function-length finding
    if (funcLengthViolations.length > 0) {
      const worst = funcLengthViolations.sort((a, b) => b.length - a.length);
      const examples = worst.slice(0, 5).map(v => `\`${v.name}\` in ${v.file} (${v.length} lines)`).join(', ');
      const tail = worst.length > 5 ? ` and ${worst.length - 5} more` : '';
      result.addCheck('quality:func-length:summary', false, {
        severity: 'warning',
        message: `${worst.length} function(s) exceed ${funcLengthViolations[0].max}-line limit. Top offenders: ${examples}${tail}`,
        suggestion: 'Break long functions into smaller helpers. Add `// quality:func-length-ok` to suppress for intentionally large functions.',
        count: worst.length,
      });
    }

    if (sourceFiles.length === 0) {
      result.addCheck('code-quality-scan', true, { severity: 'info', notApplicable: true, message: 'No source files to check' });
    } else if (scanned === 0) {
      result.addCheck('code-quality-scan', true, { severity: 'info', notApplicable: true, message: `All ${sourceFiles.length} source files are under modules.codeQuality.excludePaths` });
    } else if (Array.isArray(result.checks) && result.checks.length === 0) {
      // Looked and found nothing: say what was looked at, so a clean tree is a pass with evidence (never an empty run).
      result.addCheck('quality:scan', true, {
        severity: 'info',
        evidence: true,
        message: `Inspected ${scanned} source file${scanned === 1 ? '' : 's'}: forbidden patterns, function length, file length, commented-out code, unused imports; none found`,
      });
    }
  }

  /**
   * Neutralise entire file content — replace strings, template literals, regex
   * literals, line comments, and block comments with spaces. Line numbers and
   * character offsets are preserved, so pattern matches against the neutralised
   * version map 1:1 to original line numbers. Handles MULTI-LINE block comments.
   */
  _neutraliseContent(content) {
    // Output is collected as chunks, with the last few characters kept apart for the
    // regex-context lookback: `out += c` then `out.slice(-24)` made V8 flatten the whole
    // concatenation string on every `/`, which is O(n^2) again (found 2026-11-01 by the
    // growth check in tests/code-quality.test.js, 88 ms at 270 KB and 4x per doubling).
    const parts = [];
    let tailBuf = "";
    const emit = (piece) => {
      parts.push(piece);
      tailBuf = (tailBuf + piece).slice(-24);
    };
    let i = 0;
    const n = content.length;
    let state = "code"; // code | str | tpl | regex | lineCmt | blockCmt
    let stringChar = "";
    let tplDepth = 0;

    while (i < n) {
      const c = content[i];
      const next = content[i + 1];

      if (state === "blockCmt") {
        if (c === "*" && next === "/") { state = "code"; emit("  "); i += 2; continue; }
        emit(c === "\n" ? "\n" : " ");
        i++;
        continue;
      }
      if (state === "lineCmt") {
        if (c === "\n") { state = "code"; emit("\n"); i++; continue; }
        emit(" ");
        i++;
        continue;
      }
      if (state === "str") {
        if (c === "\\" && i + 1 < n) { emit("  "); i += 2; continue; }
        if (c === stringChar) { state = "code"; emit(c); i++; continue; }
        if (c === "\n") { state = "code"; emit("\n"); i++; continue; } // unterminated
        emit(" ");
        i++;
        continue;
      }
      if (state === "tpl") {
        if (c === "\\" && i + 1 < n) { emit("  "); i += 2; continue; }
        if (c === "`") { state = "code"; emit(c); i++; continue; }
        if (c === "$" && next === "{") { tplDepth++; emit("  "); i += 2; continue; }
        if (c === "}" && tplDepth > 0) { tplDepth--; emit(" "); i++; continue; }
        if (tplDepth > 0) { emit(c); i++; continue; }
        emit(c === "\n" ? "\n" : " ");
        i++;
        continue;
      }
      if (state === "regex") {
        if (c === "\\" && i + 1 < n) { emit("  "); i += 2; continue; }
        if (c === "/") { state = "code"; emit(c); i++; continue; }
        if (c === "\n") { state = "code"; emit("\n"); i++; continue; }
        emit(" ");
        i++;
        continue;
      }

      // state === "code"
      if (c === "/" && next === "/") { state = "lineCmt"; emit("  "); i += 2; continue; }
      if (c === "/" && next === "*") { state = "blockCmt"; emit("  "); i += 2; continue; }
      if (c === '"' || c === "'") { state = "str"; stringChar = c; emit(c); i++; continue; }
      if (c === "`") { state = "tpl"; tplDepth = 0; emit(c); i++; continue; }
      if (c === "/" && next !== "/" && next !== "*") {
        // Bounded lookback (last ~24 chars), NOT `out.trim()`/`out.replace(...)`
        // on the full accumulated string. TSX/JSX files are dense with `/`
        // (every `<Foo />` and `</Foo>` is one) — re-scanning the whole
        // `out` string on every one of those turns this O(n) traversal into
        // O(n^2), which is exactly what hung the scan on a 257KB TSX file
        // for 9.5+ minutes on a single file (Known Issue #40 root cause,
        // found via the Gluecron.com repro 2026-07-16 — this was never an
        // async hang, so the runner's per-module timeout couldn't catch it;
        // it blocks the synchronous event loop).
        const tail = this._trimEnd(tailBuf);
        const prev = tail.slice(-1);
        const isRegexContext = !prev || /[=(,:;!?&|{[]/.test(prev) ||
          tail.endsWith("return") || tail.endsWith("typeof");
        if (isRegexContext) { state = "regex"; emit(c); i++; continue; }
      }
      emit(c);
      i++;
    }
    return parts.join("");
  }

  /** Strip trailing whitespace from a short bounded string — O(1) vs `.replace(/\s+$/, "")` on a large one. */
  _trimEnd(s) {
    let end = s.length;
    while (end > 0 && /\s/.test(s[end - 1])) end--;
    return s.slice(0, end);
  }

  /**
   * Legacy single-line neutraliser — kept for backward compat in tests.
   * Does NOT handle multi-line block comments; use _neutraliseContent for that.
   */
  _stripContextFromLine(line) {
    let out = "";
    let i = 0;
    const n = line.length;
    let inString = false;
    let stringChar = "";
    let inTemplate = false;
    let templateDepth = 0;
    let inRegex = false;
    let inBlockComment = false;

    while (i < n) {
      const c = line[i];
      const next = line[i + 1];

      if (inBlockComment) {
        if (c === "*" && next === "/") { inBlockComment = false; out += "  "; i += 2; continue; }
        out += " ";
        i++;
        continue;
      }
      if (inString) {
        if (c === "\\" && i + 1 < n) { out += "  "; i += 2; continue; }
        if (c === stringChar) { inString = false; stringChar = ""; out += c; i++; continue; }
        out += " ";
        i++;
        continue;
      }
      if (inTemplate) {
        if (c === "\\" && i + 1 < n) { out += "  "; i += 2; continue; }
        if (c === "`") { inTemplate = false; out += c; i++; continue; }
        if (c === "$" && next === "{") { templateDepth++; out += "  "; i += 2; continue; }
        if (c === "}" && templateDepth > 0) { templateDepth--; out += " "; i++; continue; }
        if (templateDepth > 0) { out += c; i++; continue; }
        out += " ";
        i++;
        continue;
      }
      if (inRegex) {
        if (c === "\\" && i + 1 < n) { out += "  "; i += 2; continue; }
        if (c === "/") { inRegex = false; out += c; i++; continue; }
        out += " ";
        i++;
        continue;
      }

      // Line comment — everything after // is stripped
      if (c === "/" && next === "/") {
        out += " ".repeat(n - i);
        break;
      }
      // Block comment open
      if (c === "/" && next === "*") { inBlockComment = true; out += "  "; i += 2; continue; }
      // String open
      if (c === '"' || c === "'") { inString = true; stringChar = c; out += c; i++; continue; }
      // Template open
      if (c === "`") { inTemplate = true; out += c; i++; continue; }
      // Regex literal: heuristic — preceded by = ( , : ; ! ? & | { [ return
      if (c === "/" && next !== "/" && next !== "*") {
        // Bounded lookback, not a full-string trim/replace — see the
        // identical fix + rationale in _neutraliseContent above.
        const tail = this._trimEnd(out.slice(-24));
        const prev = tail.slice(-1);
        const isRegexContext = !prev || /[=(,:;!?&|{[]/.test(prev) ||
          tail.endsWith("return") || tail.endsWith("typeof");
        if (isRegexContext) { inRegex = true; out += c; i++; continue; }
      }
      out += c;
      i++;
    }
    return out;
  }

  /**
   * Directory names that are, by near-universal convention, NOT library code.
   * A `console.log` here is the file doing its job: a demo printing its own
   * banner, a CLI talking to the user, a test emitting a diagnostic.
   */
  static NON_LIBRARY_DIRS = new Set([
    'example', 'examples', 'demo', 'demos', 'sample', 'samples',
    'bin', 'script', 'scripts', 'cli', 'tool', 'tools',
    'test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'fixture', 'fixtures',
    'doc', 'docs', 'benchmark', 'benchmarks', 'playground', 'sandbox',
  ]);

  /**
   * A dev script named for what it is: the WHOLE file stem is `playground`,
   * `sandbox`, `scratch`, `demo(s)` or `example(s)` (date-fns
   * `pkgs/tz/playground.mjs`: 46 of 47 blocking console.log findings). The
   * directory form (`examples/`, `playground/`) is already judged by
   * `isIllustrationPath`; this applies that SAME definition to the file's own
   * stem. A stem that merely CONTAINS the word (`sandbox-runtime.js`,
   * `demo-mode.js`, `examples.controller.js`) is a module, and anything under
   * a library directory (`lib`, `api`, `http`, `core`, `server`, `service(s)`)
   * stays library code.
   */
  static _isDevScriptName(relFwd) {
    const segs = relFwd.split('/');
    if (segs.slice(0, -1).some((d) => /^(?:lib|api|http|core|server|services?)$/i.test(d))) return false;
    const stem = segs[segs.length - 1].replace(/\.[^.]+$/, '');
    return /^(?:playground|sandbox|scratch|demos?|examples?)$/i.test(stem) && isIllustrationPath(`${stem}/`);
  }

  /**
   * Is this path library code — the thing a consumer imports — as opposed to a
   * demo, CLI, test or script?
   *
   * @param {string} relFwd - repo-relative path, forward slashes
   * @returns {boolean}
   */
  _isLibraryPath(relFwd, projectRoot) {
    // The canonical harness / illustration definitions decide first
    // (Doctrine §4) — they know compound segments a bare-word set never will.
    // apollo-server keeps a release check at
    // `smoke-test/nodenext/src/smoke-test.ts`: `smoke-test` is a test dir
    // to TEST_PATH_RE (`[a-z0-9]+[-_]tests?`) but not to this set, so its
    // "smoke test passed!" line was a blocking error (corpus6, 2026-09-05).
    if (this._isTestPath(relFwd) || isIllustrationPath(relFwd) || HARNESS_DIR_RE.test(relFwd)) return false;
    if (relFwd.split('/').some(seg => CodeQualityModule.NON_LIBRARY_DIRS.has(seg.toLowerCase()))) return false;
    if (CodeQualityModule._isDevScriptName(relFwd)) return false;
    if (!projectRoot) return true;
    const pkg = this._nearestPackage(projectRoot, relFwd);
    return pkg ? this._isPublishedPath(pkg, relFwd) : true;
  }

  /**
   * The package.json that OWNS a file — the nearest one walking up from the
   * file's directory to the project root. In a repo that publishes from its
   * root and also carries a private app in a subdirectory (this repo:
   * `website/`), a file in the app was judged as library code of the root
   * package (#418: 30 blocking findings, all console.log in a Playwright
   * capture script nobody imports). Cached per directory; `{ dir, json }` or
   * null.
   */
  _nearestPackage(projectRoot, relFwd) {
    // One definition (src/core/workspaces.js `nearestManifest`): ENOENT keeps
    // walking up; a malformed manifest still owns the file, reading as an
    // application (no `main` / `files`), which is the safe direction.
    if (!this._pkgCache || this._pkgCache.root !== projectRoot) this._pkgCache = { root: projectRoot, byDir: new Map() };
    return nearestManifest(projectRoot, relFwd, this._pkgCache.byDir);
  }

  /**
   * Is the file inside what its package actually ships? When package.json
   * declares `files`, npm publishes only those paths (plus README/LICENSE/
   * main), so anything outside them cannot be "code a consumer imports". No
   * `files` list means everything not .npmignored ships — treated as
   * published.
   */
  _isPublishedPath(pkg, relFwd) {
    const files = Array.isArray(pkg.json.files) ? pkg.json.files : null;
    if (!files || files.length === 0) return true;
    // A package with a compile step publishes its OUTPUT: hono ships
    // `files: ["dist"]` from `src/`, rails' actioncable ships
    // `app/assets/javascripts/*.js` built from `app/javascript/`. Source
    // outside the list still becomes the shipped artefact, so `files` says
    // nothing about it — measured on the corpus 2026-09-06: honouring the
    // list there silenced 5 console.log errors in hono and 1 in rails.
    if (CodeQualityModule.hasCompileStep(pkg.json)) return true;
    const inPkg = pkg.dir ? relFwd.slice(pkg.dir.length + 1) : relFwd;
    const entries = files.concat(pkg.json.main ? [String(pkg.json.main)] : []);
    return entries.some((raw) => {
      let e = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      const glob = e.search(/[*?[{]/);
      if (glob === 0) {
        // `*.d.ts` publishes top-level files with that suffix; `**` publishes
        // everything; any other leading-glob shape fails toward "published".
        const suffix = e.match(/^\*(\.[A-Za-z0-9.]+)$/);
        if (suffix) return !inPkg.includes('/') && inPkg.endsWith(suffix[1]);
        return true;
      }
      if (glob !== -1) e = e.slice(0, glob).replace(/\/+$/, '');
      return inPkg === e || inPkg.startsWith(e + '/');
    });
  }

  /** Script names under which a package turns source into what it ships. `prepublishOnly` is deliberately absent — by convention it runs checks (this repo: `npm run sync-lib`), not a compiler. */
  static COMPILE_SCRIPTS = new Set(['build', 'compile', 'prepare', 'prepack', 'prepublish']);

  /** Does this package.json declare a step that builds the published artefact from source? */
  static hasCompileStep(json) {
    const scripts = json && json.scripts && typeof json.scripts === 'object' ? json.scripts : null;
    if (!scripts) return false;
    return Object.keys(scripts).some((k) => CodeQualityModule.COMPILE_SCRIPTS.has(k));
  }

  /** `tsdown.config.ts`, `vite.config.mts`, `jest.config.base.js`, `.eslintrc.cjs` — a prefix is required so `src/config.js` (app config, not tool config) stays library code. */
  static CONFIG_BASENAME_RE = /^[\w.-]+\.config(?:\.[\w-]+)*\.[cm]?[jt]sx?$|^\.[\w-]+rc\.[cm]?[jt]s$/i;
  static CLI_BASENAME_RE = /^cli\.[cm]?[jt]sx?$/i;
  /** `logger.js`, `console-logger.service.ts`, `app_logger.ts` — separator-anchored, so `blogger.ts` is not a logger. */
  static LOGGER_BASENAME_RE = /(?:^|[-_.])logger(?:[-_.]|$)/i;

  /**
   * What is this file FOR, when that answers the console question by itself?
   *
   *   'cli'    — a command-line entry point: basename `cli.*`, a node shebang,
   *              a file that reads `process.argv`, or a module that RUNS at
   *              load — a top-level `await` or a top-level `process.exit(`.
   *              A library exports and waits to be called; a file that
   *              launches a browser at column 0 is a script somebody runs
   *              (website/capture-baseline.mjs: 30 console.log warnings,
   *              self-scan 2026-09-13). Its output IS console.
   *   'config' — a build/tool configuration file. Its console.log is the
   *              build talking to the developer running it.
   *   'logger' — a logger implementation. Calling console is its whole job;
   *              it is the sanctioned writer every other file should use.
   *
   * Found on corpus6 (2026-09-05), one blocking error each: nest's
   * `packages/common/services/console-logger.service.ts` (`class
   * ConsoleLogger`), trpc's five `packages/*\/tsdown.config.ts` and
   * `packages/openapi/src/cli.ts` (shebang + `parseArgs(process.argv)`).
   * All three are library PATHS in published packages, so the path-based
   * scope above cannot see them; the file has to be read.
   *
   * @param {string} relFwd - repo-relative path, forward slashes
   * @param {string[]} neutralisedLines - the file with strings/comments blanked,
   *   so a comment saying "class FooLogger" or "process.argv" cannot vote
   * @returns {'cli'|'config'|'logger'|null}
   */
  _fileRole(relFwd, neutralisedLines) {
    const base = path.posix.basename(relFwd);
    if (CodeQualityModule.CLI_BASENAME_RE.test(base)) return 'cli';
    if (CodeQualityModule.CONFIG_BASENAME_RE.test(base)) return 'config';
    if (CodeQualityModule.LOGGER_BASENAME_RE.test(base)) return 'logger';
    if (/^#!.*\bnode\b/.test(neutralisedLines[0] || '')) return 'cli';
    if (neutralisedLines.some(l => /\bclass\s+\w*Logger\b/.test(l))) return 'logger';
    if (neutralisedLines.some(l => /\bprocess\.argv\b/.test(l))) return 'cli';
    if (neutralisedLines.some(l => CodeQualityModule.TOP_LEVEL_RUN_RE.test(l))) return 'cli';
    return null;
  }

  /** A statement at column 0 that only a script has: `await x()`, `const b = await …`, `process.exit(`. */
  static TOP_LEVEL_RUN_RE = /^(?:await\b|(?:const|let|var)\s+[\w$[\]{}, ]+=\s*await\b|process\.exit\s*\()/;

  /**
   * Does this repo publish a package others import? Only then is "no
   * console.log in library code" a rule about someone else's console.
   *
   * Cached per project — this is called once per forbidden-pattern hit.
   *
   * @param {string} projectRoot
   * @returns {boolean}
   */
  _publishesPackage(projectRoot, relFwd) {
    // The NEAREST package.json decides, not the repo root. A file's consumers
    // are the consumers of the package it belongs to, and in any repo with a
    // nested app that is not the root package.
    //
    // GateTest itself: the root package.json publishes (`main`, `bin`), while
    // `website/` is a Next.js app with `"private": true` and no entry point
    // that anything imports. Judged by the root, all 30 console.log lines in
    // `website/capture-baseline.mjs` — an operator script that prints its own
    // progress — were errors, and they were 30 of the 31 findings blocking
    // this repo's own gate. Every monorepo hits this.
    const dir = relFwd ? path.posix.dirname(relFwd.replace(/\\/g, '/')) : '.';
    const cacheKey = `${projectRoot}\u0000${dir}`;
    this._publishesCache = this._publishesCache || new Map();
    if (this._publishesCache.has(cacheKey)) return this._publishesCache.get(cacheKey);

    let value = false;
    // Walk up from the file toward the project root; the first package.json
    // found owns this file.
    const segments = dir === '.' || dir === '' ? [] : dir.split('/');
    for (let i = segments.length; i >= 0; i -= 1) {
      const candidate = path.join(projectRoot, ...segments.slice(0, i), 'package.json');
      let pkg;
      try {
        pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
      } catch { continue; /* no package.json at this level — keep walking up */ }
      value = pkg.private !== true && Boolean(pkg.main || pkg.exports || pkg.module || pkg.bin);
      break;
    }
    this._publishesCache.set(cacheKey, value);
    return value;
  }

  /**
   * Logging that is obviously deliberate — guarded by a verbose/debug flag, so
   * it is off by default and the author clearly meant it.
   *
   * @param {string} rawLine
   * @returns {boolean}
   */
  _isDeliberateLogging(rawLine, deliberate = null) {
    // Structure, not words on the line (src/core/console-intent.js): a call
    // behind a debug/verbose flag the caller or the environment controls, or
    // behind an early-return guard on one; the default branch of a
    // replaceable reporter; a one-string deprecation notice. A thunk, so the
    // file is only read structurally when the answer matters. The word
    // `verbose` (or `process.env.DEBUG`) anywhere on the line used to be
    // enough; that judged `if (verbose)` deliberate however `verbose` was set
    // — `{ verbose = !false } = {}` included (review of #6980) — so the
    // structural proof is now the only one.
    return typeof deliberate === 'function' && Boolean(deliberate());
  }

  /**
   * Severity for one forbidden-pattern hit, or `undefined` to keep the
   * module default (error).
   *
   * Only the `console.*` rule is context-sensitive. `debugger`, `eval`, the
   * Function constructor and `innerHTML =` are defects wherever they appear
   * and stay unconditional errors.
   *
   * Why (neutral-repo audit 2026-08-12): scanning expressjs/express, this rule
   * alone produced 37 of 50 error-severity findings — every one of them a demo
   * in `examples/` printing its own startup banner ('Express started on port
   * 3000'), or a verbose-guarded log, or a test diagnostic. The Bible's rule is
   * "no console.log IN LIBRARY CODE"; the module was dropping that qualifier.
   *
   * The old `excludePaths` default could not have helped a customer: it lists
   * GateTest's own directory names (`src/reporters`, `src/hooks`), so it only
   * ever protected this repo from its own scan.
   *
   * @param {'cli'|'config'|'logger'|null} [fileRole] - from `_fileRole`; a
   *   file whose job is the console gets info even on a library path
   * @returns {string|undefined}
   */
  _severityForForbidden(patternSource, relFwd, rawLine, projectRoot, fileRole = null, deliberate = null, runtime = null) {
    if (!patternSource.includes('console')) return undefined;
    // Non-library path -> INFO, not warning.
    //
    // The rule is "no console.log in LIBRARY code" — code a consumer imports,
    // whose console it pollutes. In a test, an example or a build script,
    // nothing is being violated, and this function has already decided that
    // by the time it gets here. Emitting a *warning* asserts a defect the
    // module itself does not believe in.
    //
    // Measured on axios @81df7a5 (org axios): 79 of its 82 codeQuality
    // warnings were console.log, and ALL 79 were in tests/ (70), sandbox/ (5)
    // and examples/ (4). Zero in lib/. That is 24% of the repo's whole
    // warning volume spent asserting a rule that does not apply there.
    //
    // Info is still disclosed and still counted — it moves out of the warning
    // wall, not out of the report. Library paths are untouched: a published
    // package logging from lib/ is still an error.
    if (!this._isLibraryPath(relFwd, projectRoot)) return 'info';
    // Same reasoning, decided by the FILE rather than the directory: a CLI,
    // a build config or a logger implementation writing to the console is
    // the file doing its job. See `_fileRole`.
    if (fileRole) return 'info';
    // A server's log IS its console (the systemd journal): server-side code
    // that nothing imports from outside is not polluting anyone's console.
    if (runtime === 'server' && !this._publishesPackage(projectRoot, relFwd)) return 'info';
    if (this._isDeliberateLogging(rawLine, deliberate)) return 'warning';
    if (!this._publishesPackage(projectRoot, relFwd)) return 'warning';
    return undefined;
  }

  /**
   * `"use client"` as a directive line in the head of the file: it ships to the
   * browser. One flat multiline regex, bounded to 4000 chars (a nested
   * comment-skipping regex backtracked without limit on zod).
   */
  static hasUseClient(content) {
    // A line that is only the directive, anywhere in the head: a directive
    // placed after an import is invalid, and is what the author meant.
    return /^[ \t]*['"]use client['"][ \t]*;?[ \t]*$/m.test(content.slice(0, 4000));
  }
  /** An import or require of a module that only runs on a server or in a runtime: node built-ins, a web framework, a database client. */
  static SERVER_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](?:node:[\w/]+|(?:fs|fs\/promises)|hono(?:\/[\w-]+)*|express|fastify|koa|bun(?::\w+)?|pg|postgres|mysql2|mongodb|mongoose|@prisma\/client|drizzle-orm(?:\/[\w-]+)*|better-sqlite3|ioredis|@neondatabase\/serverless)['"]/;

  /**
   * Where does this file run, when its own evidence says? Client evidence
   * (`"use client"`, a `components/` or `client/` segment) beats server
   * evidence; server evidence is a server path (`apps/api`, `server`) or an import only a server can make. No evidence: null, and
   * today's severity stands.
   *
   * @returns {'client'|'server'|null}
   */
  _runtimeOf(relFwd, content) {
    const segs = relFwd.toLowerCase().split('/');
    const dirs = segs.slice(0, -1);
    if (CodeQualityModule.hasUseClient(content) || dirs.includes('components') || dirs.includes('client')) return 'client';
    // Code that can run in a browser or renderer (`typeof window`, electron)
    // says nothing about where it runs: no evidence.
    if (/\btypeof\s+(?:window|document)\b|['"]electron['"]/.test(content)) return null;
    if (dirs.includes('server') || dirs.some((d, i) => d === 'api' && dirs[i - 1] === 'apps')) return 'server';
    return CodeQualityModule.SERVER_IMPORT_RE.test(content) ? 'server' : null;
  }

  /**
   * The repo as the console flag proof reads it: every non-test text file
   * (src/core/caller-index.js `readProjectTexts`, fail closed on `blind`),
   * read once per scan root and only when a console call needs it.
   */
  _repoView(projectRoot) {
    if (!projectRoot) return null;
    if (!this._repo || this._repo.root !== projectRoot) {
      let texts = null;
      this._repo = { root: projectRoot, texts: () => (texts || (texts = readProjectTexts(projectRoot, (rel) => this._isTestPath(rel), { incomplete: isPartialTree(this._cfg) }))) };
    }
    return this._repo;
  }

  _checkForbiddenPatterns(absPath, relPath, content, lines, neutralisedLines, moduleConfig, result, projectRoot) {
    const patterns = moduleConfig.forbiddenPatterns || [];
    const relFwd = relPath.replace(/\\/g, '/');
    const fileRole = this._fileRole(relFwd, neutralisedLines);
    const runtime = this._runtimeOf(relFwd, content);
    // Another project's build copied into the repo (src/core/vendored.js):
    // its findings are reported as warnings that say whose code it is.
    const bundle = projectRoot ? vendoredBundle(projectRoot, relFwd, content) : null;
    for (const { pattern, message, safeIf } of patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      for (let i = 0; i < lines.length; i++) {
        // Suppressor: `// code-quality-ok` on the same line or the previous line
        // silences any forbidden-pattern hit on that line.
        const line = lines[i] || '';
        const prevLine = i > 0 ? (lines[i - 1] || '') : '';
        if (honoured('code-quality-ok', /\bcode-quality-ok\b/.test(line) || /\bcode-quality-ok\b/.test(prevLine))) continue;

        // Use the file-level neutralised view — strings, template literals,
        // regex literals, line comments, AND multi-line block comments have
        // been replaced with spaces while preserving line numbers. Prevents
        // false positives on forbidden patterns that appear inside JSDoc
        // blocks or pattern-list string literals in scanner modules.
        const neutralised = neutralisedLines[i] ?? this._stripContextFromLine(lines[i]);
        regex.lastIndex = 0;
        if (regex.test(neutralised)) {
          // Per-pattern proof that this particular occurrence cannot do the
          // thing the rule looks for. Deliberately fed the RAW line, not the
          // neutralised one: neutralising blanks string literals, so the
          // right-hand side a predicate needs to inspect would already be
          // gone and every assignment would look unparseable.
          if (safeIf && safeIf(line, lines, i)) continue;
          const lineNum = i;
          let why = null;
          const intent = {};
          const deliberate = () => {
            regex.lastIndex = 0;
            const at = regex.exec(neutralised);
            why = at ? deliberateConsoleReason(lines, neutralisedLines, i, at.index, { repo: this._repoView(projectRoot), file: absPath, out: intent }) : null;
            return why;
          };
          const severity = this._severityForForbidden(pattern.source, relFwd, line, projectRoot, fileRole, deliberate, runtime);
          const stated = `${message} at line ${i + 1}`;
          result.addCheck(`quality:${message}:${relPath}:${i + 1}`, false, asVendoredFinding({
            file: relPath,
            line: i + 1,
            ...(severity ? { severity } : {}),
            message: `${stated}${why ? ` — deliberate output: ${why}` : ''}${!why && intent.notProven ? ` (not proven off: ${intent.notProven.why}, at line ${intent.notProven.line})` : ''}`,
            // What the finding IS, without the explanation: the registry
            // classifies this, so the reason ("cannot prove it isn't eval",
            // or a receiver/key named `secret`) never changes the class or
            // the defectKey (finding-registry.js normalizeFindings).
            classMessage: stated,
            suggestion: 'Remove or replace this pattern before committing',
            // Only a line that is nothing but one console.log/debug/info
            // statement or `debugger;` may be deleted. eval / new Function /
            // innerHTML lines carry behaviour (audit 2026-10-02: --fix deleted
            // `return eval(...)` and load() silently returned undefined), an
            // unresolved-work note is information, and a multi-line
            // console.log( would leave its arguments behind as a syntax error.
            ...(isRemovableStatementLine(neutralised)
              ? { autoFix: () => this._removeLineFromFile(absPath, lineNum, relPath, message) }
              : {}),
          }, bundle));
        }
      }
    }
  }

  // Variant that pushes into a violations array instead of adding to result directly.
  // Used by run() to emit a single grouped summary instead of N identical findings.
  _collectFunctionLengthViolations(relPath, lines, maxLength, violations) {
    let braceDepth = 0;
    let functionStart = -1;
    let functionName = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        for (const char of line) {
          if (char === '{') braceDepth++;
          if (char === '}') { braceDepth--; if (braceDepth === 0) functionStart = -1; }
        }
        continue;
      }
      const funcMatch = line.match(/(?:function\s+(\w+)|(\w+)\s*(?:=|:)\s*(?:async\s+)?(?:function|\(.*?\)\s*=>))/);
      if (funcMatch && braceDepth === 0) {
        functionName = funcMatch[1] || funcMatch[2] || 'anonymous';
        functionStart = i;
      }
      for (const char of line) {
        if (char === '{') braceDepth++;
        if (char === '}') {
          braceDepth--;
          if (braceDepth === 0 && functionStart >= 0) {
            const length = i - functionStart + 1;
            if (length > maxLength) {
              violations.push({ file: relPath, name: functionName, line: functionStart + 1, length, max: maxLength });
            }
            functionStart = -1;
          }
        }
      }
    }
  }

  _checkFunctionLength(relPath, lines, maxLength, result) {
    let braceDepth = 0;
    let functionStart = -1;
    let functionName = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      // Skip comment lines — "function definition" in a comment is not a function
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        // Still count braces (in non-comment code) but don't set function starts from comments
        for (const char of line) {
          if (char === '{') braceDepth++;
          if (char === '}') {
            braceDepth--;
            if (braceDepth === 0) functionStart = -1;
          }
        }
        continue;
      }

      // Detect function declarations
      const funcMatch = line.match(/(?:function\s+(\w+)|(\w+)\s*(?:=|:)\s*(?:async\s+)?(?:function|\(.*?\)\s*=>))/);
      if (funcMatch && braceDepth === 0) {
        functionName = funcMatch[1] || funcMatch[2] || 'anonymous';
        functionStart = i;
      }

      // Count braces
      for (const char of line) {
        if (char === '{') braceDepth++;
        if (char === '}') {
          braceDepth--;
          if (braceDepth === 0 && functionStart >= 0) {
            const length = i - functionStart + 1;
            if (length > maxLength) {
              result.addCheck(`quality:function-length:${relPath}:${functionName}`, false, {
                file: relPath,
                line: functionStart + 1,
                expected: `<= ${maxLength} lines`,
                actual: `${length} lines`,
                message: `Function "${functionName}" is ${length} lines (max ${maxLength})`,
                suggestion: 'Extract helper functions to reduce complexity',
              });
            }
            functionStart = -1;
          }
        }
      }
    }
  }

  /**
   * Is the run of `//` lines around `start..start+count-1` documentation
   * that quotes code, rather than code that was commented out? A block
   * comment made of prose sentences with a few example lines between them
   * (src/modules/n-plus-one.js:96-107: "Measured on prisma/prisma …", then
   * three `for (…) await client.query(…)` lines it is explaining) is the
   * former: at least as many prose lines as code-shaped lines in the
   * contiguous run. Commented-out code has no prose around it.
   */
  static isProseWithExamples(lines, start, count) {
    const isComment = (i) => i >= 0 && i < lines.length && lines[i].trim().startsWith('//');
    let lo = start;
    while (isComment(lo - 1)) lo -= 1;
    let hi = start + count - 1;
    while (isComment(hi + 1)) hi += 1;
    let prose = 0;
    for (let i = lo; i <= hi; i += 1) {
      if (i >= start && i < start + count) continue;
      const text = lines[i].trim().replace(/^\/\/+\s?/, '');
      const words = text.split(/\s+/).filter(Boolean).length;
      if (words >= 4 && !/[;{}]\s*$/.test(text)) prose += 1;
    }
    return prose >= count;
  }

  _checkCommentedCode(absPath, relPath, lines, result) {
    let commentBlock = 0;
    let commentStart = -1;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') && /\/\/\s*(const|let|var|function|if|for|while|return|import|export|class)\s/.test(trimmed)) {
        if (commentBlock === 0) commentStart = i;
        commentBlock++;
      } else {
        if (commentBlock >= 3 && !CodeQualityModule.isProseWithExamples(lines, commentStart, commentBlock)) {
          const start = commentStart;
          const count = commentBlock;
          result.addCheck(`quality:commented-code:${relPath}:${commentStart + 1}`, false, {
            file: relPath,
            line: commentStart + 1,
            message: `${commentBlock} lines of commented-out code starting at line ${commentStart + 1}`,
            suggestion: 'Remove commented-out code — use version control instead',
            autoFix: () => this._removeLinesFromFile(absPath, start, count, relPath),
          });
        }
        commentBlock = 0;
      }
    }
  }

  _checkUnusedImports(relPath, content, lines, result) {
    // Usage is counted on the MASKED source (src/core/source-strip.js):
    // strings, comments and regex literals blanked, code kept. The naive
    // `/\/\*[\s\S]*?\*\//` stripper this replaces (2026-09-13) blanked from a
    // `/*` INSIDE a regex literal to the next `*/` — in any file that
    // handles comments (src/core/confidence.js, import-graph.js, the
    // auth-bypass and webhook-payload modules) that swallowed the real
    // usage and reported an import that is used on the next screen as
    // unused. A `${name}` inside a template literal is a use too; the
    // mask blanks templates, so those are counted from the raw text.
    const stripped = this._maskedLines(content, relPath.replace(/\\/g, '/')).join('\n');

    const importRegex = /(?:import\s+(?:{([^}]+)}|(\w+))\s+from|const\s+(?:{([^}]+)}|(\w+))\s*=\s*require\()/g;
    let match;

    while ((match = importRegex.exec(stripped)) !== null) {
      const imported = match[1] || match[2] || match[3] || match[4];
      if (!imported) continue;

      const names = imported
        .split(',')
        .map((n) => {
          // Strip TypeScript `type ` keyword prefix inside named imports
          // e.g. `{ type RepoFile }` — the import name is `RepoFile`
          const clean = n.trim().replace(/^type\s+/, '');
          return clean.split(/\s+as\s+/).pop().trim();
        })
        .filter(Boolean);

      for (const name of names) {
        if (!name || name === '*' || !/^\w+$/.test(name)) continue;
        // Count occurrences in stripped content (subtract the import line itself)
        let occurrences = stripped.split(new RegExp(`\\b${name}\\b`)).length - 1;
        if (occurrences <= 1 && new RegExp(`\\$\\{[^}]*\\b${name}\\b[^}]*\\}`).test(content)) occurrences += 1;
        if (occurrences <= 1) {
          // Hygiene, not a defect: an unused import never breaks a build or
          // a user. Warning — `lint` owns the strict form via ESLint.
          // The line of the name inside its own import statement (a
          // multi-line `import {\n a,\n b\n}` points at the name, not the
          // keyword) — the finding had no line at all before.
          const at = match.index + Math.max(0, match[0].search(new RegExp(`\\b${name}\\b`)));
          result.addCheck(`quality:unused-import:${relPath}:${name}`, false, {
            file: relPath,
            line: stripped.slice(0, at).split(/\r?\n/).length,
            severity: 'warning',
            message: `Import "${name}" appears unused`,
            suggestion: `Remove unused import "${name}"`,
          });
        }
      }
    }
  }
  /**
   * Auto-fix: remove a single line from a file (e.g. console.log, debugger).
   * Re-neutralises the file and re-verifies the line still contains real code
   * matching the forbidden pattern — refuses to delete if the hit has moved
   * into a string/comment since the scan (file-edited-between-scan-and-fix).
   */
  _removeLineFromFile(absPath, lineIndex, relPath, patternName) {
    try {
      const content = fs.readFileSync(absPath, 'utf-8');
      const lines = splitLines(content);
      if (lineIndex < 0 || lineIndex >= lines.length) {
        return { fixed: false };
      }
      const neutralisedLines = splitLines(this._neutraliseContent(content));
      const neutralisedLine = neutralisedLines[lineIndex] || '';
      // Safety: if the neutralised view of the line is whitespace-only, the
      // original content is entirely string/comment and must not be deleted.
      if (!neutralisedLine.trim()) {
        return {
          fixed: false,
          description: `Skipped ${relPath}:${lineIndex + 1} — line is inside a string/comment`,
        };
      }
      // The file may have changed since the finding; re-prove the line is a
      // whole removable statement before deleting anything.
      if (!isRemovableStatementLine(neutralisedLine)) {
        return {
          fixed: false,
          description: `Skipped ${relPath}:${lineIndex + 1} — not a single removable statement; fix by hand`,
        };
      }
      lines.splice(lineIndex, 1);
      fs.writeFileSync(absPath, joinLines(lines, content), 'utf-8');
      return {
        fixed: true,
        description: `Removed ${patternName} from ${relPath}:${lineIndex + 1}`,
        filesChanged: [relPath],
      };
    } catch {
      return { fixed: false };
    }
  }

  /**
   * Auto-fix: remove a block of consecutive lines (e.g. commented-out code).
   */
  _removeLinesFromFile(absPath, startIndex, count, relPath) {
    try {
      const content = fs.readFileSync(absPath, 'utf-8');
      const lines = splitLines(content);
      if (startIndex < 0 || startIndex + count > lines.length) {
        return { fixed: false };
      }
      lines.splice(startIndex, count);
      fs.writeFileSync(absPath, joinLines(lines, content), 'utf-8');
      return {
        fixed: true,
        description: `Removed ${count} lines of commented-out code from ${relPath}:${startIndex + 1}`,
        filesChanged: [relPath],
      };
    } catch {
      return { fixed: false };
    }
  }
}

module.exports = CodeQualityModule;
module.exports.isRemovableStatementLine = isRemovableStatementLine;
