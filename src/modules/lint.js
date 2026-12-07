/**
 * Lint Module - Runs linters across the project.
 * Integrates with ESLint, Stylelint, and Markdownlint.
 */

const BaseModule = require('./base-module');
const { splitLines, detectEol } = require('../core/text-lines');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { resolveMemoryRoot, artifactsDisabled } = require('../core/report-paths');
const { stabilizeToolOutput } = require('../core/volatile-text');
const { resolveOfflineEslintBinary, buildOfflineEslintInvocation } = require('../core/cli-eslint-offline');

class LintModule extends BaseModule {
  constructor() {
    super('lint', 'Linting Checks');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    this._eslintOptions = config && config.eslintOptions && typeof config.eslintOptions === 'object' ? config.eslintOptions : {};

    // ESLint flat config (v8+) uses eslint.config.{mjs,js,cjs,ts}.
    // Also search immediate subdirectories (monorepo pattern like website/).
    // Run ESLint from the directory that actually owns the config so v9+ can find it.
    const eslintFlatConfigs = ['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', 'eslint.config.ts'];
    const eslintLegacyConfigs = ['.eslintrc', '.eslintrc.js', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml', '.eslintrc.cjs'];
    const allEslintConfigs = [...eslintFlatConfigs, ...eslintLegacyConfigs];
    const eslintDir =
      (this._hasConfig(projectRoot, allEslintConfigs) || this._hasPackageJsonField(projectRoot, 'eslintConfig'))
        ? projectRoot
        : this._findConfigSubdir(projectRoot, allEslintConfigs);

    if (eslintDir) {
      this._runEslint(eslintDir, result);
    } else {
      // Only complain about missing ESLint config when the project
      // actually has JS/TS source. A Python or Go repo shouldn't be
      // flagged for not having an ESLint config — that would be a
      // gibberish error on every non-JS codebase we scan.
      const jsFiles = this._collectFiles(projectRoot, ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
      if (jsFiles.length > 0) {
        // One note for one fact: no configuration means there was no rule set to judge the JS/TS
        // source against, so it was NOT linted. A missing linter config is setup hygiene, not a
        // defect, so it never blocks (first-run audit 2026-07-23); it was a warning-severity
        // failure before, and the gate outcome is the same: nothing blocks either way.
        this._notChecked(result, 'No ESLint configuration found, so there was no rule set to judge the JS/TS source against — it was not linted. Initialize ESLint: npx eslint --init');
      } else {
        result.addCheck('lint:eslint-not-applicable', true, {
          severity: 'info',
          message: 'No JS/TS source files — ESLint not applicable',
        });
      }
    }

    // Check if Stylelint is available
    const cssFiles = this._collectFiles(projectRoot, ['.css', '.scss', '.less']);
    if (cssFiles.length > 0) {
      const stylelintConfigExists =
        this._hasConfig(projectRoot, ['.stylelintrc', '.stylelintrc.js', '.stylelintrc.json', '.stylelintrc.yml', 'stylelint.config.js', 'stylelint.config.mjs']) ||
        this._hasConfigInSubdirs(projectRoot, ['.stylelintrc', '.stylelintrc.js', '.stylelintrc.json', 'stylelint.config.js', 'stylelint.config.mjs']);
      if (stylelintConfigExists) {
        this._runStylelint(projectRoot, result);
      } else {
        // Downgrade to warning — Tailwind/utility-CSS projects may intentionally skip Stylelint
        result.addCheck('lint:stylelint-config', false, {
          severity: 'warning',
          message: 'CSS files found but no Stylelint configuration',
          suggestion: 'Install and configure Stylelint for CSS quality',
        });
      }
    }

    // Check Markdown files
    const mdFiles = this._collectFiles(projectRoot, ['.md']);
    if (mdFiles.length > 0) {
      for (const file of mdFiles) {
        this._lintMarkdown(file, projectRoot, result);
      }
    }
  }

  _hasConfig(projectRoot, filenames) {
    return filenames.some(f => fs.existsSync(path.join(projectRoot, f)));
  }

  _hasConfigInSubdirs(projectRoot, filenames) {
    return !!this._findConfigSubdir(projectRoot, filenames);
  }

  _findConfigSubdir(projectRoot, filenames) {
    try {
      const entries = fs.readdirSync(projectRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const subdir = path.join(projectRoot, entry.name);
        if (filenames.some(f => fs.existsSync(path.join(subdir, f)))) return subdir;
      }
    } catch { // error-ok — readdir failure is non-fatal
    }
    return null;
  }

  _hasPackageJsonField(projectRoot, field) {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      return !!pkg[field];
    } catch {
      return false;
    }
  }

  // GT-F.309 (KI 252): offline ESLint resolution only (target repo -> parent
  // monorepo -> CLI bundled -> override). Never falls back to `npx`.
  _resolveEslintBin(projectRoot, opts = {}) {
    const merged = { ...(this._eslintOptions || {}), ...opts };
    const local = resolveOfflineEslintBinary({ targetDir: projectRoot, allowBundledFallback: false, platform: merged.platform });
    const hit = local.ok ? local : resolveOfflineEslintBinary({ ...merged, targetDir: path.dirname(projectRoot) });
    if (!hit.ok) return null;
    const win = (merged.platform || process.platform) === 'win32';
    if (hit.isJsEntrypoint) return { file: process.execPath, prefix: [hit.binaryPath], shell: false, source: hit.source, binaryPath: hit.binaryPath };
    return { file: win ? `"${hit.binaryPath}"` : hit.binaryPath, shell: win, source: hit.source, binaryPath: hit.binaryPath };
  }

  /**
   * Top-level directories under `projectRoot` that the default scan treats
   * as out of scope — the repo's own .gitignore plus the built-in
   * build-output name set, ONE definition shared with `_collectFiles`
   * (src/core/gitignore.js `getScanIgnoreMatcher`). Issue #771 GT-14a:
   * `_runEslint` used to hand ESLint the bare directory (`eslintBin . ...`),
   * so a gitignored `dist/bundle.js` full of pre-existing lint errors was
   * scanned and counted toward the gate regardless of what #776 taught
   * `_collectFiles` to skip. Returned as directory-level patterns (not a
   * full file list) so a large repo doesn't blow past the shell's argument
   * length passing every source file individually — each hit here also
   * stops the walk from descending, matching `_collectFiles`'s own pruning.
   */
  _ignoredDirPatterns(projectRoot) {
    const { getScanIgnoreMatcher, includeIgnoredFiles } = require('../core/gitignore');
    const { WALK_EXCLUDES: defaultExcludes } = require('../core/walk-excludes');
    // Hard excludes (node_modules, .git, dist, build, ...) apply
    // unconditionally, same as `_collectFiles`; the gitignore/build-output
    // matcher is the part `--include-ignored` opts back into.
    const matcher = includeIgnoredFiles() ? null : getScanIgnoreMatcher(projectRoot);
    const patterns = [];
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        const rel = repoRelative(projectRoot, full);
        if (defaultExcludes.includes(entry.name) || (matcher && matcher(rel, true))) {
          patterns.push(rel.replace(/\\/g, '/'));
          continue; // out of scope — do not descend, everything under it is too
        }
        walk(full);
      }
    };
    walk(projectRoot);
    return patterns;
  }

  /**
   * ESLint's `--cache` argv elements for this run: the cache file under the
   * artifact root, or none at all when artifacts are off (a cold lint, never
   * a write into the checkout). `quote` wraps the path for the Windows
   * cmd.exe shim (see _runEslint); the default leaves it as one argument.
   */
  _eslintCacheFlags(projectRoot, quote = (s) => s) {
    if (artifactsDisabled()) return [];
    const cacheLocation = path.join(resolveMemoryRoot(projectRoot), '.eslintcache');
    try { fs.mkdirSync(path.dirname(cacheLocation), { recursive: true }); } catch { /* error-ok — best-effort — eslint still runs without a cache dir */ }
    // `content` hashes the file instead of comparing mtime and size: a same-size
    // edit inside one timestamp tick (an `i++` -> `i--` rewrite on a fast disk)
    // otherwise reuses the stale clean verdict. ESLint < 7.21 does not know the
    // flag; _runEslint retries once without it (see _withoutCacheStrategy).
    return ['--cache', '--cache-strategy', 'content', '--cache-location', quote(cacheLocation)];
  }

  // The same argv with `--cache-strategy <x>` removed, for an ESLint that
  // rejected the option; the cache itself stays on.
  _withoutCacheStrategy(args) {
    const i = args.indexOf('--cache-strategy');
    return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
  }

  _runEslint(projectRoot, result, opts = {}) {
    const eslintBin = this._resolveEslintBin(projectRoot, opts);
    if (!eslintBin) {
      result.addCheck('lint:eslint', false, {
        severity: 'info',
        notChecked: true,
        message: 'ESLint not checked: no offline eslint binary available (eslint_unavailable_offline)',
        suggestion: 'Install eslint in the project (npm install) or run with a GateTest build that bundles eslint.',
      });
      return;
    }
    const ignoredDirs = this._ignoredDirPatterns(projectRoot);
    let command = eslintBin.file;
    let argv;
    let execOpts = { cwd: projectRoot, timeout: 180000, shell: eslintBin.shell };
    if (eslintBin.binaryPath) {
      const cacheLocation = artifactsDisabled() ? undefined : path.join(resolveMemoryRoot(projectRoot), '.eslintcache');
      if (cacheLocation) {
        try { fs.mkdirSync(path.dirname(cacheLocation), { recursive: true }); } catch (err) { void err; }
      }
      const hasConfigFile = this._hasConfig(projectRoot, ['eslint.config.mjs', 'eslint.config.js', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.js', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml', '.eslintrc.cjs']);
      const pkgJsonConfig = !hasConfigFile && this._hasPackageJsonField(projectRoot, 'eslintConfig');
      let realBinDir = path.dirname(eslintBin.binaryPath);
      try { realBinDir = path.dirname(fs.realpathSync(eslintBin.binaryPath)); } catch (err) { void err; }
      const inv = buildOfflineEslintInvocation(projectRoot, ['.'], {
        ...(this._eslintOptions || {}),
        ...opts,
        allowBundledFallback: eslintBin.source === 'cli_bundled',
        overridePath: eslintBin.binaryPath,
        allowedRoots: [projectRoot, path.dirname(projectRoot), realBinDir],
        ignorePatterns: ignoredDirs.map((rel) => `${rel}/**`),
        ...(cacheLocation ? { cacheLocation } : {}),
        ...(pkgJsonConfig ? { configMode: 'legacy' } : {}),
      });
      if (!inv.ok) {
        const message = inv.detail ? `ESLint not checked: ${inv.reason} (${inv.detail})` : `ESLint not checked: ${inv.reason}`;
        const suggestion = inv.reason === 'eslint_major_version_mismatch'
          ? 'Install project dependencies (npm install) so GateTest runs the project\'s pinned ESLint version.'
          : undefined;
        result.addCheck('lint:eslint', false, { severity: 'info', notChecked: true, message, ...(suggestion ? { suggestion } : {}) });
        return;
      }
      command = inv.command;
      argv = pkgJsonConfig ? inv.args.filter((a) => a !== '--no-eslintrc') : inv.args;
      execOpts = { cwd: inv.cwd, timeout: 180000, shell: inv.shell, env: inv.env };
    } else {
      const q = (s) => (eslintBin.shell ? `"${s}"` : s);
      const cacheFlags = this._eslintCacheFlags(projectRoot, q);
      const ignoreFlags = ignoredDirs.flatMap((rel) => ['--ignore-pattern', q(`${rel}/**`)]);
      argv = [...(eslintBin.prefix || []), '.', '--format', 'json', ...cacheFlags, ...ignoreFlags];
    }
    let ran = this._execFile(command, argv, execOpts);
    // ESLint < 7.21 rejects --cache-strategy ("Invalid option"): retry once without it; the retry's result is still reported below, never swallowed.
    if (ran.exitCode !== 0 && !ran.timedOut && argv.includes('--cache-strategy')
      && /cache-strategy/.test(`${ran.stderr || ''}${ran.stdout || ''}`)) {
      ran = this._execFile(command, this._withoutCacheStrategy(argv), execOpts);
    }
    const { exitCode, stdout, stderr, timedOut } = ran;

    if (timedOut) {
      // Do NOT call this a crash — it isn't one. A timeout on a large
      // project is an actionable, honest signal; "ESLint crashed" with
      // blank stderr is not. (Self-scan 2026-07-15: this exact path
      // blocked our own gate with zero diagnostic value.)
      result.addCheck('lint:eslint', false, {
        message: 'ESLint timed out after 180s — the project is larger than the default budget covers',
        suggestion: 'Re-run after the cache warms (subsequent scans reuse .gatetest/.eslintcache), or scope CI runs with --diff to lint only changed files',
        severity: 'warning',
      });
      return;
    }

    let errorCount = 0;
    let warningCount = 0;
    let located = [];
    try {
      const results = JSON.parse(stdout);
      for (const fileResult of results) {
        errorCount += fileResult.errorCount;
        warningCount += fileResult.warningCount;
        located = located.concat(this._eslintLocatedErrors(fileResult, projectRoot));
      }
    } catch {
      // ESLint exited non-zero AND we couldn't parse JSON, and it wasn't
      // our timeout — a real config error or crash. stdout is included
      // too: many fatal ESLint errors (bad config, plugin resolution
      // failures) print to stdout, not stderr, and the old message only
      // ever showed stderr — which is exactly why this was silently blank.
      if (exitCode !== 0) {
        // The child's own words carry its process id, temp dirs and the
        // checkout path — volatile tokens that would make this finding
        // different on every run of the same tree (src/core/volatile-text.js).
        const diagnostic = stabilizeToolOutput(stderr || stdout || '', { projectRoot }).slice(0, 300).trim() || '(no output captured)';
        // Warning, not error — same reasoning as the timeout branch above.
        // A crash means we could not lint, which is not the same as finding a
        // defect, and we must never block a customer's build on our own
        // inability to run a tool.
        //
        // Why (neutral-repo audit 2026-08-12): scanning expressjs/express, the
        // fallback `npx eslint` (v9) could not read that repo's legacy
        // .eslintrc.yml, so it exited 2 — and GateTest reported the customer's
        // code as failing. Express's own pinned ESLint passes cleanly. Our
        // tool-version mismatch is our problem to report, not theirs to fix.
        // Never a pass: ESLint did not run, so say so (Doctrine 1). notChecked
        // puts the reason on the summary's "Not checked:" line.
        result.addCheck('lint:eslint', false, {
          severity: 'info',
          notChecked: true,
          message: `ESLint could not run (exit ${exitCode}): ${diagnostic}; not checked`,
          suggestion: 'Run "npx eslint ." manually to diagnose. If this project pins its own ESLint, install dependencies before scanning so GateTest uses it instead of the fallback.',
        });
        return;
      }
    }

    if (errorCount === 0) {
      result.addCheck('lint:eslint', true, {
        message: warningCount > 0
          ? `ESLint passed (0 errors, ${warningCount} warning(s) — non-blocking)`
          : 'ESLint passed with zero issues',
      });
    } else {
      this._reportEslintErrors(result, projectRoot, { errorCount, located });
    }
  }

  /**
   * The error-severity messages ESLint attached to one file, each with the
   * file, line, column and rule ESLint printed. Until 2026-10-31 only the
   * counts were read, so a blocking "ESLint: 1 error(s)" carried no file,
   * line or rule: nothing to fix and nothing to ignore.
   */
  _eslintLocatedErrors(fileResult, projectRoot) {
    if (!fileResult || !Array.isArray(fileResult.messages) || typeof fileResult.filePath !== 'string') return [];
    // ESLint prints real paths; a project root reached through a symlink
    // (macOS /var -> /private/var) must be compared as a real path too, or the
    // relative path climbs out of the project and the finding is scoped away.
    const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    let file = path.relative(projectRoot, fileResult.filePath);
    if (file.startsWith('..')) file = path.relative(real(projectRoot), real(fileResult.filePath));
    file = file.split(path.sep).join('/');
    return fileResult.messages
      .filter((m) => m && m.severity === 2)
      .map((m) => ({
        file,
        line: Number.isInteger(m.line) ? m.line : undefined,
        column: Number.isInteger(m.column) ? m.column : undefined,
        rule: m.ruleId || (m.fatal ? 'parse-error' : 'unknown'),
        text: String(m.message || '').slice(0, 200),
      }));
  }

  /**
   * One check per file with errors, each located. When ESLint reported an
   * error count but no message could be located, the count is NOT a finding
   * anyone can act on: it is reported as not checked (a warning that says
   * so), never as an unlocated blocker (Doctrine 1 and 6).
   */
  _reportEslintErrors(result, projectRoot, { errorCount, located }) {
    // Every error is either located (a finding) or counted here as not
    // checked; none is dropped. ESLint can report more errors than it
    // attached messages for (a count of 5 with 1 message).
    const unlocated = Math.max(0, errorCount - located.length);
    if (unlocated > 0) {
      result.addCheck('lint:eslint', false, {
        severity: 'warning',
        message: located.length === 0
          ? `NOT CHECKED: ESLint reported ${errorCount} error(s) but gave no file, line or rule for them, so none can be acted on`
          : `NOT CHECKED: ${unlocated} ESLint error(s) had no location (${located.length} of ${errorCount} are reported with file and line)`,
        suggestion: 'Run "npx eslint ." in the project to see them',
      });
    }
    if (located.length === 0) return;
    const byFile = new Map();
    for (const e of located) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    let first = true;
    for (const [file, errs] of byFile) {
      const head = errs[0];
      const more = errs.length > 1 ? ` (+${errs.length - 1} more in this file)` : '';
      result.addCheck('lint:eslint', false, {
        file,
        line: head.line,
        column: head.column,
        message: `ESLint ${head.rule}: ${head.text}${more}`,
        details: errs.map((e) => `${e.line || '?'}:${e.column || '?'} ${e.rule} ${e.text}`),
        suggestion: 'Run "npx eslint . --fix" to auto-fix, then manually resolve remaining issues',
        ...(first ? { autoFix: () => this._eslintAutoFix(projectRoot) } : {}),
      });
      first = false;
    }
  }

  _eslintAutoFix(projectRoot) {
    const eslintBin = this._resolveEslintBin(projectRoot);
    if (!eslintBin) return { fixed: false, description: 'ESLint auto-fix skipped: no offline eslint binary available', filesChanged: [] };
    const fix = this._execFile(eslintBin.file, [...(eslintBin.prefix || []), '.', '--fix'], { cwd: projectRoot, timeout: 120000, shell: eslintBin.shell, env: { ...process.env, npm_config_offline: 'true' } });
    return {
      fixed: fix.exitCode === 0,
      description: fix.exitCode === 0
        ? 'ESLint auto-fixed all issues'
        : 'ESLint --fix applied partial fixes (some issues remain)',
      filesChanged: [],
    };
  }

  _runStylelint(projectRoot, result) {
    const { exitCode } = this._exec(
      'npx stylelint "**/*.{css,scss,less}" --formatter json 2>/dev/null',
      { cwd: projectRoot, timeout: 60000 }
    );

    if (exitCode === 0) {
      result.addCheck('lint:stylelint', true);
    } else {
      result.addCheck('lint:stylelint', false, {
        message: 'Stylelint found issues',
        suggestion: 'Run "npx stylelint --fix" to auto-fix',
        autoFix: () => {
          const fix = this._exec('npx stylelint "**/*.{css,scss,less}" --fix 2>/dev/null', { cwd: projectRoot, timeout: 60000 });
          return {
            fixed: fix.exitCode === 0,
            description: 'Stylelint auto-fixed CSS issues',
            filesChanged: [],
          };
        },
      });
    }
  }

  _lintMarkdown(file, projectRoot, result) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');
    const issues = [];

    // Split on \r?\n, not bare \n — a CRLF-encoded file would otherwise leave
    // a trailing \r on every line, which trimEnd() below strips too, making
    // every single line look like it has trailing whitespace (same root
    // cause fixed in env-integrity.js — see KI #48).
    const lines = content.split(/\r\n|\r|\n/);
    for (let i = 0; i < lines.length; i++) {
      // Check for trailing whitespace
      if (lines[i] !== lines[i].trimEnd() && !lines[i].endsWith('  ')) {
        issues.push({ line: i + 1, message: 'Trailing whitespace' });
      }
      // Check for multiple consecutive blank lines
      if (i > 0 && lines[i].trim() === '' && lines[i - 1].trim() === '' &&
          i > 1 && lines[i - 2].trim() === '') {
        issues.push({ line: i + 1, message: 'Multiple consecutive blank lines' });
      }
    }

    if (issues.length > 0) {
      result.addCheck(`lint:markdown:${relPath}`, false, {
        // Markdown whitespace nits (trailing spaces, extra blank lines) are
        // cosmetic and auto-fixable — INFO, never error/warning. A code gate
        // must not bury real findings under hundreds of prose-style notes
        // (375 on our own repo). The autoFix still cleans them on request.
        severity: 'info',
        file: relPath,
        message: `${issues.length} markdown issue(s)`,
        details: issues.slice(0, 5),
        autoFix: () => {
          try {
            const raw = fs.readFileSync(file, 'utf-8');
            // Keep the file's own line endings: trimEnd() strips a CRLF
            // file's `\r` and a '\n' join would rewrite every ending (KI #77).
            const eol = detectEol(raw);
            let fixed = splitLines(raw).map(l => l.trimEnd()).join(eol);
            // Remove triple+ blank lines
            fixed = fixed.replace(/(?:\r?\n){3,}/g, eol + eol);
            fs.writeFileSync(file, fixed, 'utf-8');
            return { fixed: true, description: `Fixed markdown whitespace in ${relPath}`, filesChanged: [relPath] };
          } catch { return { fixed: false }; }
        },
      });
    } else {
      result.addCheck(`lint:markdown:${relPath}`, true);
    }
  }
}

module.exports = LintModule;
