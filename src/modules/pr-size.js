/**
 * PR-Size Enforcer Module.
 *
 * The single most reliable predictor of a buggy merge is raw PR size.
 * Google's internal research, Microsoft's engineering data, and every
 * serious post-mortem of production outages point at the same signal:
 * reviewers stop catching bugs in a PR somewhere between 400 and 500
 * lines changed. Past 800–1000 lines, review quality is effectively zero
 * — reviewers scan for obvious smells and rubber-stamp the rest.
 *
 * This module enforces PR hygiene at the gate, before a mega-PR ever
 * reaches a human reviewer. It compares HEAD against a configured base
 * ref (default: auto-detect via staged / working-tree / HEAD~1) and
 * flags diffs that exceed size thresholds.
 *
 * Competitors:
 *   - GitHub has a `diff too large` UI warning but no gate.
 *   - Danger.js has a plugin but needs a Dangerfile + CI config.
 *   - SonarQube / Snyk don't touch PR size.
 *   - Nothing enforces `max lines changed per file` AND
 *     `max total files` AND `mixed-concerns` simultaneously.
 *
 * Diff-resolution strategy (in priority order):
 *   1. Explicit `config.prSize.diff` or `runnerOptions.diff` (tests/CI).
 *   2. `config.prSize.baseBranch` configured (default `origin/main`,
 *      fallback `main`) → resolves merge-base with HEAD and diffs
 *      `<merge-base>..HEAD`. This is the bulletproof path: long-running
 *      feature branches only count the changes introduced ON the branch,
 *      not changes merged into main since the branch was created.
 *   3. Legacy `config.prSize.against` / `runnerOptions.against` → kept
 *      for backward compatibility; uses three-dot range `against...HEAD`
 *      which git interprets as merge-base..HEAD anyway.
 *   4. Auto-detect: try `origin/main`, then `main` merge-base; if neither
 *      resolves, fall back to staged → working-tree → `HEAD~1..HEAD`.
 *
 * Rules:
 *
 *   error:   PR exceeds the hard files-changed ceiling (default 100).
 *            Split the PR. No human can review 100+ files at once.
 *            (rule: `pr-size:too-many-files`)
 *
 *   error:   PR exceeds the hard lines-changed ceiling (default 1000).
 *            Added + removed, counted together.
 *            (rule: `pr-size:too-many-lines`)
 *
 *   error:   A single non-excluded file has more than `maxLinesPerFileError`
 *            (default 500) lines changed. Likely a generated-file blob
 *            that wasn't excluded, or a single-file rewrite that needs
 *            to be committed in stages.
 *            (rule: `pr-size:file-too-large:<relpath>`)
 *
 *   warning: PR exceeds the soft files-changed threshold (default 50).
 *            (rule: `pr-size:many-files`)
 *
 *   warning: PR exceeds the soft lines-changed threshold (default 500).
 *            This is where review quality starts to collapse.
 *            (rule: `pr-size:many-lines`)
 *
 *   warning: A single non-excluded file has more than
 *            `maxLinesPerFileWarning` (default 300) lines changed.
 *            (rule: `pr-size:large-file:<relpath>`)
 *
 *   warning: PR touches more than `maxTopLevelDirs` (default 3)
 *            top-level directories — likely mixing concerns (refactor
 *            + feature + config + docs in one PR).
 *            (rule: `pr-size:mixed-concerns`)
 *
 *   info:    Always — `pr-size:summary` with files / adds / removes counts.
 *
 * Config (modules.prSize):
 *   baseBranch:              base branch to find merge-base against
 *                            (default: auto — tries `origin/main` then
 *                            `main`). When set, the module diffs
 *                            `<merge-base>..HEAD` so only changes
 *                            introduced on this branch count.
 *   against:                 legacy base ref to diff against — uses
 *                            three-dot range `against...HEAD`. Prefer
 *                            `baseBranch` for new configs.
 *   maxFilesChangedWarning:  soft file ceiling (default 50)
 *   maxFilesChangedError:    hard file ceiling (default 100)
 *   maxLinesChangedWarning:  soft line ceiling (default 500)
 *   maxLinesChangedError:    hard line ceiling (default 1000)
 *   maxLinesPerFileWarning:  per-file warning threshold (default 300)
 *   maxLinesPerFileError:    per-file error threshold (default 500)
 *   maxTopLevelDirs:         mixed-concerns threshold (default 3)
 *   excludePatterns:         extra regex strings merged with defaults
 *
 * TODO(gluecron): host-neutral — git diff works against any git host.
 *   The `against` ref is resolved locally, so Gluecron will need no
 *   bridge changes. PR metadata (title, body) could later be pulled
 *   via HostBridge if we want to auto-suggest split points.
 */

const BaseModule = require('./base-module');
const { honoured } = require('../core/inline-markers');
const fs = require('fs');
const path = require('path');
const { resolveDiffBase, isSafeRevision, unsafeRevisions, isRemoteBase } = require('../core/diff-base');
const { movedLines, expandDuplicateRelocationSources } = require('../core/pr-size-moves');
const { detectMergeBatch, evaluateMergeBatch } = require('../core/pr-size-merge-group');

// Default excludes: auto-generated / locked / vendored content that
// inflates diffs without reflecting human-review effort.
const DEFAULT_EXCLUDE_PATTERNS = [
  // Lockfiles
  /(?:^|\/)package-lock\.json$/,
  /(?:^|\/)yarn\.lock$/,
  /(?:^|\/)pnpm-lock\.yaml$/,
  /(?:^|\/)npm-shrinkwrap\.json$/,
  /(?:^|\/)Gemfile\.lock$/,
  /(?:^|\/)Cargo\.lock$/,
  /(?:^|\/)poetry\.lock$/,
  /(?:^|\/)Pipfile\.lock$/,
  /(?:^|\/)composer\.lock$/,
  /(?:^|\/)go\.sum$/,
  /(?:^|\/)mix\.lock$/,
  /(?:^|\/)bun\.lockb?$/,
  /(?:^|\/)deno\.lock$/,
  /(?:^|\/)uv\.lock$/,
  /(?:^|\/)flake\.lock$/,
  // Generated / build output
  /(?:^|\/)dist\//,
  /(?:^|\/)build\//,
  /(?:^|\/)out\//,
  /(?:^|\/)\.next\//,
  /(?:^|\/)coverage\//,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)vendor\//,
  /(?:^|\/)target\//,
  /(?:^|\/)bin\//,
  // Minified / bundled
  /\.min\.(?:js|css|mjs)$/,
  /\.bundle\.(?:js|css|mjs)$/,
  // drizzle-kit writes <out>/meta/NNNN_snapshot.json and <out>/meta/_journal.json on
  // every migration: generated schema payloads (+25k lines), like a lockfile. The out
  // directory is configurable, so no migrations/ or drizzle/ parent is required; the
  // meta/ parent plus the four-digit _snapshot.json name (or the _journal.json name)
  // keeps it narrow: meta/notes.json and src/meta/0023_snapshot.ts stay counted.
  /(?:^|\/)meta\/\d{4}_snapshot\.json$/,
  /(?:^|\/)meta\/_journal\.json$/,
  // Snapshot tests
  /\.snap$/,
  // Binary-ish formats that git sometimes treats as text
  /\.(?:map|sourcemap)$/,
  // Training corpora / fixture data — content is data, not code. Same
  // category as lockfiles: generated or hand-curated payloads the
  // reviewer scans for shape ("is this the right format") not line-by-
  // line. Excluding the corpus tree keeps a 5000-entry SWE-bench import
  // from dwarfing the actual code change in the same PR.
  /(?:^|\/)corpus\//,
  // Tests: grow proportionally to features. Each test case is small +
  // independent; reviewers scan for "is the right thing tested" not
  // "is each line correct." Excluded from per-file diff measurement
  // but still counted toward overall PR file count.
  /(?:^|\/)tests?\/[^/]+\.test\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/,
  /(?:^|\/)__tests__\/.+\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/,
  /\.test\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/,
  /\.spec\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/,
];

// A generated baseline is a data file a script writes, not code a human reviews line by line.
// The exemption is keyed on an explicit header the generator writes as the first JSON field,
// `"generated": "node scripts/<generator>.js --write"`, and only while that generator script exists
// in the tree: never on a filename glob, so a hand-written file of the same size is still counted.
const GENERATED_HEADER_RE = /^\s*\{\s*"generated"\s*:\s*"node (scripts\/[\w./-]+\.js) --write"/;
function isGeneratedBaseline(projectRoot, relPath) {
  const rel = String(relPath).replace(/\\/g, '/');
  if (!rel.endsWith('.json')) return false;
  try {
    const head = fs.readFileSync(path.join(projectRoot, rel), 'utf8').slice(0, 300);
    const m = GENERATED_HEADER_RE.exec(head);
    return !!m && fs.existsSync(path.join(projectRoot, m[1]));
  } catch {
    return false; // error-ok: a deleted or unreadable file is simply counted
  }
}

const DEFAULTS = {
  maxFilesChangedWarning: 50,
  maxFilesChangedError: 100,
  maxLinesChangedWarning: 500,
  maxLinesChangedError: 1000,
  maxLinesPerFileWarning: 300,
  maxLinesPerFileError: 500,
  maxTopLevelDirs: 3,
};

class PrSizeModule extends BaseModule {
  constructor() {
    super('prSize', 'PR-size enforcer — blocks unreviewably-large pull requests');
  }

  async run(result, config) {
    const projectRoot = (config && config.projectRoot) || process.cwd();
    const moduleConfig = (config && typeof config.getModuleConfig === 'function')
      ? (config.getModuleConfig('prSize') || {})
      : ((config && config.prSize) || {});
    const runnerOptions = (config && config.runnerOptions) || {};
    const thresholds = { ...DEFAULTS, ...moduleConfig };

    // Not in a git repo → no-op.
    if (!this._isGitRepo(projectRoot)) {
      result.addCheck('pr-size:not-a-git-repo', true, {
        severity: 'info',
        message: 'Not a git repository — PR-size check skipped',
      });
      return;
    }

    // A base ref from config or a flag that is not a plain revision (it starts
    // with `-`, holds a space or `$(`) is never handed to git: git would read
    // `--output=…` as an option. It is treated as a ref that does not resolve,
    // and said out loud.
    const unsafeRefs = unsafeRevisions(
      moduleConfig.against, runnerOptions.against, moduleConfig.baseBranch, runnerOptions.baseBranch,
    );
    if (unsafeRefs.length) {
      result.addCheck('pr-size:unsafe-ref', true, {
        severity: 'info',
        message: `unsafe ref ignored (${unsafeRefs.map((r) => JSON.stringify(String(r).slice(0, 60))).join(', ')}) — a base ref must be a plain branch, tag or sha; sized against the automatic base instead`,
      });
    }

    const extraExcludes = Array.isArray(moduleConfig.excludePatterns)
      ? moduleConfig.excludePatterns.map((p) => (p instanceof RegExp ? p : new RegExp(p)))
      : [];
    const allExcludes = [...DEFAULT_EXCLUDE_PATTERNS, ...extraExcludes];

    const batchChain = detectMergeBatch({
      projectRoot, runnerOptions, moduleConfig, hosted: this.hosted === true,
    });
    if (batchChain) {
      evaluateMergeBatch({
        result,
        projectRoot,
        batchChain,
        allExcludes,
        thresholds,
        headerRe: GENERATED_HEADER_RE,
        evaluateSlice: (ctx) => this._evaluateDiff(result, ctx),
      });
      return;
    }

    const diff = this._getDiff(projectRoot, runnerOptions, moduleConfig);
    if (!diff || !diff.trim()) {
      result.addCheck('pr-size:no-diff', true, {
        severity: 'info',
        message: 'No diff available — PR-size check skipped',
      });
      return;
    }

    const bypass = this._hasOversizeBypass(projectRoot, runnerOptions, moduleConfig);
    const stats = this._evaluateDiff(result, {
      projectRoot,
      diff,
      allExcludes,
      thresholds,
      bypass,
      diffBaseRef: this._diffBaseRef,
      contentDiffArgs: this._contentDiffArgs,
      isGenerated: (p) => isGeneratedBaseline(projectRoot, p),
      fileExists: (p) => fs.existsSync(path.join(projectRoot, p)),
      sliceMeta: null,
    });

    result.addCheck('pr-size:summary', true, {
      severity: 'info',
      message: `${stats.totalFiles} file(s), +${stats.totalAdded}/-${stats.totalRemoved} line(s) counted; ${stats.excludedCount} excluded file(s) (lockfiles/build/snap)`,
      files: stats.totalFiles,
      added: stats.totalAdded,
      removed: stats.totalRemoved,
      excluded: stats.excludedCount,
      topLevelDirs: [...stats.topDirs].sort(),
    });
  }

  _evaluateDiff(result, {
    projectRoot, diff, allExcludes, thresholds, bypass, diffBaseRef, contentDiffArgs, isGenerated, fileExists, sliceMeta,
  }) {
    const files = this._parseDiff(diff);
    const isOut = (f) => this._isExcluded(f.path, allExcludes) || isGenerated(f.path);
    const counted = files.filter((f) => !isOut(f));
    const excluded = files.filter((f) => isOut(f));

    const totalFiles = counted.length;
    const totalAdded = counted.reduce((s, f) => s + f.added, 0);
    const totalRemoved = counted.reduce((s, f) => s + f.removed, 0);
    const totalLines = totalAdded + totalRemoved;

    const relocationSources = new Set(counted.map((f) => f.relocatedFrom).filter(Boolean));
    const readBaseTree = diffBaseRef ? (paths) => this._execFile('git', ['ls-tree', '-z', diffBaseRef, '--', ...paths], { cwd: projectRoot }) : null;
    expandDuplicateRelocationSources({ readBaseTree, counted, relocationSources, thresholds });

    const relocatedLines = counted
      .filter((f) => relocationSources.has(f.path))
      .reduce((s, f) => s + f.added + f.removed, 0);
    const deletedFiles = new Set(
      counted
        .filter((f) => f.added === 0 && f.removed > 0 && !fileExists(f.path))
        .map((f) => f.path),
    );
    const deletedLines = counted
      .filter((f) => deletedFiles.has(f.path))
      .reduce((s, f) => s + f.removed, 0);
    const moved = this._movedLines(projectRoot, counted, thresholds, contentDiffArgs);
    let movedLinesTotal = 0;
    for (const [p, m] of moved) {
      if (relocationSources.has(p)) continue;
      movedLinesTotal += m.movedAdded + (deletedFiles.has(p) ? 0 : m.movedRemoved);
    }
    const reviewLines = Math.max(0, totalLines - relocatedLines - deletedLines - movedLinesTotal);
    const excludedNotes = [];
    if (relocatedLines > 0) excludedNotes.push(`${relocatedLines} relocated line(s)`);
    if (movedLinesTotal > 0) excludedNotes.push(`${movedLinesTotal} line(s) moved between files`);
    if (deletedLines > 0) excludedNotes.push(`${deletedLines} line(s) in ${deletedFiles.size} deleted file(s)`);
    const relocNote = excludedNotes.length > 0
      ? ` (${reviewLines} excluding ${excludedNotes.join(' and ')})`
      : '';
    const bypassNote = bypass ? ' [pr-size-ok trailer present — downgraded to warning]' : '';
    const slicePrefix = sliceMeta ? `[PR ${sliceMeta.index}/${sliceMeta.total} ${sliceMeta.sha.slice(0, 12)}] ` : '';
    const extraMeta = sliceMeta ? { commit: sliceMeta.sha, baseCommit: sliceMeta.base } : {};

    // --- files-changed ceiling ---
    if (totalFiles > thresholds.maxFilesChangedError) {
      result.addCheck('pr-size:too-many-files', !!bypass, {
        severity: bypass ? 'warning' : 'error',
        message: `${slicePrefix}${totalFiles} files changed — exceeds hard ceiling of ${thresholds.maxFilesChangedError}.${bypass ? bypassNote : ' Split the PR.'}`,
        files: totalFiles,
        threshold: thresholds.maxFilesChangedError,
        ...extraMeta,
      });
    } else if (totalFiles > thresholds.maxFilesChangedWarning) {
      result.addCheck('pr-size:many-files', false, {
        severity: 'warning',
        message: `${slicePrefix}${totalFiles} files changed — exceeds soft threshold of ${thresholds.maxFilesChangedWarning}. Consider splitting.`,
        files: totalFiles,
        threshold: thresholds.maxFilesChangedWarning,
        ...extraMeta,
      });
    }

    // --- lines-changed ceiling (judged on reviewLines, reported with both) ---
    if (reviewLines > thresholds.maxLinesChangedError) {
      result.addCheck('pr-size:too-many-lines', !!bypass, {
        severity: bypass ? 'warning' : 'error',
        message: `${slicePrefix}${totalLines} lines changed (+${totalAdded} / -${totalRemoved})${relocNote} — exceeds hard ceiling of ${thresholds.maxLinesChangedError}.${bypassNote}`,
        lines: totalLines,
        reviewLines,
        relocatedLines,
        added: totalAdded,
        removed: totalRemoved,
        threshold: thresholds.maxLinesChangedError,
        ...extraMeta,
      });
    } else if (reviewLines > thresholds.maxLinesChangedWarning) {
      result.addCheck('pr-size:many-lines', false, {
        severity: 'warning',
        message: `${slicePrefix}${totalLines} lines changed (+${totalAdded} / -${totalRemoved})${relocNote} — review quality collapses above ${thresholds.maxLinesChangedWarning}.`,
        lines: totalLines,
        reviewLines,
        relocatedLines,
        added: totalAdded,
        removed: totalRemoved,
        threshold: thresholds.maxLinesChangedWarning,
        ...extraMeta,
      });
    }

    // --- per-file size ---
    for (const f of counted) {
      const mv = moved.get(f.path) || { movedAdded: 0, movedRemoved: 0 };
      const movedIn = Math.min(f.added, mv.movedAdded);
      const movedOut = Math.min(f.removed, mv.movedRemoved);
      const fileLines = f.added + f.removed - movedIn - movedOut;
      const movedNote = movedIn + movedOut > 0
        ? ` (+${f.added} / -${f.removed} raw; ${movedIn + movedOut} line(s) moved to or from other files in this diff not counted)`
        : ` (+${f.added} / -${f.removed})`;
      if (deletedFiles.has(f.path)) {
        if (f.added + f.removed > thresholds.maxLinesPerFileWarning) {
          result.addCheck(`pr-size:deleted-file:${f.path}`, true, {
            severity: 'warning',
            message: `${slicePrefix}${f.path} deleted (-${f.removed} lines) — a whole-file deletion is not counted against the per-file ceiling; check nothing needed it.`,
            file: f.path,
            lines: fileLines,
            ...extraMeta,
          });
        }
        continue;
      }
      if (relocationSources.has(f.path) && f.added + f.removed > thresholds.maxLinesPerFileWarning) {
        result.addCheck(`pr-size:relocated-source:${f.path}`, true, {
          severity: 'warning',
          message: `${slicePrefix}${f.path} lost ${f.removed} line(s) to a relocation (+${f.added} / -${f.removed}) — `
            + 'content moved elsewhere in this diff, so it is not counted against the per-file ceiling.',
          file: f.path,
          lines: fileLines,
          ...extraMeta,
        });
        continue;
      }
      if (fileLines > thresholds.maxLinesPerFileError) {
        result.addCheck(`pr-size:file-too-large:${f.path}`, false, {
          severity: 'error',
          message: `${slicePrefix}${f.path} changed ${fileLines} lines${movedNote} — exceeds per-file ceiling of ${thresholds.maxLinesPerFileError}.`,
          file: f.path,
          lines: fileLines,
          movedLines: movedIn + movedOut,
          threshold: thresholds.maxLinesPerFileError,
          ...extraMeta,
        });
      } else if (fileLines > thresholds.maxLinesPerFileWarning) {
        result.addCheck(`pr-size:large-file:${f.path}`, false, {
          severity: 'warning',
          message: `${slicePrefix}${f.path} changed ${fileLines} lines${movedNote}.`,
          file: f.path,
          lines: fileLines,
          threshold: thresholds.maxLinesPerFileWarning,
          ...extraMeta,
        });
      }
    }

    // --- mixed concerns (top-level directory sprawl) ---
    const topDirs = new Set(counted.map((f) => this._topLevel(f.path)).filter(Boolean));
    if (topDirs.size > thresholds.maxTopLevelDirs) {
      result.addCheck('pr-size:mixed-concerns', false, {
        severity: 'warning',
        message: `${slicePrefix}PR touches ${topDirs.size} top-level directories (${[...topDirs].sort().join(', ')}) — likely mixing concerns.`,
        topLevelDirs: [...topDirs].sort(),
        threshold: thresholds.maxTopLevelDirs,
        ...extraMeta,
      });
    }

    return { totalFiles, totalAdded, totalRemoved, excludedCount: excluded.length, topDirs };
  }

  // ------------------------------------------------------------------
  // Diff acquisition
  // ------------------------------------------------------------------

  _isGitRepo(projectRoot) {
    try {
      return fs.existsSync(path.join(projectRoot, '.git'));
    } catch {
      return false;
    }
  }

  /**
   * Honest oversize bypass — look for the `[pr-size-ok]` trailer in any
   * commit message in the diff range. Permanent in git history, explicit
   * acknowledgment that the author chose to ship a large PR. Only
   * downgrades the TOTAL-LINES / TOTAL-FILES errors; per-file ceiling
   * stays an error so individual mega-files still block.
   *
   * Returns `true` if found, `false` otherwise. Never throws.
   */
  _hasOversizeBypass(projectRoot, runnerOptions, moduleConfig) {
    try {
      const resolved = resolveDiffBase({
        projectRoot,
        explicit: (moduleConfig && moduleConfig.baseBranch) || (runnerOptions && runnerOptions.baseBranch),
        incrementalSince: runnerOptions && runnerOptions.incrementalSince,
        hosted: this.hosted === true,
      });
      const base = (moduleConfig && moduleConfig.against)
        || (runnerOptions && runnerOptions.against)
        || (resolved && resolved.ref)
        || 'origin/main';
      // An option-shaped base (`--output=…`) is "does not resolve": no bypass.
      if (!isSafeRevision(base)) return false;
      // git does the search and prints at most one hash. Reading every commit
      // body (`--format=%B`) overflowed execSync's 1 MB buffer on a long range
      // and the catch below turned that into a silent "no bypass" (2026-10-19:
      // a 1,475-commit range, 1.3 MB of messages, blocked a PR that carried
      // the trailer). --fixed-strings: the brackets are literal, not a class.
      // execFileSync with an argv, never a shell string: `base` comes from
      // config, CLI flags or GITHUB_BASE_REF, and a ref name may legally hold
      // `$(` or a backtick. Through `_execFile`, so a hosted scan holds it to
      // the git allow-list and a scrubbed environment (GT-3.11).
      const hit = this._execFile(
        'git',
        ['log', `${base}..HEAD`, '--fixed-strings', '--grep=[pr-size-ok]', '--format=%H', '-n', '1'],
        { cwd: projectRoot, timeout: 5000 },
      );
      return honoured('pr-size-ok', hit.exitCode === 0 && /^[0-9a-f]{7,}/m.test(hit.stdout || ''));
    } catch { return false; }
  }

  /**
   * Every git strategy below passes `-C` (find copies), and that matters more
   * than it looks.
   *
   * Without it, relocating a file counts as brand-new code. Moving a 521-line
   * module into another directory reported `+521 / -0` and blocked the gate for
   * exceeding the 500-line per-file ceiling — while the content was byte-identical
   * and already reviewed. Nothing about that change carries the risk the ceiling
   * exists to catch.
   *
   * `-M` (renames) is not enough on its own. A rename requires the source path to
   * disappear; the common real-world shape is a move that leaves a re-export shim
   * behind, so the old path still exists and git classifies it as add + modify.
   * `-C` recognises that as a copy.
   *
   * Measured on the commit that exposed this: plain numstat gave
   * `521  0  src/core/auto-distill.js`; with `-C` it gives
   * `0  0  {website/app/lib => src/core}/auto-distill.js`, and a file that really
   * was edited during the move still reports its real `5  2`. So this suppresses
   * nothing except the miscount. `_parseDiff` already understood the
   * `{old => new}/file` form — only the flag was missing.
   *
   * Directory reorganisation is routine; a gate that blocks it is a gate people
   * route around (Bible Forbidden #25 — a false positive that stops the gate is
   * the worst kind).
   */
  _getDiff(projectRoot, runnerOptions, moduleConfig) {
    this._contentDiffArgs = null;
    this._diffBaseRef = null;
    // 1. Explicit diff provided (tests / CI).
    if (moduleConfig.diff != null) return moduleConfig.diff;
    if (runnerOptions.diff != null) return runnerOptions.diff;

    // 2. The base — ONE decision shared with fakeFixDetector and the
    //    runner's --diff (src/core/diff-base.js): configured baseBranch,
    //    --since / --pr, a merge-queue base, GITHUB_BASE_REF (a PR stacked
    //    on another PR is sized against THAT branch, or the gate sizes the
    //    whole stack — PR #426 part 2, 2026-09-05), origin/main, and a
    //    local `main` only when no origin exists (HEAD == origin/main with
    //    a four-file edit was measured as 152 files against a `main` 221
    //    files behind). `<merge-base>..HEAD` counts only this branch's
    //    changes. An empty committed diff means the working tree, below.
    const configuredBase = moduleConfig.baseBranch || runnerOptions.baseBranch || null;
    const base = resolveDiffBase({ projectRoot, explicit: configuredBase, incrementalSince: runnerOptions.incrementalSince, hosted: this.hosted === true });
    if (base) {
      // HEAD already ON a remote base (merge-base == HEAD) means there is no
      // pull request to size: a checkout of a pinned commit, a scan of main
      // itself, a nightly. The fall-through below would size `HEAD~1..HEAD`
      // — or, for a pinned commit behind the base, whatever git produced:
      // axios @81df7a5 came back as "366 files, 52,447 lines — split the PR"
      // for a repo with no PR at all (#418's corpus run, 2026-09-02). Only a
      // REMOTE base proves it (origin, the branch's tracked remote, or any
      // refs/remotes/* ref — isRemoteBase, the one definition); a local `main`
      // with no remote is the developer committing directly and running the
      // pre-push hook, where the last commit is the thing to size.
      if (isRemoteBase(projectRoot, base, this.hosted === true)) {
        const headRes = this._execFile('git', ['rev-parse', 'HEAD'], { cwd: projectRoot });
        if (headRes.exitCode === 0 && (headRes.stdout || '').trim() === base.mergeBase) return '';
      }
      const diffRes = this._execFile('git', ['diff', '--numstat', '-C', `${base.mergeBase}..HEAD`], { cwd: projectRoot });
      if (diffRes.exitCode === 0 && diffRes.stdout && diffRes.stdout.trim()) {
        this._contentDiffArgs = ['diff', '-U0', '--no-color', '--no-ext-diff', '-C', `${base.mergeBase}..HEAD`];
        this._diffBaseRef = base.mergeBase;
        return diffRes.stdout;
      }
    }
    // 3. Legacy `against` ref (three-dot range, equivalent to
    //    merge-base..HEAD).
    const against = moduleConfig.against || runnerOptions.against;
    if (against && isSafeRevision(against)) {
      const { stdout, exitCode } = this._execFile('git', ['diff', '--numstat', '-C', `${against}...HEAD`], { cwd: projectRoot });
      if (exitCode === 0 && stdout && stdout.trim()) {
        this._contentDiffArgs = ['diff', '-U0', '--no-color', '--no-ext-diff', '-C', `${against}...HEAD`];
        const mb = this._execFile('git', ['merge-base', against, 'HEAD'], { cwd: projectRoot });
        if (mb.exitCode === 0 && mb.stdout && mb.stdout.trim()) this._diffBaseRef = mb.stdout.trim();
        return stdout;
      }
    }

    const fallbackCommands = [
      ['diff', '--numstat', '-C', '--cached'],
      ['diff', '--numstat', '-C'],
      ['diff', '--numstat', '-C', 'HEAD~1', 'HEAD'],
    ];
    for (const args of fallbackCommands) {
      const { stdout, exitCode } = this._execFile('git', args, { cwd: projectRoot });
      if (exitCode === 0 && stdout && stdout.trim()) {
        this._contentDiffArgs = ['diff', '-U0', '--no-color', '--no-ext-diff', ...args.slice(2)];
        this._diffBaseRef = args.includes('HEAD~1') ? 'HEAD~1' : 'HEAD';
        return stdout;
      }
    }
    return '';
  }

  /**
   * Moved-line credit per path (see core/pr-size-moves.js). Read only when a
   * ceiling could depend on it, and only when the diff came from git here: an
   * injected diff has no content to match, so nothing is credited (not checked,
   * never a silent pass).
   */
  _movedLines(projectRoot, counted, thresholds, contentDiffArgs = this._contentDiffArgs) {
    const none = new Map();
    if (!contentDiffArgs) return none;
    const total = counted.reduce((s, f) => s + f.added + f.removed, 0);
    const big = counted.some((f) => f.added + f.removed > thresholds.maxLinesPerFileWarning);
    if (!big && total <= thresholds.maxLinesChangedWarning) return none;
    const res = this._execFile('git', contentDiffArgs, { cwd: projectRoot, maxBuffer: 256 * 1024 * 1024 });
    if (res.exitCode !== 0 || !res.stdout) return none;
    return movedLines(res.stdout, counted.map((f) => f.path));
  }

  // ------------------------------------------------------------------
  // Parsers
  // ------------------------------------------------------------------

  /**
   * Parses either `git diff --numstat -C` output (preferred) or a unified
   * diff body (for test convenience). Returns
   *   [{ path, added, removed }, ...]
   */
  _parseDiff(diff) {
    // numstat format: "<added>\t<removed>\t<path>"
    const numstatLine = /^(\d+|-)\t(\d+|-)\t(.+)$/;
    const lines = diff.split(/\r?\n/);
    const looksLikeNumstat = lines.some((l) => numstatLine.test(l));

    if (looksLikeNumstat) {
      const files = [];
      for (const line of lines) {
        const m = line.match(numstatLine);
        if (!m) continue;
        const added = m[1] === '-' ? 0 : parseInt(m[1], 10);
        const removed = m[2] === '-' ? 0 : parseInt(m[2], 10);
        let filePath = m[3];
        // numstat rename/copy form: "old => new" or "src/{a => b}/file".
        // Capture the SOURCE path too — the per-file ceiling needs it to avoid
        // counting relocated content twice (see the note on `relocatedFrom` use
        // in run()).
        let relocatedFrom = null;
        if (filePath.includes(' => ')) {
          const braceMatch = filePath.match(/^(.*)\{(.+?) => (.+?)\}(.*)$/);
          if (braceMatch) {
            relocatedFrom = `${braceMatch[1]}${braceMatch[2]}${braceMatch[4]}`;
            filePath = `${braceMatch[1]}${braceMatch[3]}${braceMatch[4]}`;
          } else {
            const arrow = filePath.split(' => ');
            relocatedFrom = arrow[0].trim();
            filePath = arrow[arrow.length - 1].trim();
          }
        }
        files.push({ path: filePath, added, removed, relocatedFrom });
      }
      return files;
    }

    return this._parseUnifiedDiff(diff);
  }

  _parseUnifiedDiff(diff) {
    const files = [];
    let current = null;
    for (const line of diff.split(/\r?\n/)) {
      if (line.startsWith('diff --git ')) {
        if (current) files.push(current);
        const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
        current = {
          path: m ? m[2] : 'unknown',
          added: 0,
          removed: 0,
        };
        continue;
      }
      if (!current) continue;
      // Skip diff headers
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('@@')) continue;
      if (line.startsWith('+')) current.added += 1;
      else if (line.startsWith('-')) current.removed += 1;
    }
    if (current) files.push(current);
    return files;
  }

  _isExcluded(relPath, patterns) {
    const norm = relPath.replace(/\\/g, '/');
    return patterns.some((rx) => rx.test(norm));
  }

  _topLevel(relPath) {
    const norm = relPath.replace(/\\/g, '/');
    const idx = norm.indexOf('/');
    if (idx === -1) return '(root)';
    return norm.slice(0, idx);
  }
}

module.exports = PrSizeModule;
module.exports.isGeneratedBaseline = isGeneratedBaseline;
