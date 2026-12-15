#!/usr/bin/env node
/**
 * AI CI-fixer — watches for failing CI runs, asks Claude what's wrong,
 * opens a PR with the proposed fix, and runs the gate against it.
 *
 * ACTIVATION: The fixer activates automatically when `ANTHROPIC_API_KEY`
 * is set as a repo secret — customer brings their own key, the presence
 * of the key IS the opt-in. The `GATETEST_AI_CI_FIXER` repository variable
 * is now an OPT-OUT escape hatch: set it to `"0"` to explicitly disable
 * even when the key is present (useful if a customer is burning through
 * tokens). Any other value (including `"1"` or unset) leaves the fixer
 * enabled.
 *
 * Inputs (env vars):
 *   ANTHROPIC_API_KEY   — required, fail-closed if missing
 *   GITHUB_TOKEN        — required (provided by Actions)
 *   GITHUB_REPOSITORY   — owner/repo (provided by Actions context)
 *   WORKFLOW_RUN_ID     — the failed workflow run id
 *   MAX_FIX_ATTEMPTS    — default 3
 *   CLAUDE_MODEL        — default claude-sonnet-5 (cheap + capable enough)
 *   GATETEST_AI_CI_FIXER — optional; "0" disables, anything else is a no-op
 *
 * Failure-mode philosophy: NEVER block CI. If anything goes wrong (no API
 * key, GitHub rate-limit, Claude returns nonsense), log it and exit 0.
 *
 * Most of the work lives in lib/ai-ci-fixer-core.js so this file stays
 * under the pr-size hard-cap (500 lines / file). This script is the
 * orchestrator + CLI entry only.
 */

'use strict';

const path = require('path');
const os = require('os');
const core = require('../lib/ai-ci-fixer-core');
const diagnoseLib = require('../lib/ai-ci-fixer-diagnose');
const proofLib = require('../lib/ai-ci-fixer-proof');
const { runMetered } = require('../src/core/ci-fix-spend');
const { screenPatches } = require('../src/core/patch-security-screen');

// Flywheel layers: deterministic fixers tried BEFORE paying for Claude, plus
// the two layers that learn from a Claude win.
//
//   distill   - src/core/auto-distill.js: turns a templatey Claude fix into a
//               recipe in the local store and, when GATETEST_RECIPE_STORE_URL
//               is set (the Action's share-learnings / recipe-store-url
//               inputs), PUTs it to that store.
//   telemetry - src/core/fix-telemetry.js: which layer handled each attempt.
//   astFixer / ruleFixer - website/app/lib (AST needs @babel/*). NOT shipped.
//
// distill and telemetry live in src/core, which ships in @gatetest/cli, so
// they load here on every install. The AST and rule fixers stay out: this
// file ships in the tarball and must not reach into website/ (KI #74: a
// wrapped require of a file that is not there turned "not installed" into
// "found nothing" for months; tests/lib-shims.test.js guards it). A caller
// that has them injects them as `deps.flywheel`; tryFlywheel skips a layer
// that is absent and the log says so.
const DETERMINISTIC_NOT_SHIPPED = 'flywheel: AST and rule fixers not run (they live in website/app/lib, which @gatetest/cli does not ship); recipe distill + telemetry are on';

// Local recipe store. Outside the repo on purpose: openFixPr runs `git add -A`,
// so a store under the working tree would be committed into the fix PR.
function defaultRecipeStorePath() {
  return path.join(os.homedir(), '.gatetest', 'recipes', 'ci-fix-recipes.json');
}

function loadFlywheel({ recipeStorePath } = {}) {
  let distill, telemetry;
  try {
    distill   = require('../src/core/auto-distill');
    telemetry = require('../src/core/fix-telemetry');
  } catch (err) {
    // src/core ships beside this file; reaching here is a broken install,
    // not "nothing to learn". Say so instead of returning a quiet empty.
    core.logErr('flywheel: src/core/auto-distill or fix-telemetry failed to load; recipe distill and telemetry OFF', err);
    return { available: false, reason: `flywheel not run: src/core failed to load (${err && err.message})` };
  }
  return {
    available: true,
    astFixer: null,
    ruleFixer: null,
    distill,
    telemetry,
    recipeStorePath: recipeStorePath || defaultRecipeStorePath(),
    reason: DETERMINISTIC_NOT_SHIPPED,
  };
}

const USAGE = `\
ai-ci-fixer — watches for failing CI runs and proposes a Claude-generated fix.

Usage:
  gatetest ci-fix                          log mode: repair a FAILED workflow run
  gatetest ci-fix --from-report [<path>]   report mode: repair the blocking findings
                                           of a gate report (what action.yml runs)
  node scripts/ai-ci-fixer.js              (same code, from a source checkout)

Environment:
  ANTHROPIC_API_KEY   Required. If missing, the fixer exits 0 (disabled).
  GITHUB_TOKEN        Required — the job token of the git host.
  GITHUB_REPOSITORY   owner/repo
  GITHUB_API_URL      The git host's REST API (GitHub or Gluecron), or
                      GITHUB_SERVER_URL to derive it. Neither → disabled.
  WORKFLOW_RUN_ID     Log mode: numeric id of the failed workflow run.
                      Report mode: optional (GITHUB_RUN_ID names the branch).
  GATETEST_FIX_REPORT Report mode without the flag: path to the gate's JSON
                      report (default .gatetest/reports/gatetest-report-latest.json
                      when the flag is given with no path).
  GATETEST_FIX_SUITE  Report mode: suite the verification re-run uses
                      (the Action passes its own suite input; default quick).
  MAX_FIX_ATTEMPTS    Default 3.
  CLAUDE_MODEL        Default ${core.DEFAULT_MODEL}.

The fixer NEVER blocks CI. On any error it logs and exits 0.
`;

// ── Helpers exclusive to the orchestrator ───────────────────────────────────

// Open a PR for applied patches; rotates ai-fix/<runId>-attempt-2..10 on branch collision.
async function openFixPr({ token, repo, runId, runUrl, logExcerpt, attempt, model, baseRef, git: _git, transport, apiBase, diagnosis, patches, proofMarkdown, unstage = [] }) {
  const free = await core.findFreeBranchName({ token, repo, baseRunId: runId, transport, apiBase });
  if (!free) {
    core.log(`branch ai-fix/${runId} and all attempt-2..${core.MAX_BRANCH_ATTEMPTS} variants are taken — giving up on PR`);
    return { status: 'all-branches-taken' };
  }
  const { branch, attemptNumber } = free;
  if (attemptNumber > 1) {
    core.log(`branch ai-fix/${runId} already exists; rotating to ${branch}`);
  }

  _git(['config', 'user.name',  'gatetest-ai-fixer[bot]']);
  _git(['config', 'user.email', 'gatetest-ai-fixer@users.noreply.github.com']);

  const checkout = _git(['checkout', '-B', branch]);
  if (!checkout.ok) core.logErr('git checkout failed', new Error(checkout.stderr));

  const add = _git(['add', '-A']);
  if (!add.ok) core.logErr('git add failed', new Error(add.stderr));
  // Report mode runs in the customer's checkout, where the gate has just
  // written its own reports under .gatetest/. They are not part of the fix.
  for (const dir of unstage) _git(['reset', '-q', '--', dir]);

  const commit = _git(['commit', '-m', `AI CI-fixer: repair workflow run ${runUrl} (attempt ${attempt})`]);
  if (!commit.ok) {
    core.logErr('git commit failed (maybe no changes?)', new Error(commit.stderr));
    return { status: 'no-changes', error: commit.stderr || 'git commit failed' };
  }

  // Branch is guaranteed free (we just checked the remote) so a plain push
  // is safe. `--force-with-lease` is unnecessary now and could surprise a
  // user who happened to push from elsewhere — drop it.
  const push = _git(['push', '-u', 'origin', branch]);
  if (!push.ok) {
    core.logErr('git push failed', new Error(push.stderr));
    return { status: 'push-failed', error: push.stderr || 'git push failed' };
  }

  const titleSuffix = attemptNumber > 1 ? ` (attempt ${attemptNumber})` : '';
  // Surface the diagnosis confidence in the PR title so reviewers can triage
  // the queue at a glance — high-confidence merges first, low-confidence
  // ones get human attention. No prefix if no diagnosis available.
  let titlePrefix = '';
  if (diagnosis && diagnosis.confidence > 0) {
    if (diagnosis.confidence >= 4) titlePrefix = '[High confidence] ';
    else if (diagnosis.confidence === 3) titlePrefix = '[Review] ';
    else titlePrefix = '[Needs review] ';
  }
  const prResp = await core.createPullRequest({
    token, repo, head: branch, base: baseRef || 'main',
    title: `${titlePrefix}AI CI-fixer: repair workflow run #${runId}${titleSuffix}`,
    body:  core.buildPrBody({ runUrl, logExcerpt, attempt, model, diagnosis, patches, proofMarkdown }),
    opts:  { transport, apiBase },
  });
  // GitHub returns 201 on a freshly-created PR; surface any non-201 error to the fallback-issue path.
  if (!prResp || prResp.status !== 201) {
    const apiMsg = (prResp && prResp.body && typeof prResp.body === 'object' && prResp.body.message)
      ? prResp.body.message
      : (prResp && typeof prResp.raw === 'string' ? prResp.raw.slice(0, 500) : 'unknown error');
    const httpStatus = prResp && typeof prResp.status === 'number' ? prResp.status : 0;
    core.logErr(`PR creation rejected by GitHub (HTTP ${httpStatus})`, new Error(apiMsg));
    return { status: 'pr-failed', httpStatus, error: apiMsg };
  }
  return { status: 'pr-opened', pr: prResp.body, httpStatus: prResp.status };
}

/**
 * Build the issue strings the flywheel layers' `matches(issue)` predicates
 * will see. The transforms keyword-match on issue text (e.g. /rejectUnauthorized/,
 * /js-httponly-false/). The CI log naturally contains both the GateTest
 * rule keys and the human messages, so the log excerpt itself is the most
 * faithful issue stream we can build — every transform that's relevant
 * will fire, every irrelevant one will miss. This closes the "AST/Rule
 * short-circuited on empty issues" bug Agent G surfaced.
 */
function issuesFromLog(logExcerpt, filePath) {
  if (typeof logExcerpt !== 'string' || logExcerpt.length === 0) return [filePath];
  // Pass each non-blank line as a separate issue. Most transforms' matches
  // predicates run on a single line of context; passing the whole log as
  // one string also works but per-line is friendlier to predicates that
  // anchor on line boundaries.
  const lines = logExcerpt.split('\n').map((l) => l.trim()).filter(Boolean);
  // Keep it bounded so a 200-line excerpt doesn't make the rule fixer
  // iterate 200x per file.
  return lines.slice(0, 80);
}

// A deterministic layer counts only when its entry point is a function: the
// shipped default has neither (both null), and an injected caller may have one.
function astLayer(flywheel) {
  const a = flywheel && flywheel.astFixer;
  return a && typeof a.applyAstTransforms === 'function' ? a : null;
}
function ruleLayer(flywheel) {
  const r = flywheel && flywheel.ruleFixer;
  return r && typeof r.tryRuleBasedFix === 'function' ? r : null;
}
function hasDeterministicLayer(flywheel) {
  return !!(flywheel && flywheel.available && (astLayer(flywheel) || ruleLayer(flywheel)));
}

/**
 * Try deterministic flywheel layers (AST + Rule) per-file BEFORE Claude.
 * Returns the patch list (possibly empty) and a flag of whether any
 * layer fired. Telemetry is recorded for every attempt regardless of
 * outcome — see `src/core/fix-telemetry.js`.
 *
 * Each failing file is tried independently. A win on one file is kept
 * even if other files still need Claude — the orchestrator concatenates
 * the deterministic wins with the eventual Claude patches.
 */
function tryFlywheel({ files, repoRoot, flywheel, logExcerpt }) {
  if (!hasDeterministicLayer(flywheel)) return { patches: [], filesHandled: new Set() };
  const astFixer  = astLayer(flywheel);
  const ruleFixer = ruleLayer(flywheel);

  const patches = [];
  const filesHandled = new Set();
  const issues = issuesFromLog(logExcerpt || '', '');

  for (const f of files) {
    const filePath = path.isAbsolute(f.path) ? f.path : path.join(repoRoot, f.path);
    const content = f.content;
    if (typeof content !== 'string' || content.length === 0) continue;

    // AST layer — operates on JS/TS only. In CI-log mode we use
    // applyAstTransforms (not tryAstFix) because the CI log contains many
    // non-issue lines (file paths, stack frames, prose) that don't match
    // any transform. tryAstFix's "any unhandled = fall through" contract
    // is right for curated issue lists but wrong for raw log excerpts.
    // Here we accept any successfully applied transform, regardless of
    // how many log lines were "unhandled" — those are noise, not bugs.
    if (astFixer && astFixer.isJsOrTs && astFixer.isJsOrTs(filePath)) {
      const t0 = Date.now();
      try {
        const ast = astFixer.applyAstTransforms(content, filePath, issues);
        if (ast && ast.content !== content && ast.handled && ast.handled.length > 0) {
          patches.push({ file: f.path, content: ast.content, source: 'flywheel/ast' });
          filesHandled.add(f.path);
          recordTelemetry(flywheel, { layer: 'ast', success: true, file: f.path, durationMs: Date.now() - t0 });
          core.log(`  flywheel/ast: fixed ${f.path} (${ast.handled.length} transform(s))`);
          continue;
        }
        recordTelemetry(flywheel, { layer: 'ast', success: false, file: f.path, durationMs: Date.now() - t0 });
      } catch (err) {
        core.logErr(`  flywheel/ast crash on ${f.path}`, err);
        recordTelemetry(flywheel, { layer: 'ast', success: false, file: f.path, durationMs: Date.now() - t0, reason: 'crash' });
      }
    }

    // Rule layer — language-agnostic regex.
    if (!ruleFixer) continue;
    const t0 = Date.now();
    try {
      const fixed = ruleFixer.tryRuleBasedFix(content, filePath, issues);
      if (fixed && fixed !== content) {
        patches.push({ file: f.path, content: fixed, source: 'flywheel/rule' });
        filesHandled.add(f.path);
        recordTelemetry(flywheel, { layer: 'rule', success: true, file: f.path, durationMs: Date.now() - t0 });
        core.log(`  flywheel/rule: fixed ${f.path}`);
        continue;
      }
      recordTelemetry(flywheel, { layer: 'rule', success: false, file: f.path, durationMs: Date.now() - t0 });
    } catch (err) {
      core.logErr(`  flywheel/rule crash on ${f.path}`, err);
      recordTelemetry(flywheel, { layer: 'rule', success: false, file: f.path, durationMs: Date.now() - t0, reason: 'crash' });
    }
  }

  return { patches, filesHandled };
}

function recordTelemetry(flywheel, entry) {
  if (!flywheel || !flywheel.available || !flywheel.telemetry) return;
  try { flywheel.telemetry.recordFixAttempt({ ...entry, issueRuleKey: 'ci-failure', module: 'ai-ci-fixer' }); }
  catch { /* error-ok — telemetry is best-effort; the fix result is already returned */ }
}

/**
 * After a Claude fix passes the gate, distill it into a recipe so the next
 * time the same pattern fires, the recipe-store layer can serve it for
 * free. Honest scope: only distills when the diff is "templatey" per
 * the auto-distill heuristic. When GATETEST_RECIPE_STORE_URL is set in `env`,
 * auto-distill also PUTs each NEW recipe there; this resolves once every such
 * push has settled (each bounded by recipe-store-remote's own 10 s timeout),
 * because `gatetest ci-fix` calls process.exit as soon as the fixer returns
 * and would otherwise kill the PUT mid-flight. Never rejects.
 *
 * @returns {Promise<{ written: number, pushed: number, synced: number }>}
 */
async function distillClaudeWins(flywheel, patches, originalContents, model, env) {
  const tally = { written: 0, pushed: 0, synced: 0 };
  if (!flywheel || !flywheel.available || !flywheel.distill) return tally;
  const pending = [];
  for (const p of patches) {
    const original = originalContents[p.file];
    if (!original) continue;
    try {
      const r = flywheel.distill.distillClaudeFix({
        issue: { ruleKey: 'ci-failure', module: 'ai-ci-fixer', file: p.file },
        originalContent: original,
        patchedContent: p.content,
        // Without a store path distillClaudeFix returns 'no-store-path' and
        // writes nothing, which is what every call here did before.
        recipeStorePath: flywheel.recipeStorePath,
        originalModel: model,
        provenance: { originalModel: model, originalRuleKey: 'ci-failure' },
        env: env || process.env,
      });
      if (r && r.written) tally.written += 1;
      if (r && r.remoteSync && typeof r.remoteSync.then === 'function') {
        tally.pushed += 1;
        pending.push(Promise.resolve(r.remoteSync).then((ok) => { if (ok) tally.synced += 1; }, () => {})); // error-ok: remoteSync never rejects; this keeps one bad push from failing the tally
      }
    } catch (err) {
      core.logErr(`auto-distill on ${p.file}`, err);
    }
  }
  if (pending.length) await Promise.all(pending);
  if (tally.written || tally.pushed) {
    core.log(`auto-distill: ${tally.written} new recipe(s)` + (tally.pushed ? `; recipe store accepted ${tally.synced}/${tally.pushed}` : ''));
  }
  return tally;
}

/** Fail-closed env-exfil screen before any candidate patch touches disk or runs the gate. */
function screenCandidatePatches(patches, originalContents, attempt, deps) {
  const verdict = screenPatches(patches, originalContents, { screenFn: deps && deps.screenPatch, timeoutMs: deps && deps.screenTimeoutMs });
  if (verdict.ok) return null;
  const why = verdict.withheld.map((w) => `${w.file || '<unknown>'}: ${w.reason}`).join('; ');
  core.log(`attempt ${attempt}: security screen withheld patch (${why})`);
  return { ok: false, patches: [], error: new Error(`Security screen withheld patch on attempt ${attempt}: ${why}`) };
}

/** Judge green-gate patches with the fake-fix detector; roll back symptom patches. */
function judgeGreenAttempt({ patches, gate, originalContents, attempt, deps, extra = {} }) {
  const verdict = proofLib.judgePatches(patches, originalContents);
  if (verdict.withheld.length > 0) {
    deps.git(['checkout', '--', '.']);
    const why = verdict.withheld.map((w) => `${w.file}: ${w.reason}`).join('; ');
    core.log(`attempt ${attempt}: gate green but the patch is a symptom patch — withheld (${why})`);
    return { ok: false, patches, gate, error: new Error(`Symptom patch withheld on attempt ${attempt}: ${why}`) };
  }
  return { ok: true, patches, gate, fixProof: verdict.proof, ...extra };
}

/**
 * Try one fix-attempt: flywheel deterministic layers → Claude (if needed)
 * → apply → run gate → symptom-patch check. Returns { ok, patches, gate,
 * fixProof, error }.
 */
async function tryAttempt({ cfg, files, logExcerpt, attempt, deps }) {
  // Capture original contents per-file for auto-distill after a Claude win.
  const originalContents = {};
  for (const f of files) originalContents[f.path] = f.content;

  // ── Layer 1+2: flywheel (AST + Rule) ──
  let allPatches = [];
  let claudeNeeded = files;
  if (hasDeterministicLayer(deps.flywheel)) {
    const flywheelResult = tryFlywheel({ files, repoRoot: deps.repoRoot, flywheel: deps.flywheel, logExcerpt });
    allPatches = flywheelResult.patches;
    claudeNeeded = files.filter((f) => !flywheelResult.filesHandled.has(f.path));
    core.log(`attempt ${attempt}: flywheel handled ${allPatches.length}/${files.length} file(s); ${claudeNeeded.length} need Claude`);

    // If flywheel handled everything, screen + apply + try the gate without paying Claude.
    if (claudeNeeded.length === 0 && allPatches.length > 0) {
      const blocked = screenCandidatePatches(allPatches, originalContents, attempt, deps);
      if (blocked) return blocked;
      if (attempt > 1) deps.git(['checkout', '--', '.']);
      const written = core.applyPatches(allPatches, deps.repoRoot);
      core.log(`attempt ${attempt}: applied ${written.length} flywheel patch(es), no Claude call`);
      const gateResult = deps.gate();
      if (gateResult.ok) {
        const judged = judgeGreenAttempt({ patches: allPatches, gate: gateResult, originalContents, attempt, deps, extra: { flywheelOnly: true } });
        if (judged.ok) return judged;
      }
      // Flywheel patches didn't make the gate green — roll back and fall through to Claude on ALL files.
      deps.git(['checkout', '--', '.']);
      allPatches = [];
      claudeNeeded = files;
      core.log(`attempt ${attempt}: flywheel patches didn't pass gate — falling through to Claude`);
    }
  }

  // ── Layer 4: Claude ──
  // Note: recipes are WRITTEN from here (distillClaudeWins below) but not
  // READ back yet: replaying one needs the gate's structured findings, which
  // the CI log doesn't give us. The scan/fix route (website/app/lib/try-fix)
  // and `gatetest --fix` (src/core/cli-fix-orchestrator) are the readers.
  const user = core.buildClaudePrompt(logExcerpt, claudeNeeded);
  let responseText;
  const t0 = Date.now();
  try {
    responseText = await deps.callClaude({
      apiKey:    cfg.apiKey,
      model:     cfg.model,
      system:    core.CLAUDE_SYSTEM_PROMPT,
      user,
      timeoutMs: core.CLAUDE_TIMEOUT_MS,
      transport: deps.transport,
    });
  } catch (err) {
    core.logErr(`Claude call attempt ${attempt}`, err);
    recordTelemetry(deps.flywheel, { layer: 'claude', success: false, file: '<batch>', durationMs: Date.now() - t0, reason: 'call-failed', model: cfg.model });
    return { ok: false, patches: [], error: err };
  }

  // Pass the file allowlist so parseClaudeResponse rejects any smuggled
  // file path Claude tries to write that wasn't in the original ask.
  const claudePatches = core.parseClaudeResponse(responseText, claudeNeeded);
  if (claudePatches.length === 0) {
    core.log(`attempt ${attempt}: unparseable / GIVE_UP response`);
    recordTelemetry(deps.flywheel, { layer: 'claude', success: false, file: '<batch>', durationMs: Date.now() - t0, reason: 'unparseable', model: cfg.model });
    return { ok: false, patches: [] };
  }

  // Merge flywheel patches + Claude patches. Claude wins on overlap (it saw
  // the more complete log context). Both layers now emit `{file, content}`
  // — the previous mismatch (flywheel emitted `path`, Claude emitted `file`)
  // collapsed every Claude patch onto the same `undefined` Map key,
  // silently dropping all but the last fix in the batch.
  const byPath = new Map();
  for (const p of allPatches) byPath.set(p.file, p);
  for (const p of claudePatches) byPath.set(p.file, { ...p, source: p.source || 'claude' });
  const patches = [...byPath.values()];

  const blocked = screenCandidatePatches(patches, originalContents, attempt, deps);
  if (blocked) {
    recordTelemetry(deps.flywheel, { layer: 'claude', success: false, file: '<batch>', durationMs: Date.now() - t0, reason: 'security-screen-withheld', model: cfg.model });
    return blocked;
  }

  if (attempt > 1) deps.git(['checkout', '--', '.']);

  const written = core.applyPatches(patches, deps.repoRoot);
  core.log(`attempt ${attempt}: applied ${written.length} patch(es) (${allPatches.length} flywheel + ${claudePatches.length} Claude)`);

  const gateResult = deps.gate();

  // Distill only a Claude fix the gate passed. Recipes are really written
  // now and, with share-learnings on, PUT to a store other repos read; a
  // patch that left the gate red is not a fix to teach anyone. Awaited so
  // the PUT finishes before `gatetest ci-fix` exits the process.
  if (claudePatches.length > 0) {
    if (gateResult.ok) await distillClaudeWins(deps.flywheel, claudePatches, originalContents, cfg.model, deps.env);
    recordTelemetry(deps.flywheel, { layer: 'claude', success: gateResult.ok, file: '<batch>', durationMs: Date.now() - t0, model: cfg.model });
  }

  if (!gateResult.ok) return { ok: false, patches, gate: gateResult };
  return judgeGreenAttempt({ patches, gate: gateResult, originalContents, attempt, deps });
}

// ── Failure-set sources ─────────────────────────────────────────────────────

/**
 * Report mode: load the gate report and build the failure set from its
 * blocking findings. Returns `{ status }` (exit 0, with the line that says
 * why nothing was attempted) or the source for the shared fix loop.
 */
function reportSource({ reportPath, repoRoot, env = process.env }) {
  const resolved = reportPath === true ? core.defaultReportPath(repoRoot) : reportPath;
  const shown = path.relative(repoRoot, path.resolve(repoRoot, resolved)) || resolved;
  const loaded = core.loadReportFindings(resolved, repoRoot);
  if (loaded.state === 'not-checked') {
    core.log(`not checked: ${loaded.reason} — nothing to repair from`);
    return { status: 'no-report', reason: loaded.reason };
  }
  const fresh = core.checkReportFresh(resolved, repoRoot, env);
  if (fresh.state === 'stale') {
    core.log(`not checked: ${fresh.reason} — nothing to repair from`);
    return { status: 'stale-report', reason: fresh.reason };
  }
  if (fresh.state === 'unknown') core.log(`report age not checked: ${fresh.reason}`);
  if (loaded.state === 'clean') {
    core.log(`gate report ${shown} has no blocking findings — nothing to repair, no model call made`);
    return { status: 'no-blocking-findings' };
  }
  const set = core.failureSetFromFindings(loaded.findings);
  core.log(`gate report ${shown}: ${loaded.findings.length} blocking finding(s) in ${set.files.length} file(s)`);
  if (set.repoWide > 0) core.log(`${set.repoWide} repo-wide finding(s) name no file and cannot be patched by file — left for a human`);
  if (set.filesBeyondCap > 0) core.log(`${set.filesBeyondCap} more file(s) with blocking findings are not attempted this run (cap ${core.MAX_REPORT_FILES} files)`);
  const files = core.readFilesForClaude(set.files, repoRoot);
  if (files.length === 0) {
    core.log('no readable file named by a blocking finding — exiting 0');
    return { status: 'no-files' };
  }
  return { reportPath: shown, logExcerpt: set.logExcerpt, files };
}

/**
 * pull_request events: `actions/checkout` leaves the MERGE ref checked out, so
 * the fix branch must be cut from the PR's own head commit or the fix PR would
 * carry the base branch's changes. Move the tree to that commit (fetching it
 * if the shallow checkout lacks it) and keep only the files whose content is
 * identical there: a finding's line came from the merge ref, and a file the
 * base side also changed cannot take the patch cleanly. Never throws.
 *
 * @returns {{ state: 'on-head'|'moved'|'not-checked', files: object[], origSha?: string, reason?: string }}
 */
function moveToPrHead({ head, files, repoRoot, git }) {
  const cur = git(['rev-parse', 'HEAD']);
  const origSha = (cur.stdout || '').trim();
  if (!cur.ok || !origSha) return { state: 'not-checked', files: [], reason: 'could not read the checked-out commit' };
  if (origSha === head.sha) return { state: 'on-head', files, origSha };
  if (!git(['cat-file', '-e', `${head.sha}^{commit}`]).ok) {
    const fetched = git(['fetch', '--no-tags', '--depth=1', 'origin', head.sha]);
    if (!fetched.ok) return { state: 'not-checked', files: [], reason: `could not fetch the PR head ${head.sha.slice(0, 12)} (${(fetched.stderr || '').trim().slice(0, 200)})` };
  }
  const merged = new Map(files.map((f) => [f.path, f.content]));
  const co = git(['checkout', '-q', '--detach', head.sha]);
  if (!co.ok) return { state: 'not-checked', files: [], reason: `could not check out the PR head ${head.sha.slice(0, 12)} (${(co.stderr || '').trim().slice(0, 200)})` };
  const onHead = core.readFilesForClaude(files.map((f) => f.path), repoRoot);
  const kept = onHead.filter((f) => merged.get(f.path) === f.content);
  for (const f of files) {
    if (!kept.some((k) => k.path === f.path)) core.log(`not attempted: ${f.path} differs between the merge ref and the PR head (the base branch changed it), so the finding's line may not match and the patch may not apply cleanly`);
  }
  return { state: 'moved', files: kept, origSha };
}

/** Run url + base branch for a report-mode PR, from the job's own env — no run fetch. */
function withRunInfo(source, cfg, env) {
  return {
    ...source,
    runUrl:  cfg.serverUrl ? `${cfg.serverUrl}/${cfg.repo}/actions/runs/${cfg.runId}` : `run #${cfg.runId}`,
    baseRef: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || 'main',
  };
}

/** Log mode: fetch the failed run's log and pick the failing files from it. */
async function logSource({ cfg, repoRoot, transport }) {
  let runResp, logsResp;
  try {
    runResp = await core.fetchWorkflowRun(cfg.token, cfg.repo, cfg.runId, { transport, apiBase: cfg.apiBase });
    if (core.isRateLimited(runResp)) { core.log('GitHub API rate-limited — exiting 0'); return { status: 'rate-limited' }; }
    if (runResp.status !== 200)      { core.log(`could not fetch run (${runResp.status}) — exiting 0`); return { status: 'no-run' }; }

    logsResp = await core.fetchWorkflowLogs(cfg.token, cfg.repo, cfg.runId, { transport, apiBase: cfg.apiBase });
    if (logsResp && logsResp.response && core.isRateLimited(logsResp.response)) {
      core.log('GitHub API rate-limited fetching logs — exiting 0');
      return { status: 'rate-limited' };
    }
  } catch (err) {
    core.logErr('fetching workflow data', err);
    return { status: 'github-error' };
  }

  // The host's own link first; else built on the job's server URL — never
  // a link to a host other than the one this run lives on.
  const runUrl     = runResp.body?.html_url
    || (cfg.serverUrl ? `${cfg.serverUrl}/${cfg.repo}/actions/runs/${cfg.runId}` : `run #${cfg.runId}`);
  const logExcerpt = core.tailLines(logsResp.text || '', core.MAX_LOG_LINES);

  // Identify failing files
  const failingPaths = core.extractFailingFiles(logExcerpt, repoRoot);
  core.log(`identified ${failingPaths.length} failing file(s) from log`);
  const files = core.readFilesForClaude(failingPaths, repoRoot);
  if (files.length === 0) {
    core.log('no readable failing files identified — exiting 0');
    return { status: 'no-files' };
  }
  return { runUrl, logExcerpt, files, baseRef: runResp.body?.head_branch || 'main' };
}

// ── Orchestrator ────────────────────────────────────────────────────────────

/**
 * End-to-end orchestrator. All branches return cleanly — the fixer NEVER
 * blocks CI. Returns {status, reason} for callers/tests.
 */
async function runFixer(deps = {}) {
  const ctx = {};
  try { return await runFixerCore(deps, ctx); }
  finally { if (ctx.restore) ctx.restore(); }
}

async function runFixerCore(deps, ctx) {
  const env       = deps.env       || process.env;
  const repoRoot  = deps.repoRoot  || process.cwd();
  const transport = deps.transport || null;
  const _git      = deps.git       || ((args, opts) => core.git(args, repoRoot, { ...opts, runner: deps.runner }));
  let   _gate     = deps.gate      || ((opts) => core.runGate(repoRoot, { ...opts, runner: deps.runner }));
  const _callClaude = deps.callClaude || core.callClaude;

  // Report mode (KI #120): the failure set is the gate's own report, not a
  // CI log. The Action's job is still in progress, so there is no failed-job
  // log to fetch. Everything after this block is shared by both modes.
  const reportPath = deps.fromReport !== undefined ? deps.fromReport : (env.GATETEST_FIX_REPORT || null);
  const reportMode = Boolean(reportPath);
  let source;
  let reportGateInfo;
  if (reportMode) {
    source = reportSource({ reportPath, repoRoot, env });
    if (source.status) return source;
  }
  const cfg = core.readEnv(env, { reportMode });
  if (!cfg.ok) {
    core.log(cfg.reason);
    return { status: 'disabled', reason: cfg.reason };
  }
  if (reportMode) {
    core.log(`starting fixer for ${cfg.repo} from gate report ${source.reportPath} (model: ${cfg.model}, maxAttempts: ${cfg.maxAttempts})`);
    source = withRunInfo(source, cfg, env);
    const prHead = core.readPullRequestHead(env);
    const refusal = core.forkRefusal(prHead);
    if (refusal) {
      core.log(refusal);
      return { status: 'fork-pr', reason: refusal };
    }
    if (prHead) {
      const moved = moveToPrHead({ head: prHead, files: source.files, repoRoot, git: _git });
      if (moved.state === 'not-checked') {
        core.log(`not checked: ${moved.reason} — no fix branch is cut from the merge ref`);
        return { status: 'pr-head-unavailable', reason: moved.reason };
      }
      if (moved.state === 'moved') {
        core.log(`fix branch is cut from the PR head ${prHead.sha.slice(0, 12)}, not the merge ref ${moved.origSha.slice(0, 12)}`);
        ctx.restore = () => {
          const back = _git(['checkout', '-q', '--detach', moved.origSha]);
          if (!back.ok) core.log(`workspace left on the PR head: could not return to ${moved.origSha.slice(0, 12)} (${(back.stderr || '').trim().slice(0, 120)})`);
        };
      }
      if (moved.files.length === 0) return { status: 'no-files' };
      source = { ...source, files: moved.files, baseRef: prHead.ref };
    }
    reportGateInfo = proofLib.reportGate(env.GATETEST_FIX_SUITE, source.files.map((f) => f.path));
    if (!deps.gate) _gate = () => core.runReportGate(repoRoot, { files: source.files.map((f) => f.path), suite: env.GATETEST_FIX_SUITE || 'quick', runner: deps.runner });
  } else {
    core.log(`starting fixer for ${cfg.repo} run #${cfg.runId} (model: ${cfg.model}, maxAttempts: ${cfg.maxAttempts})`);
    source = await logSource({ cfg, repoRoot, transport });
    if (source.status) return source;
  }
  const { runUrl, logExcerpt, files, baseRef } = source;

  // Attempt loop — wire the flywheel so deterministic layers fire BEFORE
  // paying for Claude. Tests can override via `deps.flywheel`.
  const flywheel = deps.flywheel !== undefined ? deps.flywheel : loadFlywheel({ recipeStorePath: deps.recipeStorePath });
  if (!flywheel || !flywheel.available) core.log((flywheel && flywheel.reason) || 'flywheel not run');
  else if (!hasDeterministicLayer(flywheel)) core.log(flywheel.reason || DETERMINISTIC_NOT_SHIPPED);
  if (flywheel && flywheel.available && flywheel.distill) {
    core.log(env.GATETEST_RECIPE_STORE_URL
      ? 'auto-distill: on; new recipes sync to the recipe store (GATETEST_RECIPE_STORE_URL)'
      : 'auto-distill: on; local recipe store only (GATETEST_RECIPE_STORE_URL not set)');
  }
  const attempted = [];
  let lastError = null;
  const tryDeps = { callClaude: _callClaude, git: _git, gate: _gate, transport, repoRoot, flywheel, env, screenPatch: deps.screenPatch, screenTimeoutMs: deps.screenTimeoutMs };

  // Diagnosis step — runs ONCE before the fix loop. The structured
  // root-cause + confidence-score output lands in the PR body so reviewers
  // can triage the queue without reading the diff first. Failure is
  // non-blocking: the fix loop runs whether diagnosis worked or not.
  const diagnose = deps.diagnose || diagnoseLib.diagnose;
  const diagnosis = await diagnose({
    apiKey: cfg.apiKey,
    model:  cfg.model,
    logExcerpt,
    files,
    transport,
    callClaude: _callClaude,
  });
  if (diagnosis.ok) {
    core.log(`diagnosis: confidence=${diagnosis.confidence}/5 root-cause="${diagnosis.rootCause.slice(0, 80)}"`);
  } else {
    core.log('diagnosis: skipped or unparseable — proceeding without it');
  }
  // The "before" half of the proof: the same gate command on the unpatched
  // tree, so the PR body can show before/after output of one command — and
  // say so when the command was green before the patch too (then it does
  // not reproduce the CI failure and proves nothing about the fix).
  const gateBefore = _gate();
  core.log(`baseline: ${reportGateInfo ? reportGateInfo.command : proofLib.GATE_COMMAND} ${gateBefore.ok ? 'passed' : 'failed'} before any patch`);

  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    core.log(`attempt ${attempt}/${cfg.maxAttempts}`);
    const r = await tryAttempt({ cfg, files, logExcerpt, attempt, deps: tryDeps });
    attempted.push({ attempt, patchCount: r.patches.length });
    if (r.error) { lastError = r.error; continue; }
    if (r.patches.length === 0) continue;
    if (r.ok) {
      core.log(`attempt ${attempt}: gate is GREEN — opening PR`);
      const prResp = await openFixPr({
        token: cfg.token, repo: cfg.repo, runId: cfg.runId, runUrl, logExcerpt,
        attempt, model: cfg.model,
        baseRef,
        git: _git, transport, apiBase: cfg.apiBase,
        diagnosis,
        unstage: reportMode ? ['.gatetest'] : [],
        patches: r.patches,
        proofMarkdown: proofLib.renderProofSections({ fixProof: r.fixProof, gateBefore, gateAfter: r.gate, repoRoot, gate: reportGateInfo }),
      });
      // Each openFixPr failure mode must route to the fallback-issue branch
      // with a real error message — otherwise the customer sees the
      // workflow report "done: pr-opened" with no PR anywhere. Silent
      // failure here is the regression that killed the killer feature.
      if (prResp && prResp.status === 'pr-opened') {
        return { status: 'pr-opened', attempt, pr: prResp.pr };
      }
      if (prResp && prResp.status === 'pr-failed') {
        lastError = new Error(`GitHub rejected PR creation (HTTP ${prResp.httpStatus}): ${prResp.error}`);
        break;
      }
      if (prResp && prResp.status === 'push-failed') {
        lastError = new Error(`git push failed: ${prResp.error}`);
        break;
      }
      if (prResp && prResp.status === 'no-changes') {
        lastError = new Error(`gate reported green but git commit found no changes to push: ${prResp.error}`);
        break;
      }
      if (prResp && prResp.status === 'all-branches-taken') {
        lastError = new Error(`all branch-attempt slots taken for run ${cfg.runId}`);
        break;
      }
      // Defensive: anything else is an unknown openFixPr return shape — log
      // and fall through so we still surface something to the customer.
      lastError = new Error(`openFixPr returned unknown shape: ${JSON.stringify(prResp).slice(0, 200)}`);
      break;
    }
    core.log(`attempt ${attempt}: gate still red`);
    lastError = new Error(`Gate still red after attempt ${attempt}`);
  }

  // Exhausted — open fallback issue
  core.log('all attempts exhausted — opening fallback issue');
  try {
    const issueResp = await core.createIssue({
      token: cfg.token, repo: cfg.repo,
      title: `AI CI-fixer couldn't repair workflow run #${cfg.runId}`,
      body:  core.buildIssueBody({ runUrl, logExcerpt, attempted, lastError, model: cfg.model }),
      opts:  { transport, apiBase: cfg.apiBase },
    });
    return { status: 'gave-up', issue: issueResp, attempted };
  } catch (err) {
    core.logErr('opening fallback issue', err);
    return { status: 'gave-up-no-issue', attempted };
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────

/**
 * `--from-report <path>` / `--from-report=<path>`; the flag alone means the
 * default report location. undefined = flag absent (log mode, or the env var).
 */
function parseFromReport(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--from-report=')) return a.slice('--from-report='.length) || true;
    if (a === '--from-report') return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true;
  }
  return undefined;
}

/** `gatetest ci-fix [--from-report [<path>]] [--help]`. Always resolves 0 — the fixer never blocks CI. */
async function main(argv = process.argv.slice(2), deps = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  let fromReport;
  try {
    fromReport = parseFromReport(argv);
    const result = await runMetered(() => runFixer(fromReport === undefined ? deps : { ...deps, fromReport }), deps.env || process.env, core.log, deps.fetchImpl);
    core.log(`done: ${result.status}`);
    return 0;
  } catch (err) {
    core.logErr('unhandled', err);
    return 0;
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

// ── Exports — re-export core helpers so tests have one import surface ──────

module.exports = {
  ...core,
  main,
  runFixer,
  parseFromReport,
  openFixPr,
  tryAttempt,
  // exposed for tests
  _tryFlywheel: tryFlywheel,
  _distillClaudeWins: distillClaudeWins,
  _loadFlywheel: loadFlywheel,
  _defaultRecipeStorePath: defaultRecipeStorePath,
};
