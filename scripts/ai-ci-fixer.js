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
const fs = require('fs');
const core = require('../lib/ai-ci-fixer-core');
const diagnoseLib = require('../lib/ai-ci-fixer-diagnose');
const proofLib = require('../lib/ai-ci-fixer-proof');

// Flywheel layers — try deterministic fixes BEFORE paying for Claude.
// Imports are wrapped because they live under website/app/lib/ which may
// not exist in every checkout (e.g. test contexts that stub the script).
function loadFlywheel() {
  try {
    const astFixer  = require('../website/app/lib/ast-fixer');
    const ruleFixer = require('../website/app/lib/rule-based-fixer');
    const distill   = require('../website/app/lib/auto-distill');
    const telemetry = require('../website/app/lib/fix-telemetry');
    // ast-fixer lazy-loads @babel/parser inside getBabel(). The module
    // require above doesn't surface that — verify here so callers can
    // trust `available: true` means the AST path will actually run.
    try {
      require.resolve('@babel/parser');
      require.resolve('@babel/traverse');
      require.resolve('@babel/generator');
    } catch (_e) {
      core.logErr('flywheel layers loaded but @babel/* not resolvable — falling back to Claude-only', _e);
      return { available: false };
    }
    return { astFixer, ruleFixer, distill, telemetry, available: true };
  } catch (err) {
    core.logErr('flywheel layers not available — falling back to Claude-only', err);
    return { available: false };
  }
}

const USAGE = `\
ai-ci-fixer — watches for failing CI runs and proposes a Claude-generated fix.

Usage:
  node scripts/ai-ci-fixer.js

Environment:
  ANTHROPIC_API_KEY   Required. If missing, the fixer exits 0 (disabled).
  GITHUB_TOKEN        Required.
  GITHUB_REPOSITORY   owner/repo
  WORKFLOW_RUN_ID     Numeric id of the failed workflow run.
  MAX_FIX_ATTEMPTS    Default 3.
  CLAUDE_MODEL        Default ${core.DEFAULT_MODEL}.

The fixer NEVER blocks CI. On any error it logs and exits 0.
`;

// ── Helpers exclusive to the orchestrator ───────────────────────────────────

/**
 * Open a PR carrying the patches applied during a successful attempt.
 *
 * Branch-collision handling: a previous AI fix-PR for the same workflow run
 * may still be open (customer hasn't reviewed/merged/closed it yet). We
 * detect that via the GitHub REST API and rotate the branch name through
 * `ai-fix/<runId>-attempt-2` … `-attempt-10` until a free slot is found.
 * If all 10 attempts are taken, we return `{ status: 'all-branches-taken' }`
 * and let the orchestrator open a fallback issue instead.
 */
async function openFixPr({ token, repo, runId, runUrl, logExcerpt, attempt, model, baseRef, git: _git, transport, diagnosis, patches, proofMarkdown }) {
  // Pick a non-colliding branch name first. If every attempt slot is taken,
  // bail out gracefully so the caller can open an issue.
  const free = await core.findFreeBranchName({ token, repo, baseRunId: runId, transport });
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
    opts:  { transport },
  });
  // GitHub returns 201 on a freshly-created PR. Anything else (401 invalid
  // token, 403 missing `pull-requests: write` scope, 422 head ref not found /
  // PR already exists / empty diff, 404 wrong repo) is a real failure that
  // used to silently surface as "pr-opened" — the customer would see the
  // workflow go green and then wonder where the PR is. Surface it instead so
  // the orchestrator can fall through to opening a fallback issue with the
  // actual GitHub error attached.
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

/**
 * Try deterministic flywheel layers (AST + Rule) per-file BEFORE Claude.
 * Returns the patch list (possibly empty) and a flag of whether any
 * layer fired. Telemetry is recorded for every attempt regardless of
 * outcome — see `website/app/lib/fix-telemetry.js`.
 *
 * Each failing file is tried independently. A win on one file is kept
 * even if other files still need Claude — the orchestrator concatenates
 * the deterministic wins with the eventual Claude patches.
 */
function tryFlywheel({ files, repoRoot, flywheel, logExcerpt }) {
  if (!flywheel || !flywheel.available) return { patches: [], filesHandled: new Set() };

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
    if (flywheel.astFixer.isJsOrTs && flywheel.astFixer.isJsOrTs(filePath)) {
      const t0 = Date.now();
      try {
        const ast = flywheel.astFixer.applyAstTransforms(content, filePath, issues);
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
    const t0 = Date.now();
    try {
      const fixed = flywheel.ruleFixer.tryRuleBasedFix(content, filePath, issues);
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
  try { flywheel.telemetry.recordFixAttempt({ ...entry, issueRuleKey: 'ci-failure', module: 'ai-ci-fixer' }); }
  catch { /* error-ok — telemetry is best-effort; the fix result is already returned */ }
}

/**
 * After a successful Claude fix, distill it into a recipe so the next
 * time the same pattern fires, the recipe-store layer can serve it for
 * free. Honest scope: only distills when the diff is "templatey" per
 * the auto-distill heuristic.
 */
function distillClaudeWins(flywheel, patches, originalContents, model) {
  if (!flywheel || !flywheel.available || !flywheel.distill) return;
  for (const p of patches) {
    const original = originalContents[p.file];
    if (!original) continue;
    try {
      flywheel.distill.distillClaudeFix({
        issue: { ruleKey: 'ci-failure', module: 'ai-ci-fixer', file: p.file },
        originalContent: original,
        patchedContent: p.content,
        provenance: { originalModel: model, originalRuleKey: 'ci-failure' },
      });
    } catch (err) {
      core.logErr(`auto-distill on ${p.file}`, err);
    }
  }
}

/**
 * A green gate is not yet a fix (MOVE 8): judge the patches with the
 * fake-fix detector. A symptom patch — the gate went green because a test
 * was skipped or a catch was emptied — is rolled back and the attempt fails
 * with the reason; it never reaches a PR. Returns the attempt result.
 */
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
  if (deps.flywheel && deps.flywheel.available) {
    const flywheelResult = tryFlywheel({ files, repoRoot: deps.repoRoot, flywheel: deps.flywheel, logExcerpt });
    allPatches = flywheelResult.patches;
    claudeNeeded = files.filter((f) => !flywheelResult.filesHandled.has(f.path));
    core.log(`attempt ${attempt}: flywheel handled ${allPatches.length}/${files.length} file(s); ${claudeNeeded.length} need Claude`);

    // If flywheel handled everything, apply + try the gate without paying Claude.
    if (claudeNeeded.length === 0 && allPatches.length > 0) {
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
  // Note: we don't have a recipe-store layer wired here yet (the recipe
  // layer needs the gate's structured findings, which the CI log doesn't
  // give us). Recipe-store activation comes from website/app/lib/try-fix
  // when called from the scan/fix route — see auto-distill flow above.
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

  if (attempt > 1) deps.git(['checkout', '--', '.']);

  const written = core.applyPatches(patches, deps.repoRoot);
  core.log(`attempt ${attempt}: applied ${written.length} patch(es) (${allPatches.length} flywheel + ${claudePatches.length} Claude)`);

  const gateResult = deps.gate();

  // Auto-distill Claude wins regardless of gate outcome — even partial
  // wins teach the flywheel. The distiller's templatey-heuristic decides
  // what's worth keeping.
  if (claudePatches.length > 0) {
    distillClaudeWins(deps.flywheel, claudePatches, originalContents, cfg.model);
    recordTelemetry(deps.flywheel, { layer: 'claude', success: gateResult.ok, file: '<batch>', durationMs: Date.now() - t0, model: cfg.model });
  }

  if (!gateResult.ok) return { ok: false, patches, gate: gateResult };
  return judgeGreenAttempt({ patches, gate: gateResult, originalContents, attempt, deps });
}

// ── Orchestrator ────────────────────────────────────────────────────────────

/**
 * End-to-end orchestrator. All branches return cleanly — the fixer NEVER
 * blocks CI. Returns {status, reason} for callers/tests.
 */
async function runFixer(deps = {}) {
  const env       = deps.env       || process.env;
  const repoRoot  = deps.repoRoot  || process.cwd();
  const transport = deps.transport || null;
  const _git      = deps.git       || ((args, opts) => core.git(args, repoRoot, { ...opts, runner: deps.runner }));
  const _gate     = deps.gate      || ((opts) => core.runGate(repoRoot, { ...opts, runner: deps.runner }));
  const _callClaude = deps.callClaude || core.callClaude;

  const cfg = core.readEnv(env);
  if (!cfg.ok) {
    core.log(cfg.reason);
    return { status: 'disabled', reason: cfg.reason };
  }

  core.log(`starting fixer for ${cfg.repo} run #${cfg.runId} (model: ${cfg.model}, maxAttempts: ${cfg.maxAttempts})`);

  // Fetch run + logs
  let runResp, logsResp;
  try {
    runResp = await core.fetchWorkflowRun(cfg.token, cfg.repo, cfg.runId, { transport });
    if (core.isRateLimited(runResp)) { core.log('GitHub API rate-limited — exiting 0'); return { status: 'rate-limited' }; }
    if (runResp.status !== 200)      { core.log(`could not fetch run (${runResp.status}) — exiting 0`); return { status: 'no-run' }; }

    logsResp = await core.fetchWorkflowLogs(cfg.token, cfg.repo, cfg.runId, { transport });
    if (logsResp && logsResp.response && core.isRateLimited(logsResp.response)) {
      core.log('GitHub API rate-limited fetching logs — exiting 0');
      return { status: 'rate-limited' };
    }
  } catch (err) {
    core.logErr('fetching workflow data', err);
    return { status: 'github-error' };
  }

  const runUrl     = runResp.body?.html_url || `https://github.com/${cfg.repo}/actions/runs/${cfg.runId}`;
  const logExcerpt = core.tailLines(logsResp.text || '', core.MAX_LOG_LINES);

  // Identify failing files
  const failingPaths = core.extractFailingFiles(logExcerpt, repoRoot);
  core.log(`identified ${failingPaths.length} failing file(s) from log`);
  const files = core.readFilesForClaude(failingPaths, repoRoot);
  if (files.length === 0) {
    core.log('no readable failing files identified — exiting 0');
    return { status: 'no-files' };
  }

  // Attempt loop — wire the flywheel so deterministic layers fire BEFORE
  // paying for Claude. Tests can override via `deps.flywheel`.
  const flywheel = deps.flywheel !== undefined ? deps.flywheel : loadFlywheel();
  const attempted = [];
  let lastError = null;
  const tryDeps = { callClaude: _callClaude, git: _git, gate: _gate, transport, repoRoot, flywheel };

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
  core.log(`baseline: ${proofLib.GATE_COMMAND} ${gateBefore.ok ? 'passed' : 'failed'} before any patch`);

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
        baseRef: runResp.body?.head_branch || 'main',
        git: _git, transport,
        diagnosis,
        patches: r.patches,
        proofMarkdown: proofLib.renderProofSections({ fixProof: r.fixProof, gateBefore, gateAfter: r.gate, repoRoot }),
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
      opts:  { transport },
    });
    return { status: 'gave-up', issue: issueResp, attempted };
  } catch (err) {
    core.logErr('opening fallback issue', err);
    return { status: 'gave-up-no-issue', attempted };
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    const result = await runFixer();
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
  runFixer,
  openFixPr,
  tryAttempt,
  // exposed for tests
  _tryFlywheel: tryFlywheel,
  _distillClaudeWins: distillClaudeWins,
  _loadFlywheel: loadFlywheel,
};

// Suppress "fs is unused" lint warning — kept for future patch-validation hook
void fs;
