/**
 * Base Module - Abstract base class for all GateTest test modules.
 */

// "Is this a test path" has ONE definition, src/core/test-paths.js; this
// class exposes it to every module as `_isTestPath` and `TEST_PATH_RE`.
const { TEST_PATH_RE, isTestPath, harnessRootDirs } = require('../core/test-paths');
const { maskSource } = require('../core/source-strip');
const { repoRelative } = require('../core/repo-path');
const { failureDetails } = require('../core/diagnostic'); const { reasonParts } = require('../core/not-checked');
const { isGateTestOutputFile, configuredReportDirRel } = require('../core/report-paths');
// Hosted mode (GT-3.7): the one definition of "never execute anything from the scanned repo".
const { isHosted, assertHostedExec, isAllowedHostedExec, hostedGitEnv } = require('../core/hosted-mode');
// Tree coverage: the one definition of "this run was given a partial tree" (src/core/tree-coverage.js).
const { isPartialTree, partialTreeCounts, presentButUnread } = require('../core/tree-coverage');

// Per result: which absence checks were already reported as not checked (one note per `what`).
const ABSENCE_NOTED = new WeakMap();

// Shared by `_exec` and `_execFile` so the two return exactly the same shape.
function execOptions(options) {
  return {
    encoding: 'utf-8',
    timeout: options.timeout || 60000,
    cwd: options.cwd || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: options.maxBuffer || 10 * 1024 * 1024,
    ...(options.env ? { env: options.env } : {}),
  };
}

function execSuccess(stdout) {
  return { stdout, stderr: '', exitCode: 0, signal: null, timedOut: false };
}

/**
 * A hosted scan's git call the guard refuses (an argument it will not pass,
 * e.g. a repo file named `a::b.js`) answers like a failed git command, never a
 * thrown error: git refusing is "no answer", which every caller already
 * handles. 2026-10-26, review of PR 7131: the throw escaped secretRotation and
 * flipped a hosted gate to BLOCKED on a file name. Anything other than git
 * still throws (a hosted scan must never run it, and a "failed" tsc would read
 * as compile errors).
 */
function refusedGit(isGit, check) {
  if (!isGit || check()) return null;
  return { stdout: '', stderr: 'not checked: refused by the hosted-scan guard (src/core/hosted-mode.js)', exitCode: 1, signal: null, timedOut: false, refused: true };
}

function execFailure(err) {
  // execSync/execFileSync kill the child on timeout: status is null, signal is
  // SIGTERM, code is ETIMEDOUT. Without surfacing this, callers can't
  // tell "the tool crashed" from "we killed it after our own timeout" —
  // and the two need very different messages (see lint.js self-scan
  // 2026-07-15: a real ESLint timeout on a large Next.js app was
  // reported to the user as "ESLint crashed. stderr: " with zero
  // diagnostic value).
  return {
    stdout: err.stdout || '',
    stderr: err.stderr || '',
    exitCode: err.status || 1,
    signal: err.signal || null,
    timedOut: err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM',
    // The tool itself could not run (ENOENT: binary missing; EACCES…) —
    // `exitCode` above is a synthetic 1 in that case, indistinguishable
    // from a real "answered no" exit 1 without this. A caller that
    // treats exit 1 as a verdict (git ls-files: "not tracked") must
    // check it, or a missing git turns into a silent false negative.
    spawnError: err.status == null && !err.signal && typeof err.code === 'string' ? err.code : null,
  };
}

class BaseModule {
  constructor(name, description) {
    this.name = name;
    this.description = description;
  }

  /**
   * Is this a hosted scan (our box, the customer's repository)? The runner sets
   * `this.hosted` on every module; `config._runnerOptions.hosted` is the same
   * answer for a module called with a hand-built config. One definition:
   * src/core/hosted-mode.js. In hosted mode a module must not execute anything
   * the scanned repository controls — skip that part and say "not checked".
   */
  _isHosted(config) {
    return this.hosted === true || isHosted(config);
  }

  /**
   * Options for src/core/guarded-fetch.js: whether this module may fetch a private address.
   * Only a run the runner explicitly marked NOT hosted (`hosted === false`, the CLI on the
   * operator's own machine) may. A hosted run, and a module whose runner never said (undefined),
   * are guarded: the safe answer is the default.
   */
  _egress() {
    return { allowPrivateNetwork: this.hosted === false };
  }

  /**
   * Record `<module>:not-checked` — three-state reporting (Doctrine #1:
   * clean / found / NOT CHECKED, and the third must be printed). Use this
   * when the module has NO way to look at all on this scan — e.g. a
   * file-walking module (webHeaders, tlsSecurity, cookieSecurity,
   * accessibility, seo, links) invoked on a URL-only hosted scan with no
   * `config.projectRoot` and no usable `config.livePage` — as opposed to a
   * module that legitimately walked the project and found nothing
   * applicable (that stays a `passed: true` info check; see each module's
   * own `:no-files`/`:files` check for that path).
   *
   * `passed: false` (not `true`) is deliberate here: a silent `true` risks
   * being read as "checked, nothing found" by anything that just counts
   * passes. `notChecked: true` is the flag every caller (Health Score,
   * result cards, JSON/markdown exports) keys on to pull this out of the
   * pass/fail denominator and surface it as its own bucket instead.
   *
   * @param {TestResult} result
   * @param {string|{kind:string, reason:string}} reason plain English, with the structured
   *   kind of it (lib/not-checked-kinds.json; src/core/not-checked.js)
   * @param {*} [err] — the caught error, if any: its raw text goes in the check's `diagnostic`,
   *   never in `reason` (src/core/diagnostic.js)
   */
  _notChecked(result, reason, err) {
    const { kind, reason: text } = reasonParts(reason);
    result.addCheck(`${this.name}:not-checked`, false, failureDetails(text, err, {
      severity: 'info', notChecked: true, ...(kind ? { reasonKind: kind } : {}),
    }));
  }

  /**
   * Assert that something is ABSENT ("no .gitignore", "not in .env.example",
   * "no route handler", "no sitemap", "link target does not exist").
   *
   * On a complete tree this is exactly `result.addCheck(name, false, details)`.
   * On a tree declared incomplete (hosted scan over a capped file read,
   * src/core/tree-coverage.js) absence cannot be concluded: the thing may be in
   * a file that was never fetched. The finding is NOT filed; instead ONE
   * "not checked" note per `what` names the count ("200 of 6101 files read").
   * Never a pass, never an error.
   *
   * @param {TestResult} result
   * @param {object} config the module config (`run(result, config)`)
   * @param {string} name the check name used on a complete tree
   * @param {object} details the check details used on a complete tree
   * @param {string} what short label of the absence kind, e.g. "missing-from-example"
   * @param {string[]} [expects] repo-relative paths whose absence from the workspace is the finding.
   *   When the loader's tree lists one of them it exists in the repository and was only not read
   *   (a hosted loader drops lockfiles, bundles and source maps even on a complete read): the
   *   finding is NOT CHECKED, never filed.
   * @returns {boolean} true when the absence finding was filed (complete tree)
   */
  _absence(result, config, name, details, what, expects) {
    const unread = presentButUnread(config, expects);
    const partial = isPartialTree(config);
    if (!partial && unread.length === 0) {
      result.addCheck(name, false, details);
      return true;
    }
    const noted = ABSENCE_NOTED.get(result) || new Set();
    ABSENCE_NOTED.set(result, noted);
    if (noted.has(what)) return false;
    noted.add(what);
    const why = partial
      ? `${partialTreeCounts(config)}, so a missing file, entry or route cannot be concluded from this tree`
      : `${unread.join(', ')} is in the repository but was not read by this scan, so it cannot be called missing`;
    result.addCheck(`${this.name}:not-checked:${what}`, false, {
      severity: 'info',
      notChecked: true, reasonKind: partial ? 'partial-tree' : 'file-not-read',
      message: `${what} NOT checked: ${why}`,
    });
    return false;
  }

  /**
   * One definition (Doctrine §4) of "is this a URL-only / hosted-web scan,
   * as opposed to a repo checkout with a real (if momentarily empty)
   * `projectRoot`?" `GateTestConfig` always defaults `projectRoot` to
   * something truthy (the given root, or `process.cwd()` — src/core/config.js),
   * so a file-walking module cannot tell "URL-only scan" from "empty repo"
   * by `projectRoot` alone. The web-scan route sets `targetUrl`/`webUrl` on
   * the config for exactly this reason (see stream/route.ts); a caller
   * that built a bare config object for a live scan without going through
   * `GateTestConfig` (unit tests, the non-streaming route) may also simply
   * leave `projectRoot` unset — both count.
   *
   * @param {GateTestConfig|object} config
   * @returns {boolean}
   */
  _isUrlOnlyScan(config) {
    if (!config) return false;
    if (!config.projectRoot) return true;
    // `targetUrl`/`webUrl` are written through `GateTestConfig#set()`,
    // which nests them under `config.config.targetUrl` — `config.get()` is
    // the only reader that sees them on a real config instance (KI: this
    // is why `website/app/api/web/scan/route.ts` guards `config.set` at
    // all — src/core/config.js's own comment on `set()`). A bare test
    // object with no `.get()` gets the direct property instead, matching
    // the fallback several wp-* modules already use for the same field.
    const read = (key) => (typeof config.get === 'function' ? config.get(key) : config[key]);
    return Boolean(read('targetUrl') || read('webUrl'));
  }

  /**
   * One definition (Doctrine §4) of "which live site is this run pointed at?"
   * for the WordPress probes. The hosted routes write `targetUrl` / `wpUrl`
   * through `GateTestConfig#set()`, which nests them under `config.config`, so
   * `config.targetUrl` is `undefined` on a real instance and only `get()` sees
   * them. Before this reader existed every wp-* probe read the bare property,
   * so a hosted WordPress scan reported nine probes "no URL provided" and ran
   * the tenth (wpExposedFiles) against an empty temp directory and passed it.
   * A bare test object with no `.get()` still works through the property.
   *
   * @param {GateTestConfig|object} config
   * @returns {string|undefined}
   */
  _liveTargetUrl(config) {
    if (!config) return undefined;
    const read = (key) => (typeof config.get === 'function' ? config.get(key) : undefined) || config[key];
    return read('targetUrl') || read('wpUrl') || undefined;
  }

  /**
   * Issue #768 item 3: is the live page a JSON API response rather than an
   * HTML document? `seo`, `accessibility`, `links` and the crawl-based
   * modules (`liveCrawler`, `interactiveElements`) all assume a DOM — a
   * JSON body has no `<h1>`, no `<title>`, no `<a href>` — and running them
   * against a JSON API host is not a conservative pass, it's a false
   * positive (api.alecrae.com was graded F largely on missing SEO/H1/meta
   * that make no sense off a JSON body). One definition, computed once in
   * `website/app/lib/live-scan-config.js#fetchLivePage` (`livePage.isJson`)
   * and read here so every HTML-only module agrees with the others on the
   * same page — header/TLS/cookie/CORS checks are content-type agnostic
   * and do NOT use this guard.
   *
   * @param {GateTestConfig|object} config
   * @returns {boolean}
   */
  _isJsonApiHost(config) {
    return Boolean(config && config.livePage && config.livePage.isJson === true);
  }

  /**
   * One definition (Doctrine §4) of "did a prior module in this run already
   * produce a result?" — `config._allResults` is the runner's array of
   * completed TestResult instances for every module that ran before this
   * one (GateTestRunner._runModule). Sequential suite order
   * (src/core/config.js) puts `liveCrawler` before `links` and before the
   * page-level modules for exactly this reason (#681 item 4, #815).
   *
   * @param {GateTestConfig|object} config
   * @param {string} moduleName
   * @returns {import('../core/runner').TestResult|null}
   */
  _priorResult(config, moduleName) {
    const all = config && config._allResults;
    if (!Array.isArray(all)) return null;
    return all.find((r) => r && r.module === moduleName) || null;
  }

  /**
   * The pages the crawl handed to the page-level modules (#815,
   * `LiveCrawlerModule#_retainPagesForChecks` — the one page store), each
   * in `config.livePage`'s shape, or null when no crawl result carries any
   * (the hosted scan, a bare `--crawl`, a parallel run where the crawl has
   * not finished): the caller then audits `config.livePage` alone.
   *
   * @param {GateTestConfig|object} config
   * @returns {Array<{ url: string, status: number, headers: unknown, html: string, isJson: boolean }>|null}
   */
  _crawledPages(config) {
    const crawl = this._priorResult(config, 'liveCrawler');
    const pages = crawl && Array.isArray(crawl.crawledPages) ? crawl.crawledPages : null;
    return pages && pages.length > 0 ? pages : null;
  }

  /**
   * Audit every crawled page with the code path the single-page live scan
   * uses, and record each distinct finding ONCE (#815). `audit(page, sink)`
   * records checks against `sink` exactly as it would against a
   * TestResult; failing checks are then folded by rule — the check name
   * with the page URL stripped, the same `ruleKeyOf` the finding registry
   * uses — and message. A finding on one page keeps that page's check name
   * and URL as `file`; the same finding on several pages becomes one check
   * named by its rule, `file` the first page, `pages` all of them, the
   * message saying how many. A passing check is one page's pass, not the
   * site's, and is not recorded. Returns the distinct-finding count for the
   * caller's summary line.
   *
   * @param {Array<{ url: string }>} pages
   * @param {TestResult} result
   * @param {(page: object, sink: { addCheck: Function }) => void} audit
   * @returns {number}
   */
  _foldLivePages(pages, result, audit) {
    const { ruleKeyOf } = require('../core/finding-registry');
    const groups = new Map();
    for (const page of pages) {
      const sink = { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, details }); } };
      audit(page, sink);
      for (const c of sink.checks) {
        if (c.passed) continue;
        const rule = ruleKeyOf(c.name, page.url);
        const key = `${rule}\u0000${c.details.message || ''}`;
        let group = groups.get(key);
        if (!group) {
          group = { name: c.name, rule, details: c.details, pages: [] };
          groups.set(key, group);
        }
        if (!group.pages.includes(page.url)) group.pages.push(page.url);
      }
    }
    for (const g of groups.values()) {
      const n = g.pages.length;
      result.addCheck(n === 1 ? g.name : g.rule, false, {
        ...g.details,
        file: g.pages[0],
        pages: g.pages,
        message: n === 1
          ? g.details.message
          : `${g.details.message} — on ${n} of ${pages.length} crawled pages`,
      });
    }
    return groups.size;
  }

  /**
   * Run the module's checks.
   * @param {TestResult} result - The result object to record checks against.
   * @param {GateTestConfig} config - The GateTest configuration.
   */
  async run(_result, _config) {
    throw new Error(`Module "${this.name}" must implement run()`);
  }

  /**
   * Collect files matching patterns from project root.
   *
   * Incremental-scan mode: when the runner sets
   * `this._incrementalContext = { changedFilesAbs: Set<string> }` on
   * the module instance (only on PRs / `--diff`), the returned file list
   * is intersected with that set. Modules don't need to know — they get
   * a shorter list and run proportionally faster. Per-PR scans drop from
   * ~30s (full sweep, parallel) to ~3-10s (touched files only).
   *
   * Modules that need to run on EVERY scan regardless of diff (e.g. a
   * config-level checker that reads `package.json`) can opt out by
   * setting `this._respectsIncremental = false` in their constructor.
   */
  _collectFiles(projectRoot, patterns, excludes = [], { agentFiles = false } = {}) {
    this._testRoot = projectRoot;
    const fs = require('fs');
    const path = require('path');
    const files = [];

    const { WALK_EXCLUDES: defaultExcludes, SECRET_SCAN_INCLUDES, isSourceNamedDir } = require('../core/walk-excludes');
    const allExcludes = [...defaultExcludes, ...excludes];

    // Issue #767: a repo's .gitignore (root + nested) plus a built-in
    // build-output name set are out of scope for a default scan — 300 of
    // 600 blocking findings on a real customer monorepo were inside
    // gitignored `apps/web/.next-build` and `.design`. `--include-ignored`
    // (src/core/gitignore.js `includeIgnoredFiles()`) opts back in; the
    // hard excludes above are never affected by it.
    const { getScanIgnoreMatcher, includeIgnoredFiles } = require('../core/gitignore');
    const ignoreMatcher = includeIgnoredFiles() ? null : getScanIgnoreMatcher(projectRoot, { agentFiles });

    const reportDirs = configuredReportDirRel(projectRoot);

    // `agentFiles` (the secret modules only, src/core/walk-excludes.js
    // SECRET_SCAN_INCLUDES): read the agent directories the walk excludes, and
    // their transcript and trace file types; worktree copies stay skipped.
    const inc = agentFiles ? SECRET_SCAN_INCLUDES : null;
    const walk = (dir, inAgentDir = false) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const agentDir = Boolean(inc) && entry.isDirectory() && inc.dirs.includes(entry.name);
        if (allExcludes.includes(entry.name) && !agentDir
          && !(entry.isDirectory() && isSourceNamedDir(repoRelative(projectRoot, dir).split('/').filter(Boolean), entry.name))) continue;
        if (inAgentDir && entry.isDirectory() && inc && inc.skipUnder.includes(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (ignoreMatcher && ignoreMatcher(repoRelative(projectRoot, fullPath), true)) continue;
          walk(fullPath, inAgentDir || agentDir);
        } else if (entry.isFile()) {
          if (ignoreMatcher && ignoreMatcher(repoRelative(projectRoot, fullPath), false)) continue;
          // GateTest's own report output is not the repository's source (report-paths.js).
          if (isGateTestOutputFile(projectRoot, fullPath, reportDirs)) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (patterns.includes(ext) || patterns.includes('*') || (inAgentDir && inc.extensions.includes(ext))) {
            files.push(fullPath);
          }
        }
      }
    };

    walk(projectRoot);

    // Repository path filter (.gatetest.json `paths`, stamped by the runner
    // as this._scanPathFilter): the one place "in scope for this gate" is
    // decided for every module that walks (src/core/scan-paths.js).
    if (this._scanPathFilter) {
      const { pathInScope } = require('../core/scan-paths');
      const inScope = (f) => pathInScope(this._scanPathFilter, repoRelative(projectRoot, f));
      for (let i = files.length - 1; i >= 0; i--) if (!inScope(files[i])) files.splice(i, 1);
    }

    // Incremental filter — applied AFTER the walk so the exclude rules
    // and extension matching still hold. Cheap set intersection.
    let inScope = files;
    if (
      this._respectsIncremental !== false &&
      this._incrementalContext &&
      this._incrementalContext.changedFilesAbs instanceof Set
    ) {
      const changed = this._incrementalContext.changedFilesAbs;
      inScope = files.filter((f) => changed.has(f));
    }

    // Size ceiling (src/core/scan-limits.js): a file over it is not read as
    // source and is reported as "not checked" — only files that were otherwise
    // in scope, so the notice never names a path the scan was not going to read.
    const read = this._sizeLimits(projectRoot).filter(inScope, projectRoot);
    // The run's one record of which files each module actually read (module -> Set): the
    // .gatetestignore usage report says "dead" only for a line whose path was read.
    if (this._filesRead instanceof Map) {
      const key = require('../core/ignore-file').normToken(this.name);
      if (!this._filesRead.has(key)) this._filesRead.set(key, new Set());
      for (const f of read) this._filesRead.get(key).add(repoRelative(projectRoot, f));
    }
    return read;
  }

  /**
   * The size ceiling for this scan: the runner's (config-aware, with the
   * ledger the reporters read), or the default for a module run on its own.
   * Private walkers call this too, so there is one answer to "too big?".
   */
  _sizeLimits(projectRoot) {
    if (this._scanLimits) return this._scanLimits;
    const { ScanLimits } = require('../core/scan-limits');
    return new ScanLimits({ projectRoot });
  }

  /**
   * The spawn options for `_exec` / `_execFile`. On a hosted scan the child
   * gets `hostedGitEnv` (no `GIT_*` variable of the box's, GT-3.11); otherwise
   * the options are exactly what the caller asked for.
   */
  _spawnOptions(options) {
    const opts = execOptions(options);
    if (this.hosted === true) opts.env = hostedGitEnv(options.env);
    return opts;
  }

  /**
   * Run a shell command and return { stdout, stderr, exitCode }.
   *
   * The command is a SHELL STRING: only ever pass a fixed literal or a command
   * the project itself configures (a test script from package.json). A value
   * that came from the repository being scanned (a file name, a git ref, a
   * path) must go through `_execFile` — `a"; touch x; ".js` and `main$(id)` are
   * legal names, and interpolating them into this string runs them.
   * `tests/exec-argv-guard.test.js` fails on a template literal here.
   */
  _exec(command, options = {}) {
    // Hosted scans run only `git …` (see src/core/hosted-mode.js); anything else throws.
    if (this.hosted === true) {
      const refused = refusedGit(/^\s*git\s/.test(String(command)), () => isAllowedHostedExec(command));
      if (refused) return refused;
      assertHostedExec(command);
    }
    const { execSync } = require('child_process');
    try {
      return execSuccess(execSync(command, this._spawnOptions(options)));
    } catch (err) {
      return execFailure(err);
    }
  }

  /**
   * Run a program with an argv — no shell, so no value in `args` is ever
   * parsed as syntax. Returns the same shape as `_exec` (one definition of
   * success/failure below, so the two cannot drift). Put `--` before any
   * user-supplied path. `options.shell` exists only for Windows `.cmd` shims
   * (`npx.cmd`, `tsc.cmd`), which Node refuses to spawn without one; the args
   * of such a call must then be fixed literals.
   */
  _execFile(file, args, options = {}) {
    if (this.hosted === true) {
      const refused = refusedGit(file === 'git', () => isAllowedHostedExec(file, args));
      if (refused) return refused;
      assertHostedExec(file, args);
    }
    const { execFileSync } = require('child_process');
    try {
      return execSuccess(execFileSync(file, args, {
        ...this._spawnOptions(options),
        ...(options.shell ? { shell: true } : {}),
      }));
    } catch (err) {
      return execFailure(err);
    }
  }

  /**
   * True when `index` falls inside an unescaped '/"/` string literal that
   * OPENS before `index` on the same line (and hasn't closed yet).
   *
   * Rules whose regex needs a quoted value preserved (e.g. matching a literal
   * `"0"`) can't run against a fully string-stripped line, so they scan raw
   * text instead — which means a rule like `process.env.X = "0"` matches
   * identically whether it's real top-level code OR a JS string literal
   * containing that same text as sample/fixture data, e.g.
   * `write(tmp, 'a.js', 'process.env.X = "0"')`. A real assignment is never
   * itself nested inside another string literal — that would be inert text,
   * not executable code — so "nested in an outer string" is a safe, general
   * signal that a match is example/fixture data, not a live vulnerability.
   * (Found via self-scan 2026-07-15: tls-security/cookie-security flagging
   * their own test fixtures as real findings.)
   */
  /**
   * Is this repo-relative path test/fixture code?
   *
   * Modules use this to downgrade findings (usually error → info) in code
   * that is not shipped. It replaces 6 DIFFERENT hand-rolled `TEST_PATH_RE`
   * bodies that had been copy-pasted across 20 modules and then drifted, so
   * whether `src/foo.test.js` counted as a test depended on which module
   * found it (KI #77).
   *
   * SEPARATOR NORMALISATION IS THE POINT, not a detail. `path.relative()`
   * returns `tests\helper.js` on Windows, and every one of those regexes
   * required `/`. Eight modules — async-iteration, env-vars, hardcoded-url,
   * import-cycle, openapi-drift, race-condition, resource-leak, ssrf —
   * tested the raw value, so on any Windows checkout a file under `tests/`
   * was NOT recognised unless its name also carried `.test.`/`.spec.`.
   * Findings in `tests/helper.js`, `tests/setup.js`, `spec/support/*.js`
   * were reported at full severity; for `ssrf` that is a gate-BLOCKING
   * error rather than an info. Proven by direct predicate comparison
   * 2026-07-28. Normalising here fixes it everywhere at once.
   *
   * The pattern is the union of what those 6 variants were each reaching
   * for — none of them was deliberately narrow, they were just incomplete.
   *
   * @param {string} relPath — repo-relative path, either separator
   * @returns {boolean}
   */
  _isTestPath(relPath) {
    return isTestPath(relPath, this._harnessDirs());
  }

  /**
   * Root-level directories the PROJECT proves are test harnesses (an
   * `integration/` holding runner files or run by a test script). Read once
   * per root, from the root `_collectFiles` last walked; no walk yet means no
   * proof, so the answer is the plain path predicate (src/core/test-paths.js).
   */
  _harnessDirs() {
    const root = this._testRoot;
    if (!root) return undefined;
    if (!this._harnessCache || this._harnessCache.root !== root) {
      this._harnessCache = { root, dirs: harnessRootDirs(root) };
    }
    return this._harnessCache.dirs;
  }

  /**
   * Is this whole line a comment? (`//`, `#`, or a `*` continuation line.)
   *
   * Modules that scan line-by-line for a code pattern need this: prose
   * describing the thing you detect looks exactly like the thing you detect.
   * `retry-hygiene` flagged `no-backoff` and `no-jitter` at
   * `website/app/lib/pentest/probes.js:145` because the line above reads
   * `// Time-based: send sleep(5), expect response delay` — the module
   * matched `sleep(5)` in a sentence about sleep(5) (found 2026-07-28).
   *
   * Companion to `_isInsideStringLiteral`, which covers the other half of
   * "this text is not executable code".
   *
   * Deliberately only whole-line: a trailing `// note` after real code
   * leaves that code executable, and callers wanting position-accurate
   * handling should match on `_maskedLines` instead.
   *
   * @param {string} line
   * @returns {boolean}
   */
  /**
   * The file's lines with every string literal blanked and every comment
   * removed, offsets preserved — masked line i is raw line i, and a token
   * that survives on the masked line sits at the same index on the raw one.
   * Match a pattern on the masked line; read a captured name, title or URL
   * from the raw line at the match's own offsets. One definition
   * (src/core/source-strip.js) of where a string or comment begins and ends:
   * the per-line quote counters this is replacing (_isInsideStringLiteral,
   * _stripJsStrings, and nine private isInString copies, 2026-09-05) could
   * not see a template literal or a block comment spanning lines, and each
   * disagreed with the others at the edges.
   *
   * @param {string} content
   * @param {string} [rel] file path — a `.py` file is masked by the Python
   *   stripper (`#` comments, triple-quoted strings); everything else as JS/TS
   * @returns {string[]}
   */
  _maskedLines(content, rel = '') {
    return maskSource(content, rel).split(/\r?\n/);
  }

  /**
   * Match `shape` (the code around a string, e.g. `secret\s*:\s*['"]`) on the
   * masked line, then read `full` (a sticky regex, `/…/y`) from the raw line
   * at that offset — the way a rule reads a value that lives inside quotes
   * without ever matching prose or a fixture string.
   */
  _matchOnRaw(code, line, shape, full) {
    const m = shape.exec(code);
    if (!m) return null;
    full.lastIndex = m.index;
    return full.exec(line);
  }

  /**
   * Is index `idx` of raw line `i` inside a string, regex or comment? True
   * when the mask blanked that character. Use it where a rule must read the
   * raw line (the pattern lives inside quotes) but must not fire on prose.
   */
  _insideLiteral(masked, lines, i, idx) {
    const raw = lines[i] || '';
    return raw[idx] !== undefined && (masked[i] || '')[idx] !== raw[idx];
  }

  _isCommentLine(line) {
    if (typeof line !== 'string') return false;
    const t = line.trim();
    if (!t) return false;
    return t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || t.startsWith('/*');
  }

}

module.exports = BaseModule;
// The one test-path definition, for the standalone predicates that have no
// module instance to call `_isTestPath()` on (auth-bypass's exempt-path
// check, duplicate-code's skip list). Same regex, same drift guard.
module.exports.TEST_PATH_RE = TEST_PATH_RE;
