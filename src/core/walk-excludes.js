'use strict';
/**
 * The directory names every tree walk skips — one definition (Doctrine §4).
 * BaseModule._collectFiles walks with it, src/core/migration-dirs.js walks
 * with it, and the mutation sandbox copies around it. Before this each
 * carried its own copy pinned to the others by a test; a list with three
 * homes drifts toward whichever repo its author scans most.
 *
 * 2026-09-05: nine more walkers had their own copy — the import graph
 * (and so importCycle, deadCode, spineHealth, aiHallucination,
 * dependencyReachability), crossFileTaint, undefinedRef, openapiDrift,
 * workspaces, safe-fs, universal-checker and the gitignore hard-skips —
 * each a different subset with a different extra. The import graph's
 * copy also skipped EVERY dot-directory, so a project's `.storybook/`,
 * `.configs/` or `examples/.experimental/` was invisible to the graph
 * while the modules walking with this list scanned it. This list is now
 * the union; a name here is one no first-party source lives under.
 * Everyone imports it (tests/walk-excludes.test.js forbids a copy).
 */
const WALK_EXCLUDES = Object.freeze([
  // version control
  'node_modules', '.git', '.svn', '.hg',
  // build output
  'dist', 'build', 'out', 'target', 'obj', '.next', '.nuxt', '.svelte-kit',
  '.output', '.vercel', '.turbo', '.cache', '.parcel-cache', '.gradle',
  '.dart_tool', 'public/build',
  // third-party trees
  'vendor', 'Pods', 'bower_components', 'jspm_packages', '.cargo', '.terraform',
  // test / coverage output and scratch
  'coverage', '.coverage', '.nyc_output', '.gatetest', 'tmp', 'temp',
  // Python environments and caches
  '__pycache__', '.venv', 'venv', '.tox', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  // editor state
  '.idea', '.vscode',
  // .claude is the agent-coordination dir (worktrees, scratch state).
  // Scanning .claude/worktrees/agent-* inflates findings with duplicate
  // scans of the same code — every gatetest run on a repo with active
  // agent worktrees would produce N× the noise.
  '.claude',
]);
const WALK_EXCLUDE_SET = new Set(WALK_EXCLUDES);

/**
 * The excluded directories that hold the project's own code in another form —
 * vendored copies, build output, generated and scratch trees. Walks skip them
 * as not first-party SOURCE, but what is in them still runs: a reader asking
 * "does anything on the page call this?" must read them
 * (src/modules/performance.js caller index, review of #6978). The rest of
 * WALK_EXCLUDES — version-control metadata, installed dependency trees, tool
 * caches — holds no page of the project's.
 */
const RUNTIME_OUTPUT_DIRS = Object.freeze([
  'dist', 'build', 'out', 'target', 'obj', '.next', '.nuxt', '.svelte-kit',
  '.output', '.vercel', 'public/build', 'vendor', 'coverage', '.coverage', 'tmp', 'temp',
]);

/**
 * What the SECRET modules (`secrets`, `security:secret`) read although the walk
 * excludes it. AI-agent artifacts are secret-bearing files (CLAUDE.md, zero-trust
 * invariants): `.claude/settings.local.json` collects pasted allow-rules and
 * tokens, a transcript holds whatever a tool printed, `.mcp.json` carries the
 * `env` block of every server. Only the two secret modules ask for this list;
 * every other module keeps skipping `.claude` for the reason above.
 *
 *   dirs        directory names read although WALK_EXCLUDES holds them
 *   skipUnder   directory names still skipped INSIDE an included one: agent
 *               worktrees are full copies of the repo, scanned at their real path
 *   files       agent config files at any depth (already collected by extension;
 *               listed so a test pins that they stay in scope)
 *   extensions  extra file types read INSIDE an included dir (transcripts, traces)
 *
 * A file over the scan size ceiling (src/core/scan-limits.js, 1 MiB by default,
 * `.gatetest.json` `maxFileSize`) is not read and is reported as "not checked",
 * transcripts included: they are never silently skipped.
 */
const SECRET_SCAN_INCLUDES = Object.freeze({
  dirs: Object.freeze(['.claude']),
  skipUnder: Object.freeze(['worktrees']),
  files: Object.freeze(['.mcp.json', 'mcp.json']),
  extensions: Object.freeze(['.jsonl', '.ndjson', '.log']),
});

/**
 * Is this repo-relative path (forward slashes) an agent artifact the secret
 * modules read: under an included dir, or one of the included file names?
 * Segment match, never substring (`.claude-notes/` is not `.claude/`).
 * @param {string} relUnix
 * @returns {boolean}
 */
function isSecretScanPath(relUnix) {
  const segs = String(relUnix || '').replace(/\\/g, '/').split('/');
  const base = segs[segs.length - 1];
  if (SECRET_SCAN_INCLUDES.files.includes(base)) return true;
  return segs.slice(0, -1).some((s) => SECRET_SCAN_INCLUDES.dirs.includes(s));
}

/** Is this directory NAME (one path segment, never a path) skipped by every walk? */
function isExcludedDir(name) {
  return WALK_EXCLUDE_SET.has(name);
}

/**
 * Plain words that name build output at a repo's top level and a route or
 * feature folder inside its source tree (`src/app/api/v2/build/engine/stream/`,
 * Nyilo 2026-11-23: five files imported only from there read as orphans).
 */
const SOURCE_NAMED_DIRS = Object.freeze(['build', 'out', 'target']);
/** Directories whose descendants are first-party source by construction. */
const SOURCE_ROOT_DIRS = Object.freeze(['src', 'pages', 'routes']);

/**
 * Is the directory `name`, sitting under the repo-relative ancestors
 * `ancestors` (segments, root first), a SOURCE folder that only shares a build
 * output's name? True only when the evidence is in the path itself: an
 * ancestor `src`, `pages` or `routes`, or an ancestor `app` with at least one
 * folder between it and `name` (a Next app-router route; an Android module's
 * `app/build` has none and stays excluded). Never true for another excluded
 * name (`node_modules`, `dist`, `vendor`).
 * @param {string[]} ancestors
 * @param {string} name
 * @returns {boolean}
 */
function isSourceNamedDir(ancestors, name) {
  if (!SOURCE_NAMED_DIRS.includes(name)) return false;
  const segs = ancestors || [];
  if (segs.some((s) => SOURCE_ROOT_DIRS.includes(s))) return true;
  const app = segs.indexOf('app');
  return app !== -1 && app < segs.length - 1;
}

/**
 * Would a walk skip the directory `name` under `ancestors`? The path-aware
 * form of `isExcludedDir`: one definition for every walker that knows where
 * it is.
 */
function isExcludedDirAt(ancestors, name) {
  return WALK_EXCLUDE_SET.has(name) && !isSourceNamedDir(ancestors, name);
}

/**
 * Directory paths holding test fixtures or demo apps skipped by standalone
 * posture auditors when walking a repository root (never when the user targets
 * a fixture directory directly, because `ancestors` is relative to the root).
 */
function isAuditNonProdDir(ancestors, name) {
  const segs = Array.isArray(ancestors) ? ancestors : [];
  if (name === 'demos' && segs.length === 0) return true;
  if (name === 'fixtures' && segs.length >= 1 && /^(?:tests?|__tests__)$/i.test(segs[segs.length - 1])) return true;
  return false;
}

module.exports = { WALK_EXCLUDES, WALK_EXCLUDE_SET, RUNTIME_OUTPUT_DIRS, SECRET_SCAN_INCLUDES, isSecretScanPath, isExcludedDir, isExcludedDirAt, isAuditNonProdDir, isSourceNamedDir };
