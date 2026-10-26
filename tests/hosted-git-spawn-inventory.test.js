// =============================================================================
// EVERY GIT SPAWN IN src/ IS ROUTED THROUGH THE HOSTED GUARD, OR SAYS WHY NOT
// =============================================================================
// GT-3.10 put an allow-list in front of git (src/core/hosted-mode.js) but only
// BaseModule._exec / _execFile call it; the independent review found ~20 direct
// execSync / execFileSync / spawnSync callers that bypassed it (GT-3.11). This
// test is the tripwire that stops a new one: it reads every file in src/ and
// fails when a git spawn is neither
//
//   - routed: `this._exec('git …')` / `this._execFile('git', …)` in a module, or
//     `gitSync([...], { hosted })` in core code (the guard's own helper); nor
//   - on CLI_ONLY below, with the reason it can never run on a hosted scan.
//
// The scanner runs on the MASKED source (src/core/source-strip.js: comments and
// string bodies blanked, offsets preserved), so a git command in a comment or in
// a message does not count and `// ` inside a URL cannot hide a real call.
//
// What it sees: a call whose FIRST argument is a string/template literal that
// starts with the word `git` (`execSync('git status')`, `spawn('git', args)`,
// `trySh(\`git log\`)`), and an array literal starting `['git', …]`. What it does
// not see: a command assembled in a variable first. The ledger of reasons below
// is therefore also the review checklist; keep it honest.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { stripStringsAndComments } = require('../src/core/source-strip');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

// Callees that ARE the guard: a literal `git` handed to one of these is routing,
// not spawning.
const ROUTED_CALLEES = new Set(['_exec', '_execFile', 'assertHostedExec', 'isAllowedHostedExec', 'gitSync']);
// Callee names that spawn (or wrap a spawn). Deny by default for anything that
// looks like one; `Error('git …')` and `warnOnce('git …')` are messages.
const SPAWN_LIKE = /exec|spawn|fork|sh$|run|git/i;

/**
 * Every git spawn in `source` that is not routed: [{ line, callee, text }].
 * Pure — takes a string, so the test can plant a violation without a file.
 */
function findUnroutedGitSpawns(source) {
  const masked = stripStringsAndComments(source);
  const found = [];
  const re = /([A-Za-z_$][\w$]*)\s*\(\s*(?=['"`])|\[\s*(?=['"`])/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const quoteAt = m.index + m[0].length;
    const callee = m[1] || null;
    const body = source.slice(quoteAt + 1, quoteAt + 6);
    // `git` then a quote (the argv form) or whitespace (the shell-string form);
    // an array literal only counts in the argv form.
    const gitWord = callee ? /^git(['"`]|\s)/.test(body) : /^git['"`]/.test(body);
    if (!gitWord) continue;
    if (callee && (ROUTED_CALLEES.has(callee) || !SPAWN_LIKE.test(callee))) continue;
    found.push({
      line: source.slice(0, m.index).split('\n').length,
      callee: callee || '[',
      text: source.slice(m.index, m.index + 70).split('\n')[0].trim(),
    });
  }
  return found;
}

// -----------------------------------------------------------------------------
// The CLI-ONLY ledger. Each entry is a file whose raw git spawns can never run
// on a hosted scan (a scan of someone else's repository on our box), with the
// reason. A file listed here must still contain a raw git spawn: a stale entry
// fails, so the list cannot rot into a blanket exemption.
// -----------------------------------------------------------------------------
const CLI_ONLY = {
  // The guard itself: `gitSync` is the one raw `execFileSync('git', …)` the
  // rest of src/ routes through (after assertHostedExec and the env scrub).
  'src/core/hosted-mode.js': 'the guard: gitSync is the single raw spawn everything else is routed through',
  // `git clone` of a PR branch into a temp dir: clone is the operation, so it
  // cannot be on the hosted allow-list, and there is no workspace to guard yet.
  // Self-hosted GitHub App server (`npm run app`), not the hosted scan runner.
  'src/app-server.js': 'self-hosted App server: clones the PR branch (`clone` is off the allow-list by design); the hosted runner never loads it',
  // Fix path: clone, checkout -b, add, commit, remote set-url, push with the
  // installation token. Write operations by definition; driven by the fix
  // route / ops script, never by the engine scan, and given no hosted flag.
  'src/core/direct-repair.js': 'fix path: clone/commit/push with a token — write operations, not a scan; no hosted flag exists on it',
  // HostBridge git helper (clone, branch, commit, push for the App-installed
  // fix path). Same family as direct-repair.
  'src/core/github-bridge.js': 'HostBridge fix path: clone/commit/push — write operations, not a scan',
  // `gatetest doctor` (bin/gatetest.js): environment diagnostics on the
  // developer's own machine; reads their repo, never a customer's.
  'src/core/doctor.js': 'CLI `gatetest doctor`: diagnoses the developer\'s own checkout',
  // The local git pre-commit hook (integrations/husky); runs in the developer's tree.
  'src/hooks/pre-commit.js': 'local pre-commit hook in the developer\'s own tree',
  // `gatetest blame` and the MCP blame_regression tool. The engine reaches it
  // only through root-cause.js, which spawns nothing when `hosted` is set
  // (resolveSince returns "not checked") — pinned by hosted-git-guard.test.js.
  'src/core/regression-bisector.js': 'CLI/MCP blame; root-cause.js skips it entirely under hosted (hosted-git-guard.test.js)',
  // `gatetest train` (bin/gatetest-train.js): ingests the developer\'s own
  // session history, and uses the global `-C <repo>` option the hosted
  // allow-list refuses by design.
  'src/core/session-telemetry.js': 'CLI `gatetest train`: reads the developer\'s own history with global -C (refused when hosted by design)',
};

function listSourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (/\.(?:js|cjs|mjs|ts)$/.test(entry.name)) files.push(full);
  }
  return files;
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

describe('GT-3.11: every git spawn in src/ is routed through the hosted guard or on the CLI-only ledger', () => {
  const perFile = new Map();
  for (const file of listSourceFiles(SRC)) {
    const found = findUnroutedGitSpawns(fs.readFileSync(file, 'utf8'));
    if (found.length) perFile.set(rel(file), found);
  }

  it('no unrouted git spawn outside the ledger', () => {
    const offenders = [];
    for (const [file, found] of perFile) {
      if (Object.prototype.hasOwnProperty.call(CLI_ONLY, file)) continue;
      for (const f of found) offenders.push(`${file}:${f.line}  ${f.text}`);
    }
    assert.deepEqual(offenders, [],
      'A git spawn bypasses the hosted guard (src/core/hosted-mode.js). In a module use this._exec / this._execFile; '
      + 'in core code use gitSync(args, { hosted }) and pass `hosted` explicitly. If it can never run on a hosted scan, '
      + 'add the file to CLI_ONLY in this test with the reason.\n  ' + offenders.join('\n  '));
  });

  it('no stale ledger entry: every CLI-only file still has a raw git spawn, and exists', () => {
    for (const file of Object.keys(CLI_ONLY)) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} is on the CLI-only ledger but does not exist`);
      assert.ok(perFile.has(file), `${file} is on the CLI-only ledger but has no raw git spawn left: remove the entry`);
      assert.ok(CLI_ONLY[file].length > 20, `${file}: the ledger entry needs a real reason`);
    }
  });

  it('the scanner reads the tree it claims to: the routed callers are seen as routed, not invisible', () => {
    // Positive control: the files this change routed contain git calls, and the
    // scanner finds none unrouted in them. Were the scanner blind, it would find
    // none in the ledger files either — and that is asserted just above.
    for (const file of ['src/modules/pr-quality.js', 'src/modules/pr-size.js', 'src/core/diff-base.js', 'src/core/runner.js']) {
      assert.ok(fs.readFileSync(path.join(ROOT, file), 'utf8').includes('git'), `${file} should mention git`);
      assert.equal(perFile.has(file), false, `${file} still has an unrouted git spawn`);
    }
  });
});

describe('GT-3.11: control pair for the scanner itself', () => {
  it('FIRES on a planted unrouted `execSync(\'git status\')`', () => {
    const planted = [
      "const { execSync } = require('child_process');",
      'class M {',
      '  run() {',
      "    return execSync('git status', { cwd: this.root });",
      '  }',
      '}',
    ].join('\n');
    const found = findUnroutedGitSpawns(planted);
    assert.equal(found.length, 1);
    assert.equal(found[0].callee, 'execSync');
    assert.equal(found[0].line, 4);
  });

  it('FIRES on every other spawn shape: argv, spawn, template, wrapper, multi-line, array literal', () => {
    for (const planted of [
      "execFileSync('git', ['status'])",
      "require('child_process').execFileSync('git', args, {})",
      "spawnSync(\"git\", ['diff'])",
      'exec(`git log ${n}`)',
      "safeExec('git diff HEAD~1..HEAD', cwd)",
      "trySh('git rev-parse --git-dir')",
      "execFileSync(\n  'git',\n  ['log'],\n)",
      "const fs = require('fs'); spawn('git', args)",
      "const url = 'https://x.io/a'; execSync('git status')",
      "child.spawn(['git', 'status'])",
    ]) {
      assert.equal(findUnroutedGitSpawns(planted).length, 1, `missed: ${planted}`);
    }
  });

  it('is QUIET on the routed shapes and on text that only mentions git', () => {
    for (const quiet of [
      "this._execFile('git', ['status'], { cwd })",
      "this._exec('git diff --name-only HEAD', { cwd })",
      "gitSync(['status'], { hosted, cwd })",
      "assertHostedExec('git', args)",
      "// execSync('git status') in a comment",
      '/* execFileSync(\'git\', args) */',
      "const msg = \"execSync('git status')\";",
      "throw new Error(`git ${args[0]} failed`)",
      "warnOnce(`git log failed: ${err.message}`)",
      "const COMMANDS = ['git diff', 'git grep'];",
      "const vcs = ['gitlab', 'github'];",
      "console.log('git status')",
    ]) {
      assert.deepEqual(findUnroutedGitSpawns(quiet), [], `false positive: ${quiet}`);
    }
  });
});

module.exports = { findUnroutedGitSpawns };
