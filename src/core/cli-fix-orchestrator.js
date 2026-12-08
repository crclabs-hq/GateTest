'use strict';
/**
 * Speculative Parallel Hypothesis Orchestrator
 *
 * Generates three independent repair hypotheses in a single Claude call,
 * validates all three concurrently (syntax gate + optional test run), then
 * selects the highest-ranking candidate using a deterministic scoring algorithm.
 *
 * Rank 1 — syntax passes AND all discovered tests pass
 * Rank 2 — syntax passes, some tests amber
 * Rank 3 — syntax fails (immediate discard)
 *
 * If all three branches fail to reach Rank 1, the best-performing branch's
 * stderr is bundled into the next retry prompt (up to maxAttempts).
 */

const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const vm     = require('vm');
const { execFileSync } = require('child_process');
const { verifyGeneratedTest } = require('./bidirectional-test-gate');
const { recordFixEvent, executePlaybackSimulation, distillRecipes } = require('./flywheel-playback-engine');
const { resolveRecipePath, countRecipes, describePlayback } = require('./recipe-store-path');

const { CHEAP_MODEL } = require('./engine-models');
const { callModel, untrusted, scrubError } = require('./ai-gateway');
const { createConvergenceGuard, REASONS: CONVERGENCE_REASONS } = require('./convergence-guard');
const { diffLineOps } = require('./line-diff');
const { judgeFixes, tailOutput, scrubLocalPaths } = require('./fix-proof');
const { repoRelative } = require('./repo-path');
const {
  wrapUntrusted, safePromptPath, isContainedTargetPath, validateTargetPath,
  screenFixOutput, buildGuardedHypothesisPrompt, screenHypotheses,
} = require('./fix-guard');
const { screenFixDiffWithEngine, runFixDiffGate, screenHypothesesDiff } = require('./fix-diff-security-screen');

const TIMEOUT_MS      = 90_000;
const TEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS    = 3;
const MAX_OUTPUT_TOKENS = 8192;

const H = [
  '=== GATETEST_HYPOTHESIS_ALPHA ===',
  '=== GATETEST_HYPOTHESIS_BETA ===',
  '=== GATETEST_HYPOTHESIS_GAMMA ===',
];
const H_NAMES = ['Alpha', 'Beta', 'Gamma'];

// The request shape a cost estimate has to assume: one call sends the whole
// file and asks for H.length complete copies back under MAX_OUTPUT_TOKENS,
// retried up to MAX_ATTEMPTS times. Exported so budget-tracker.estimateFixCost
// (and the editor extension that shows the number) read it from here instead
// of re-typing 3 / 8192 / 3.
const FIX_CALL_SHAPE = Object.freeze({
  hypotheses: H.length,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  maxAttempts: MAX_ATTEMPTS,
});

// ── Gateway model call ────────────────────────────────────────────────────────

async function _callClaude(apiKey, system, user, model = CHEAP_MODEL, opts = {}) {
  const res = await callModel({
    model, apiKey, keySource: 'cli', system, maxTokens: MAX_OUTPUT_TOKENS,
    messages: [{ role: 'user', content: Array.isArray(user) ? user : untrusted('fix_prompt', user) }],
    timeoutMs: Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : TIMEOUT_MS,
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
  });
  if (!res.ok) throw new Error(res.code === 'TIMEOUT' ? 'AI provider timeout' : scrubError(res.reason || res.code || 'AI model call failed', apiKey));
  if (res.data && res.data.error) {
    const rawMsg = typeof res.data.error === 'string' ? res.data.error : (res.data.error.message || res.data.error.type || 'AI model error');
    throw new Error(scrubError(rawMsg, apiKey));
  }
  return res.text || '';
}

// ── Prompt engineering ────────────────────────────────────────────────────────

function _buildMultiHypothesisPrompt(filePath, content, issues, priorError) {
  return buildGuardedHypothesisPrompt({ filePath, content, issues, priorError, context: '', contextPreWrapped: false, delimiters: H }).userPrompt;
}

function _buildFailingTestContext(testFile, projectRoot, failures) {
  const absTestFile = path.isAbsolute(testFile) ? testFile : path.join(projectRoot, testFile);
  let testSource = '';
  if (isContainedTargetPath(absTestFile, projectRoot).ok) {
    try { testSource = fs.readFileSync(absTestFile, 'utf-8'); } catch { testSource = ''; }
  }
  const failureLines = failures.slice(0, 5).map((f, i) => {
    const loc = f.line ? `${f.name} (${testFile}:${f.line})` : f.name;
    const parts = [`${i + 1}. ${loc} — ${f.message}`];
    if (f.expected != null || f.actual != null) parts.push(`   expected: ${f.expected}  actual: ${f.actual}`);
    return parts.join('\n');
  });
  return [
    'This file is the IMPLEMENTATION behind a failing test.',
    'Failing test path (data):', wrapUntrusted('test-file-path', safePromptPath(testFile)),
    'Failing test(s) (data):', wrapUntrusted('failing-tests', failureLines.join('\n')),
    testSource ? `\nFailing test file content (data only — DO NOT reproduce or modify it):\n${wrapUntrusted('test-file-content', testSource)}` : '',
    '\nFix the implementation below so the test passes. Never return the test file\'s content as your answer.',
  ].filter(Boolean).join('\n');
}

// ── Hypothesis parsing ────────────────────────────────────────────────────────

function _parseHypotheses(responseText) {
  const variants = [];
  for (let i = 0; i < H.length; i++) {
    const start = responseText.indexOf(H[i]);
    if (start === -1) continue;
    const bodyStart = start + H[i].length;
    const end = i + 1 < H.length
      ? responseText.indexOf(H[i + 1])
      : responseText.length;
    const code = responseText.slice(bodyStart, end === -1 ? undefined : end).trim();
    if (code) variants.push({ index: i, code });
  }
  return variants;
}

// ── Syntax validation ─────────────────────────────────────────────────────────

function _validateSyntax(code, ext) {
  if (!code || typeof code !== 'string') return { passed: false, error: 'empty response' };
  const n = ext.toLowerCase();
  if (n === '.json') {
    try { JSON.parse(code); return { passed: true }; }
    catch (e) { return { passed: false, error: e.message }; }
  }
  if (['.js', '.mjs', '.cjs'].includes(n)) {
    try { new vm.Script(code); return { passed: true }; }
    catch (e) { return { passed: false, error: e.message }; }
  }
  // TypeScript/TSX — no runtime syntax validator; treat as passing
  return { passed: true };
}

// A hypothesis that declares its own test blocks and imports a test runner
// is a rewritten TEST, not an implementation — the one thing a failing-test
// fix must never produce (THE-FIFTY move 8). Heuristic, not a parser: real
// implementation files essentially never combine both signals.
const TEST_RUNNER_IMPORT_RE = /require\(\s*['"](?:node:test|jest|vitest|mocha|chai|@jest\/globals)['"]\s*\)|from\s+['"](?:node:test|vitest|@jest\/globals)['"]/;
const TEST_BLOCK_RE = /^\s*(?:describe|it|test)\s*\(/m;

function _looksLikeTestRewrite(code) {
  return TEST_RUNNER_IMPORT_RE.test(code) && TEST_BLOCK_RE.test(code);
}

// ── Test discovery & execution ────────────────────────────────────────────────

function _findTestFile(filePath, projectRoot) {
  const base = path.basename(filePath, path.extname(filePath));
  const candidates = [
    path.join(projectRoot, 'tests', `${base}.test.js`),
    path.join(projectRoot, 'tests', `${base}.test.ts`),
    path.join(projectRoot, '__tests__', `${base}.test.js`),
    path.join(path.dirname(filePath), `${base}.test.js`),
  ];
  return candidates.find(c => fs.existsSync(c)) || null;
}

function _runTests(testFile, timeout) {
  if (!testFile) return { passed: true, output: '' };
  // Strip NODE_TEST_CONTEXT so this subprocess behaves as a standalone runner
  // (exit 1 on failure) even when the orchestrator is called from inside a test suite.
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  // The output is kept on a pass too (its tail): the fix PR prints the same
  // command's before/after output, and "passed" with nothing to show is a
  // claim the reader cannot check (MOVE 8, 2026-10-15).
  try {
    // argv, not a shell string: the path is never parsed by a shell.
    const out = execFileSync('node', ['--test', testFile], {
      timeout,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });
    return { passed: true, output: tailOutput(String(out || '')) };
  } catch (err) {
    const out = [err.stdout, err.stderr].filter(Boolean).join('\n');
    return { passed: false, output: tailOutput(out.toString()) };
  }
}

/** The command `_runTests` runs, as the fix PR prints it. */
function _testCommand(testFile, projectRoot) {
  return `node --test ${repoRelative(projectRoot, testFile)}`;
}

// ── Scoring ───────────────────────────────────────────────────────────────────

function _rank({ syntaxOk, testOk }) {
  if (!syntaxOk) return 3;
  if (testOk)    return 1;
  return 2;
}

// ── Main orchestration entry point ────────────────────────────────────────────

/**
 * @param {object}   opts
 * @param {string}   opts.filePath       — absolute path to the file to fix
 * @param {string[]} opts.issues         — human-readable issue descriptions
 * @param {string}   [opts.projectRoot]  — repo root for test discovery
 * @param {string}   [opts.context]      — optional extra context injected into prompt
 * @param {number}   [opts.maxAttempts]  — max retry rounds (default 3)
 * @param {string}   [opts.apiKey]       — Anthropic key (falls back to env)
 * @param {string}   [opts.model]        — Claude model id (default CHEAP_MODEL)
 * @param {boolean}  [opts.dryRun]       — compute the winning hypothesis but write
 *                                          NOTHING to disk: no winner, no test
 *                                          swap-in, no temp files, no flywheel
 *                                          event. The result carries `code`.
 * @returns {Promise<object>}
 */
async function runFixOrchestration(opts) {
  const { filePath, issues, projectRoot = process.cwd(), context = '', maxAttempts = MAX_ATTEMPTS, model = CHEAP_MODEL, dryRun = false } = opts;
  const diffScreener = opts._screenFixDiff || opts.screenFixDiff || screenFixDiffWithEngine;
  // Honor an explicitly-passed apiKey even when empty (caller forcing the
  // no-key early-exit); only fall back to the env var when omitted entirely.
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : process.env.ANTHROPIC_API_KEY;
  // A stable recipe needs no model, so playback (below) runs before the key
  // is demanded; a miss with no key still returns 'no-api-key'.
  if (!apiKey && !issues?.length) return { fixed: false, reason: 'no-api-key' };
  if (!issues?.length) return { fixed: false, reason: 'no-issues-provided' };
  const pathCheck = validateTargetPath(filePath, opts.projectRoot);
  if (!pathCheck.ok) return { fixed: false, reason: `output blocked by security screen: ${pathCheck.reason}`, blocked: true };

  let content;
  try   { content = fs.readFileSync(filePath, 'utf-8'); }
  catch (e) { return { fixed: false, reason: `unreadable: ${e.message}` }; }

  const ext      = path.extname(filePath);
  // A failing-test finding (THE-FIFTY move 8) already KNOWS the exact test
  // file that is red — use it instead of guessing from the impl file's name,
  // and never let a hypothesis rewrite it (enforceNoTestEdit below).
  const testFile = opts.testFilePath
    ? (path.isAbsolute(opts.testFilePath) ? opts.testFilePath : path.join(projectRoot, opts.testFilePath))
    : _findTestFile(filePath, projectRoot);
  const enforceNoTestEdit = Boolean(opts.testFilePath);
  // Dry run creates no scratch directory either — "never writes to disk"
  // means the temp dir too, not just the project tree.
  let priorError = '';
  const t0 = Date.now();
  // Convergence guard (complaint C23, src/core/convergence-guard.js): if
  // every hypothesis keeps failing syntax with the SAME error, that is the
  // loop re-flagging its own unfixed problem — stop and say why instead of
  // burning maxAttempts on a retry that plainly is not converging.
  // `maxAttempts` keeps its existing meaning: it becomes the guard's cap.
  const guard = createConvergenceGuard({ maxIterations: maxAttempts });

  // ── Playback simulation — check recipe store BEFORE calling Claude ─────────
  // If a stable recipe exists for this pattern, apply it and return immediately
  // with zero Anthropic spend.
  const playback = executePlaybackSimulation({
    content,
    issues,
    fileExt: ext,
    recipePath: opts.recipePath || null,
    dryRun,
  });
  if (!(playback.hit && playback.code) && !apiKey) return { fixed: false, reason: 'no-api-key' };
  if (playback.hit && playback.code) {
    const pbScreen = screenFixOutput({ originalContent: content, proposedContent: playback.code, filePath, projectRoot: opts.projectRoot, apiKey });
    if (!pbScreen.ok) return { fixed: false, reason: pbScreen.reason, blocked: true };
    const pbDiff = await runFixDiffGate({ filePath, projectRoot: opts.projectRoot || projectRoot, originalContent: content, proposedContent: playback.code, screenFixDiff: diffScreener });
    if (!pbDiff.ok) return { fixed: false, reason: pbDiff.reason, blocked: true, ...(pbDiff.notChecked ? { notChecked: true } : {}) };
    if (!dryRun) {
      fs.writeFileSync(filePath, playback.code, 'utf-8');
      recordFixEvent({ ruleKey: issues[0] || '', layer: playback.layer, success: true, durationMs: Date.now() - t0, fileExt: ext, eventsPath: opts.eventsPath || undefined });
    }
    return {
      fixed: true, rank: 1, hypothesis: 'Playback', attempt: 0,
      lineDelta: Math.abs(playback.code.split('\n').length - content.split('\n').length),
      testsPassed: false, testGate: null, playback: true, recipeId: playback.recipeId || null,
      code: playback.code, original: content, dryRun,
    };
  }

  // Created after playback and the key check: an early return above must not leak it.
  const tmpDir   = dryRun ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hyp-'));
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const builtPrompt = buildGuardedHypothesisPrompt({
        filePath, content, issues, priorError, context, contextPreWrapped: Boolean(opts._contextPreWrapped), delimiters: H,
      });

      let responseText;
      const rawFetch = opts._fetchImpl || opts.fetchImpl;
      const callOpts = { fetchImpl: typeof rawFetch === 'function' ? rawFetch : undefined, timeoutMs: opts._timeoutMs };
      try {
        responseText = typeof opts._callClaude === 'function'
          ? await opts._callClaude(apiKey, builtPrompt.systemPrompt, builtPrompt.userPrompt, model)
          : await _callClaude(apiKey, builtPrompt.systemPrompt, builtPrompt.userPrompt, model, callOpts);
      } catch (e) { return { fixed: false, reason: `ai-provider-error: ${scrubError(e && e.message, apiKey)}` }; }

      let hypotheses = _parseHypotheses(responseText);
      if (hypotheses.length === 0) {
        const rawSc = screenFixOutput({ originalContent: content, proposedContent: responseText, rawOutput: responseText, filePath, projectRoot: opts.projectRoot, apiKey });
        if (!rawSc.ok) return { fixed: false, reason: rawSc.reason, blocked: true };
        priorError = 'model returned no parseable hypotheses';
        continue;
      }
      const screened = screenHypotheses({ hypotheses, restore: builtPrompt.restore, originalContent: content, filePath, projectRoot: opts.projectRoot, apiKey });
      if (!screened.ok) return { fixed: false, reason: screened.reason, blocked: true };
      hypotheses = screened.hypotheses;

      // Failing-test mode: the target is the implementation, never the test
      // (THE-FIFTY move 8). A hypothesis that reads like a rewritten test —
      // it imports a test runner and declares its own test blocks — is a
      // proposal to change the test, refused outright rather than written
      // into the implementation file it was supposed to fix.
      if (enforceNoTestEdit) {
        const clean = hypotheses.filter((h) => !_looksLikeTestRewrite(h.code));
        if (clean.length === 0) {
          return { fixed: false, reason: 'test-change proposed', testChangeProposed: true };
        }
        hypotheses = clean;
      }

      // Syntax gate first — cheap and safe to do in one pass — followed by the
      // multi-module diff security screen before any candidate touches disk.
      let withSyntax = hypotheses.map((h) => ({ ...h, syntaxResult: _validateSyntax(h.code, ext) }));
      const syntaxOk = withSyntax.filter((h) => h.syntaxResult.passed);
      if (syntaxOk.length > 0) {
        const diffScreened = await screenHypothesesDiff({
          hypotheses: syntaxOk, originalContent: content, filePath,
          projectRoot: opts.projectRoot || projectRoot, screenFixDiff: diffScreener,
        });
        if (!diffScreened.ok) {
          return { fixed: false, reason: diffScreened.reason, blocked: true, ...(diffScreened.notChecked ? { notChecked: true } : {}) };
        }
        withSyntax = diffScreened.hypotheses;
      }

      // Write each surviving hypothesis to an isolated temp file (skipped on dry run).
      if (!dryRun) {
        for (const h of withSyntax) {
          h.tempPath = path.join(tmpDir, `hypothesis-${h.index}${ext}`);
          fs.writeFileSync(h.tempPath, h.code, 'utf-8');
        }
      }

      // Tests must exercise the HYPOTHESIS. `node --test` loads the source
      // from disk, so running it without swapping the candidate in meant
      // all three hypotheses received the on-disk ORIGINAL's test result —
      // the ranking's testOk bit was identical noise across candidates
      // (2026-08-18 audit #7). Swap each candidate into place, run, and
      // restore the original in a finally so a crash can't leave a
      // half-applied hypothesis in the working tree. Serial by necessity:
      // the candidates share the source path.
      //
      // A DRY RUN cannot swap candidates in — that is a write to the
      // working tree (KI #112: `fix --dry-run` modified files before it
      // printed the plan). Tests are therefore NOT run under dry run; the
      // result says so (`testsNotChecked`) rather than reporting a pass it
      // never measured (Doctrine #1).
      if (testFile && dryRun) {
        for (const h of withSyntax) {
          h.testResult = { passed: h.syntaxResult.passed, output: '', notChecked: true };
        }
      } else if (testFile) {
        try {
          for (const h of withSyntax) {
            if (!h.syntaxResult.passed) { h.testResult = { passed: false, output: '' }; continue; }
            fs.writeFileSync(filePath, h.code, 'utf-8');
            h.testResult = _runTests(testFile, TEST_TIMEOUT_MS);
          }
        } finally {
          fs.writeFileSync(filePath, content, 'utf-8');
        }
      } else {
        for (const h of withSyntax) {
          h.testResult = { passed: h.syntaxResult.passed, output: '' };
        }
      }

      const evaluated = withSyntax.map((h) => ({
        ...h,
        rank:        _rank({ syntaxOk: h.syntaxResult.passed, testOk: h.testResult.passed }),
        lineDelta:   Math.abs(h.code.split('\n').length - content.split('\n').length),
        syntaxError: h.syntaxResult.error || null,
        testOutput:  h.testResult.output,
        testOk:      h.testResult.passed,
      }));

      // Rank ASC (1 = best), lineDelta ASC as tiebreaker
      evaluated.sort((a, b) => a.rank - b.rank || a.lineDelta - b.lineDelta);
      const winner = evaluated[0];

      if (winner.rank <= 2 && dryRun) {
        // Plan only: hand the caller the winning code and the original so
        // it can print a diff. Nothing has been written — not the winner,
        // not a flywheel event, not a recipe.
        guard.step({ findingIds: [] }); // a winning candidate: converged
        return {
          fixed:      true,
          rank:       winner.rank,
          hypothesis: H_NAMES[winner.index],
          attempt,
          lineDelta:  winner.lineDelta,
          testsPassed: null,
          testsNotChecked: Boolean(testFile),
          testGate:   null,
          code:       winner.code,
          original:   content,
          dryRun:     true,
          advisory:   testFile ? 'tests not run under --dry-run (running them would write the candidate to disk)' : null,
          loop:       guard.getResult(),
        };
      }

      if (winner.rank <= 2) {
        // Before/after proof (MOVE 8, 2026-10-15): the SAME test command on
        // the original (on disk now — the candidate loop restored it in its
        // finally) and on the winner. The PR body prints both outputs, so
        // "fixed" is something the reviewer can read, not take on trust. A
        // test that passed before too is reported as not showing the bug.
        const beforeResult = testFile ? _runTests(testFile, TEST_TIMEOUT_MS) : null;

        fs.writeFileSync(filePath, winner.code, 'utf-8');

        // Proof (THE-FIFTY move 8): re-run ONLY the failing test file, fresh,
        // against what is now on disk — a distinct, explicit check the caller
        // can print, separate from the ranking's internal ranking test run.
        // Honest either way (doctrine #1): a fix that does not make the test
        // green is still reported, never silently swallowed into `fixed: true`.
        let verified = null;
        let verifiedSummary = null;
        let afterResult = testFile ? winner.testResult : null;
        if (enforceNoTestEdit) {
          const verifyResult = _runTests(testFile, TEST_TIMEOUT_MS);
          afterResult = verifyResult;
          verified = verifyResult.passed;
          verifiedSummary = verifyResult.passed
            ? 'failing test file passed on re-run'
            : (verifyResult.output || 'failing test file still red on re-run').slice(-500);
        }
        const testProof = testFile && afterResult
          ? {
              label: repoRelative(projectRoot, testFile),
              command: _testCommand(testFile, projectRoot),
              before: beforeResult ? { passed: beforeResult.passed, output: scrubLocalPaths(beforeResult.output, projectRoot) } : null,
              after: { passed: afterResult.passed, output: scrubLocalPaths(afterResult.output, projectRoot) },
            }
          : null;

        // Bidirectional gate — verify the fix with negative + positive controls.
        // Advisory only: the fix ships regardless. maxCorrections:0 prevents
        // rewriting existing customer tests; only generated tests use correction.
        let testGate = null;
        if (testFile) {
          testGate = await verifyGeneratedTest({
            testPath:        testFile,
            sourceFilePath:  filePath,
            originalContent: content,
            fixedContent:    winner.code,
            apiKey,
            projectRoot,
            maxCorrections:  0, // existing tests — observe only, never rewrite
          }).catch(() => null); // error-ok — gate is advisory; never block the fix
        }

        // ── Flywheel recording + distillation ────────────────────────────
        // Record the event so clusterBugLineages can surface this pattern.
        recordFixEvent({
          ruleKey:               issues[0] || '',
          layer:                 'claude',
          success:               true,
          durationMs:            Date.now() - t0,
          bidirectionalCertified: testGate?.certified ?? null,
          hypothesisName:        H_NAMES[winner.index],
          lineDelta:             winner.lineDelta,
          attempt,
          fileExt:               ext,
          eventsPath:            opts.eventsPath || undefined,
        });

        // If the fix was bidirectionally certified AND a recipe path is
        // configured, distill the win into the recipe store so the next
        // identical pattern is served for free.
        if (testGate?.certified && opts.distillPath) {
          distillRecipes({
            originalContent: content,
            fixedContent:    winner.code,
            ruleKey:         issues[0] || '',
            fileExt:         ext,
            recipePath:      opts.distillPath,
          });
        }

        guard.step({ findingIds: [] }); // a winning candidate: converged
        return {
          fixed:      true,
          rank:       winner.rank,
          hypothesis: H_NAMES[winner.index],
          attempt,
          lineDelta:  winner.lineDelta,
          testsPassed: winner.testOk,
          testGate,
          code:       winner.code,
          original:   content,
          dryRun:     false,
          advisory:   winner.rank === 2 ? 'Some tests remain amber — review before merging' : null,
          loop:       guard.getResult(),
          testProof,
          ...(enforceNoTestEdit ? {
            verified,
            verifiedSummary,
            testName:     opts.failingTestName || null,
            testFilePath: testFile,
          } : {}),
        };
      }

      // All three failed syntax — retry with the best error context. Feed
      // the guard the persistent failure as this iteration's finding: if
      // the SAME error comes back next attempt (own-fix re-flag / identical
      // set), stop now instead of spending another round on it.
      priorError = winner.syntaxError || (winner.testOutput || '').slice(-500) || 'all hypotheses failed syntax';
      const guardStep = guard.step({
        findingIds: [priorError],
        fixed: [{ id: priorError, change: `attempt ${attempt}: ${H_NAMES[winner.index]} hypothesis` }],
      });
      if (guardStep.done) {
        return { fixed: false, reason: guardStep.message, lastError: priorError, loop: guard.getResult() };
      }
    }
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ } // error-ok
    }
  }

  const guardResult = guard.getResult();
  return {
    fixed: false,
    reason: `all ${maxAttempts} attempt(s) exhausted`,
    lastError: priorError,
    loop: guardResult.reason
      ? guardResult
      : { reason: CONVERGENCE_REASONS.MAX_ITERATIONS, iterations: maxAttempts, message: `stopped: reached the max-iterations cap (${maxAttempts})`, unresolved: [] },
  };
}

// ── Batch entry point — the contract bin/gatetest.js consumes ────────────────

/**
 * Fix a whole findings list (the shape produced by extractFileFromCheck in
 * bin/gatetest.js: { file, message, moduleName, checkName, severity }),
 * grouped per file, each file driven through runFixOrchestration.
 *
 * @param {object[]} findings
 * @param {string}   projectRoot
 * @param {string}   apiKey
 * @param {{maxAttempts?: number, fileCap?: number, model?: string, dryRun?: boolean}} [opts]
 *   `dryRun: true` computes every fix without writing a byte — each accepted
 *   entry carries `fixed` (the would-be content) and `original` so the caller
 *   can print the plan. `_callClaude` is the test seam, passed straight through.
 *   Every accepted change is judged by the fake-fix detector
 *   (src/core/fix-proof.js); a symptom patch is withheld — restored on disk,
 *   moved to `failed` and listed in `withheld` — never returned as accepted.
 * @returns {Promise<{recipe: {state: string, path: string|null, played: number, recipes: number, line: string}, accepted: object[], testFiles: object[], allFixes: object[], prBody: string, failed: object[], withheld: object[], fixProof: object, testRun: object, dryRun: boolean}>}
 */
async function runFixBatch(findings, projectRoot, apiKey, opts = {}) {
  const { maxAttempts = MAX_ATTEMPTS, fileCap = 50, model = CHEAP_MODEL, dryRun = false } = opts;
  const byFile = new Map();
  const failingTestByFile = new Map(); // file → { testFile, failures } (last one wins)
  for (const f of findings || []) {
    if (!f || !f.file) continue;
    if (!byFile.has(f.file)) byFile.set(f.file, []);
    byFile.get(f.file).push(`${f.moduleName || 'module'}:${f.checkName || 'check'} — ${f.message || ''}`);
    if (f.kind === 'failing-test' && f.testFile && Array.isArray(f.failures) && f.failures.length) {
      failingTestByFile.set(f.file, { testFile: f.testFile, failures: f.failures });
    }
  }

  const files = [...byFile.keys()].slice(0, fileCap);
  // One answer to "which recipe store, and may it be read" (recipe-store-path.js).
  const recipeStore = resolveRecipePath(opts, process.env, projectRoot);
  const accepted = [];
  const failed = [];
  for (const file of files) {
    const filePath = path.isAbsolute(file) ? file : path.join(projectRoot, file);
    const failingTest = failingTestByFile.get(file);
    const failingTestOpts = failingTest
      ? { testFilePath: failingTest.testFile, failingTestName: failingTest.failures[0]?.name || null, context: _buildFailingTestContext(failingTest.testFile, projectRoot, failingTest.failures), _contextPreWrapped: true }
      : {};
    const result = await runFixOrchestration({
      filePath,
      issues: byFile.get(file),
      projectRoot,
      apiKey,
      maxAttempts,
      model,
      dryRun,
      recipePath: recipeStore.path,
      distillPath: recipeStore.distill.allowed ? recipeStore.path : null,
      ...failingTestOpts,
      ...(opts._callClaude ? { _callClaude: opts._callClaude } : {}),
      ...(typeof opts._fetchImpl === 'function' ? { _fetchImpl: opts._fetchImpl } : {}),
      ...(typeof opts.fetchImpl === 'function' ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts._timeoutMs !== undefined ? { _timeoutMs: opts._timeoutMs } : {}),
      ...(opts._screenFixDiff ? { _screenFixDiff: opts._screenFixDiff } : {}),
      ...(opts.screenFixDiff ? { screenFixDiff: opts.screenFixDiff } : {}),
    });
    if (result.fixed) {
      // Apply mode: runFixOrchestration wrote the winning hypothesis to
      // disk — read it back so callers get the exact accepted content.
      // Dry run: nothing was written, so the content comes from the result.
      const fixed = dryRun ? result.code : fs.readFileSync(filePath, 'utf-8');
      accepted.push({ file, fixed, original: result.original, issues: byFile.get(file), result });
    } else {
      failed.push({ file, reason: result.reason || 'unknown', issues: byFile.get(file) });
    }
  }

  // Symptom-patch check (MOVE 8): every accepted change goes through the
  // fake-fix detector before it is reported as a fix. A blocking verdict
  // withholds it — the original goes back on disk (apply mode) and the file
  // moves to `failed` with the reason. No tiers on the CLI, so no line cap:
  // the line counts are still printed in the PR body.
  const judgement = judgeFixes(accepted.map((a) => ({
    file: repoRelative(projectRoot, path.isAbsolute(a.file) ? a.file : path.join(projectRoot, a.file)),
    original: a.original,
    fixed: a.fixed,
    entry: a,
  })));
  const withheld = [];
  for (const { fix, verdict } of judgement.withheld) {
    if (!dryRun && typeof fix.original === 'string') {
      const abs = path.isAbsolute(fix.entry.file) ? fix.entry.file : path.join(projectRoot, fix.entry.file);
      fs.writeFileSync(abs, fix.original, 'utf-8');
    }
    withheld.push({ file: fix.entry.file, reason: verdict.reason, verdict });
    failed.push({ file: fix.entry.file, reason: `withheld — ${verdict.reason}`, issues: fix.entry.issues });
  }
  const shipped = judgement.shipped.map((f) => f.entry);

  const runs = shipped.map((a) => a.result && a.result.testProof).filter(Boolean);
  const notRun = shipped.filter((a) => !(a.result && a.result.testProof)).map((a) => a.file);
  const testRun = runs.length > 0
    ? { state: 'ran', runs, notRun }
    : {
        state: 'not-run',
        reason: dryRun
          ? 'tests are not run under --dry-run (running them would write the candidate to disk)'
          : 'no test was run for these changes: no test file was found for them (looked for tests/<name>.test.js|ts, __tests__/<name>.test.js and a sibling <name>.test.js), or the fix came from a stored recipe',
      };

  const { composePrBody } = require('../../lib/pr-composer.js');
  const prBody = composePrBody({
    fixes: shipped.map(({ file, issues, original, fixed }) => ({ file, issues, original, fixed })),
    errors: withheld.map((w) => `Withheld ${w.file}: ${w.reason}`),
    fixProof: judgement.proof,
    testRun,
  });
  // The orchestrator verifies existing tests; it does not generate new ones.
  const played = shipped.filter((a) => a.result && a.result.playback === true).length;
  const recipe = {
    state: recipeStore.state,
    path: recipeStore.path,
    played,
    recipes: countRecipes(recipeStore.path),
  };
  recipe.line = describePlayback(recipeStore, recipe);
  return { accepted: shipped, testFiles: [], allFixes: shipped, prBody, failed, withheld, fixProof: judgement.proof, testRun, dryRun, recipe };
}

// ── Dry-run plan ─────────────────────────────────────────────────────────────

/**
 * Minimal line diff for the dry-run plan: `-` for lines only in `before`,
 * `+` for lines only in `after`, unchanged lines omitted. The alignment is
 * the one line diff every fix path shares (`./line-diff`) — the same counts
 * the fix PR's lines-changed cap and the symptom-patch check read. It is a
 * plan for a human to read, not a patch for a tool to apply. A rewrite too
 * large to align exactly comes back as one block with `exact: false`; the
 * plan then prints the proven lower bound, not the block's counts.
 */
function _lineDiff(before, after) {
  const { ops, prefix, exact, changedAtLeast } = diffLineOps(before, after);
  const out = ops.filter((o) => o.op !== ' ').map((o) => `${o.op}${o.text}`);
  const removed = out.filter((l) => l[0] === '-').length;
  const added = out.length - removed;
  return { lines: out, added, removed, firstLine: prefix + 1, exact, changedAtLeast };
}

/**
 * Render the plan `gatetest fix --dry-run` prints: one block per accepted
 * file with the issues it addresses, the line counts, and the diff. Pure —
 * reads nothing, writes nothing; takes the `accepted` array from runFixBatch.
 *
 * @param {{file: string, fixed: string, original?: string, issues?: string[], result?: object}[]} accepted
 * @param {{maxDiffLines?: number}} [opts]
 * @returns {string}
 */
function formatDryRunPlan(accepted, opts = {}) {
  const maxDiffLines = opts.maxDiffLines ?? 200;
  const blocks = [];
  let notChecked = 0;
  for (const fix of accepted || []) {
    const diff = _lineDiff(fix.original ?? '', fix.fixed ?? '');
    const counts = diff.exact ? `+${diff.added} -${diff.removed}` : `more than ${diff.changedAtLeast} lines changed, shown as one block`;
    const header = `--- ${fix.file}  (${counts}, from line ${diff.firstLine}` +
      `${fix.result?.hypothesis ? `, hypothesis ${fix.result.hypothesis}` : ''})`;
    const issueLines = (fix.issues || []).map((s) => `    issue: ${s}`);
    const shown = diff.lines.slice(0, maxDiffLines).map((l) => `    ${l}`);
    if (diff.lines.length > maxDiffLines) shown.push(`    … ${diff.lines.length - maxDiffLines} more diff line(s)`);
    if (fix.result?.testsNotChecked) notChecked++;
    blocks.push([header, ...issueLines, ...shown].join('\n'));
  }
  const count = (accepted || []).length;
  const tail = [`${count} file(s) would change. Nothing was written.`];
  if (notChecked > 0) {
    tail.push(`Tests NOT run for ${notChecked} file(s): running them would write the candidate to disk. Re-run without --dry-run to apply and verify.`);
  }
  return [...blocks, '', ...tail].join('\n');
}

module.exports = { runFixOrchestration, runFixBatch, formatDryRunPlan, FIX_CALL_SHAPE, _buildMultiHypothesisPrompt };
