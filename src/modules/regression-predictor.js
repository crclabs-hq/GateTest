/**
 * Regression Predictor — AI predicts which files this PR is most likely to break.
 *
 * Uses git history + change coupling analysis + Claude reasoning to predict
 * the blast radius of the current diff. Outputs a risk map: which files are
 * most likely to regress and why.
 *
 * Algorithm:
 *   1. Get changed files in the diff.
 *   2. Analyse git log to find files that have historically changed together
 *      with the changed files (co-change coupling).
 *   3. Identify test files that cover the changed modules.
 *   4. Send the coupling data + diff summary to Claude for risk ranking.
 *   5. Report high-risk files as warnings with targeted test suggestions.
 *
 * This is the "regression prediction" feature no competitor has: not just
 * "here are the changed files" but "here are the files you didn't change
 * that are most likely to break."
 */

'use strict';

const { safeGitSync } = require('../core/safe-git');
const fs     = require('fs');
const path   = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { aiCallError, aiNotCheckedReason } = require('../core/ai-call-errors');
// MODEL resolves through engine-models so GATETEST_CHEAP_MODEL reaches
// this call site — it was a hardcoded literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require('../core/engine-models');
const { callModel, untrusted } = require('../core/ai-gateway');

const MODEL          = CHEAP_MODEL;
const TIMEOUT_MS     = 45_000;

async function callAnthropic(apiKey, systemPrompt, userContent, opts = {}) {
  const res = await callModel({
    model: MODEL,
    apiKey,
    keySource: 'cli',
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
    maxTokens: 1500,
    timeoutMs: opts.timeoutMs || TIMEOUT_MS,
    fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
  });
  if (!res.ok) {
    if (res.code === 'TIMEOUT') throw new Error('timeout');
    if (res.code === 'PROVIDER_ERROR') {
      let errType = 'api_error';
      try {
        const parsed = JSON.parse(res.reason);
        if (parsed && parsed.error && parsed.error.type) errType = String(parsed.error.type);
      } catch {
        const raw = String(res.reason || '');
        const nested = /"error"\s*:\s*\{[^}]*"type"\s*:\s*"([A-Za-z0-9_]+)"/.exec(raw);
        const generic = !nested && /"type"\s*:\s*"(?!error")([A-Za-z0-9_]+)"/.exec(raw);
        if (nested) errType = nested[1];
        else if (generic) errType = generic[1];
      }
      throw aiCallError(errType, res.httpStatus);
    }
    throw aiCallError(String(res.code || 'network_error').toLowerCase());
  }
  if (res.data && res.data.error) throw aiCallError(String(res.data.error.type || 'api_error'), 200);
  if (res.data && res.data.stop_reason === 'refusal') throw aiCallError('refusal', 200);
  return res.text || '';
}

// argv through safe-git + hosted guard (GT-3.11 / KI #219): disables untrusted
// core.fsmonitor/hooksPath, and a hosted scan holds git to the allow-list and scrubbed env.
function safeGit(args, cwd, hosted = false) {
  try {
    return safeGitSync(args, cwd, { hosted, encoding: 'utf-8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch { return ''; } // error-ok — no repo, no history or a refused call: no signal, reported as skipped by the caller
}

// ─── co-change coupling ────────────────────────────────────────────────────

function getCoChangedFiles(changedFiles, projectRoot, lookback = 50, hosted = false) {
  const coupling = new Map(); // file → count

  for (const file of changedFiles.slice(0, 10)) { // cap to 10 files
    const log = safeGit(['log', '--format=%H', '--follow', '-n', String(lookback), '--', file], projectRoot, hosted);
    const commits = log.split(/\r?\n/).filter(Boolean);

    for (const commit of commits.slice(0, lookback)) {
      const filesInCommit = safeGit(['diff-tree', '--no-commit-id', '-r', '--name-only', commit], projectRoot, hosted).split(/\r?\n/).filter(Boolean);

      for (const f of filesInCommit) {
        if (changedFiles.includes(f)) continue;
        coupling.set(f, (coupling.get(f) || 0) + 1);
      }
    }
  }

  return [...coupling.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([file, count]) => ({ file, count }));
}

// ─── test file finder ─────────────────────────────────────────────────────

function findTestsForFiles(files, projectRoot) {
  const testFiles = [];
  for (const file of files) {
    const base     = path.basename(file, path.extname(file));
    const dir      = path.dirname(file);
    const candidates = [
      path.join(dir, `${base}.test.ts`),
      path.join(dir, `${base}.test.js`),
      path.join(dir, `${base}.spec.ts`),
      path.join(dir, `${base}.spec.js`),
      path.join(dir, '__tests__', `${base}.test.ts`),
      path.join(dir, '__tests__', `${base}.test.js`),
      path.join(projectRoot, 'tests', `${base}.test.js`),
    ];

    for (const c of candidates) {
      if (fs.existsSync(path.join(projectRoot, c))) {
        testFiles.push(c);
        break;
      }
      if (fs.existsSync(c)) {
        testFiles.push(repoRelative(projectRoot, c));
        break;
      }
    }
  }
  return testFiles;
}

// ─── module ────────────────────────────────────────────────────────────────

class RegressionPredictor extends BaseModule {
  constructor() {
    super('regressionPredictor', 'Regression Predictor — AI predicts which files this PR is most likely to break');
  }

  async run(result, config) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      // No key means the review did not run: not checked, never a pass.
      this._notChecked(result, 'Regression prediction did not run: no ANTHROPIC_API_KEY is set (reason: no key)');
      return;
    }

    const projectRoot = config.projectRoot;

    // Get changed files
    const hosted = this.hosted === true;
    let changedFiles = safeGit(['diff', '--name-only', 'HEAD~1..HEAD'], projectRoot, hosted).split(/\r?\n/).filter(Boolean);
    if (!changedFiles.length) {
      changedFiles = safeGit(['diff', '--name-only', '--staged'], projectRoot, hosted).split(/\r?\n/).filter(Boolean);
    }

    if (!changedFiles.length) {
      this._notChecked(result, 'Regression prediction did not run: no changed files were found (no git diff for HEAD~1..HEAD or the index)');
      return;
    }

    result.addCheck('regression-predictor:running', true, {
      severity: 'info',
      message: `Predicting regression risk for ${changedFiles.length} changed file(s)...`,
    });

    // Get co-change coupling
    const coupled = getCoChangedFiles(changedFiles, projectRoot, 50, hosted);

    // Find missing test coverage
    const missingTests = changedFiles.filter(f => {
      const tests = findTestsForFiles([f], projectRoot);
      return tests.length === 0 && (f.endsWith('.ts') || f.endsWith('.js')) && !f.includes('.test.') && !f.includes('.spec.');
    });

    // Build diff summary (light — just filenames + stat)
    const diffStat = safeGit(['diff', '--stat', 'HEAD~1..HEAD'], projectRoot, hosted) ||
                     safeGit(['diff', '--stat', '--staged'], projectRoot, hosted);

    try {
      const systemPrompt = `You are a senior software engineer doing regression risk analysis. You output JSON only. Be concise and precise.`;

      const userContent = [
        'Changed files in this PR:\n',
        untrusted('changed_files', changedFiles.join('\n')),
        '\n\nFiles that historically change together with the above (co-change coupling):\n',
        untrusted('co_changed_files', coupled.slice(0, 15).map(c => `${c.file} (co-changed ${c.count}x)`).join('\n') || 'none found'),
        '\n\nChanged files with no test coverage:\n',
        untrusted('missing_tests', missingTests.join('\n') || 'none'),
        '\n\nDiff stat summary:\n',
        untrusted('diff_stat', diffStat.slice(0, 1000)),
        `

Return ONLY valid JSON:
{
  "risk_level": "low | medium | high",
  "top_risk_files": [
    {
      "file": "path/to/file",
      "risk": "low | medium | high",
      "reason": "brief explanation (max 20 words)"
    }
  ],
  "test_gaps": ["files that need tests but don't have them"],
  "summary": "one sentence: overall risk assessment"
}

Limit top_risk_files to 8 entries. Focus on files not in the diff that are likely affected.`,
      ];

      const rawFetch = config && (config._fetchImpl || config.fetchImpl);
      const fetchImpl = typeof rawFetch === 'function' ? rawFetch : undefined;
      const responseText = await callAnthropic(apiKey, systemPrompt, userContent, {
        fetchImpl,
        timeoutMs: config && config._timeoutMs,
      });

      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON in response');
      const analysis = JSON.parse(jsonMatch[0]);

      const riskSeverity = { low: 'info', medium: 'warning', high: 'error' };

      result.addCheck('regression-predictor:summary', analysis.risk_level === 'low', {
        severity: riskSeverity[analysis.risk_level] || 'info',
        message: `Regression risk: ${analysis.risk_level?.toUpperCase()} — ${analysis.summary}`,
      });

      for (const riskFile of (analysis.top_risk_files || []).slice(0, 8)) {
        const isHigh = riskFile.risk === 'high';
        result.addCheck(`regression-predictor:risk:${riskFile.file}`, !isHigh, {
          severity: riskSeverity[riskFile.risk] || 'info',
          message: `Risk file \`${riskFile.file}\`: ${riskFile.reason}`,
          fix: `Add/update tests for \`${riskFile.file}\` before merging this PR.`,
        });
      }

      for (const gapFile of (analysis.test_gaps || missingTests).slice(0, 5)) {
        result.addCheck(`regression-predictor:test-gap:${gapFile}`, false, {
          severity: 'warning',
          message: `Changed file \`${gapFile}\` has no test coverage`,
          fix: `Add tests for \`${gapFile}\` to prevent regressions.`,
        });
      }

    } catch (err) {
      // A key typo, an outage, a timeout or a refusal ends the review without a
      // verdict: not checked, with the error CLASS (never the key or the body).
      this._notChecked(result, aiNotCheckedReason('Regression prediction', err));
    }
  }
}

module.exports = RegressionPredictor;
// Exposed for tests
module.exports.getCoChangedFiles = getCoChangedFiles;
