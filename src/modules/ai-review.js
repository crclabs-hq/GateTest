/**
 * AI Code Review Module — The feature no competitor has.
 *
 * Uses Claude API to perform intelligent code review on changed files.
 * This isn't pattern matching. This is an AI that understands your code,
 * finds real bugs, suggests fixes, and explains WHY something is wrong.
 *
 * Requires: ANTHROPIC_API_KEY environment variable.
 * When not configured, gracefully skips with an info message.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { splitLines, joinLines } = require('../core/text-lines');
const { JS_SOURCE_EXTS } = require('../core/source-extensions');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
// MODEL resolves through engine-models so GATETEST_CHEAP_MODEL reaches
// this call site — it was a hardcoded literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require('../core/engine-models');
const { callModel, untrusted, recordAiUsage } = require('../core/ai-gateway');
const { redactText } = require('../core/redact');

const MODEL = CHEAP_MODEL;
const MAX_FILES_PER_REVIEW = 10;
const MAX_FILE_SIZE = 50000; // 50KB per file

/**
 * Turn a raw Anthropic HTTP response into a review object, or throw.
 *
 * Extracted from the request handler so the failure modes can be tested
 * without a live endpoint — they are the whole point of this function.
 *
 * The rule it enforces: **"no issues" is a claim, and we only make it when the
 * model actually returned an issues array.** Previously a 200 carrying no
 * content resolved to `{ issues: [] }`, which the caller reported to the
 * customer as "AI review complete — code looks clean". An outage, a refusal
 * and a genuinely clean codebase were indistinguishable, on a paid feature.
 * (Bible Forbidden #16 — never silently fail.)
 *
 * @param {number} statusCode
 * @param {string} raw  response body
 * @returns {{issues: Array, summary?: string, unparsed?: boolean}}
 */
function parseReviewText(text) {
  // A 200 with no content means the review did not happen. Reporting that as
  // a clean review is a false negative the customer cannot detect.
  if (!String(text).trim()) {
    throw new Error(
      'API returned HTTP 200 with no content — the review did not run. ' +
      'This is an outage or a refusal, not a clean result.'
    );
  }

  // Claude may wrap the JSON in markdown.
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    // The model replied, but not in the requested shape. Still not a clean
    // review — flag it so the caller reports it as inconclusive.
    return { issues: [], summary: text, unparsed: true };
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch (err) {
    throw new Error(`Failed to parse AI response: ${err.message}`);
  }

  // Valid JSON without an issues array is not a clean review either.
  if (!Array.isArray(parsed.issues)) {
    return { issues: [], summary: parsed.summary || text, unparsed: true };
  }
  return parsed;
}

function interpretAnthropicResponse(statusCode, raw) {
  let response;
  try {
    response = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse AI response: ${err.message}`);
  }

  if (statusCode !== 200) {
    throw new Error(`API returned ${statusCode}: ${response.error?.message || raw}`);
  }
  if (response && response.usage) recordAiUsage({ model: response.model || MODEL, usage: response.usage });

  return parseReviewText(response.content?.[0]?.text || '');
}

class AiReviewModule extends BaseModule {
  constructor() {
    super('aiReview', 'AI-Powered Code Review');
  }

  async run(result, config) {
    const apiKey = process.env.ANTHROPIC_API_KEY;

    if (!apiKey) {
      result.addCheck('ai-review:not-configured', true, {
        severity: 'info',
        notChecked: true,
        message: 'AI code review skipped — set ANTHROPIC_API_KEY to enable',
      });
      return;
    }

    const projectRoot = config.projectRoot;
    this._lastProjectRoot = projectRoot;
    const runnerOptions = config._runnerOptions || {};
    // Memory context (attached by the memory module when it runs first).
    // This is the compounding moat: Claude gets smarter context every scan.
    const memory = config._memory || null;

    // Get files to review
    let filesToReview;
    if (runnerOptions.diffOnly && runnerOptions.changedFiles) {
      filesToReview = runnerOptions.changedFiles
        .filter(f => this._isReviewableFile(f))
        .map(f => path.join(projectRoot, f));
    } else {
      // Review recent git changes or sample source files
      filesToReview = this._getRecentChanges(projectRoot);
    }

    if (filesToReview.length === 0) {
      result.addCheck('ai-review:no-files', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No files to review',
      });
      return;
    }

    // Limit to MAX_FILES_PER_REVIEW
    const reviewBatch = filesToReview.slice(0, MAX_FILES_PER_REVIEW);

    result.addCheck('ai-review:scanning', true, {
      severity: 'info',
      message: `AI reviewing ${reviewBatch.length} file(s)...`,
    });

    // Build review payload
    const fileContents = [];
    for (const file of reviewBatch) {
      try {
        const content = fs.readFileSync(file, 'utf-8');
        if (content.length > MAX_FILE_SIZE) continue;
        const relPath = repoRelative(projectRoot, file);
        fileContents.push({ path: relPath, content });
      } catch { /* error-ok — an unreadable file is left out of the review sample */ }
    }

    if (fileContents.length === 0) {
      result.addCheck('ai-review:empty', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No reviewable file content found',
      });
      return;
    }

    try {
      const rawFetch = config && (config._fetchImpl || config.fetchImpl);
      const fetchImpl = typeof rawFetch === 'function' ? rawFetch : undefined;
      const review = await this._callClaude(apiKey, fileContents, memory, {
        fetchImpl,
        timeoutMs: config && config._timeoutMs,
      });
      this._processReview(review, result, memory, fileContents);
    } catch (err) {
      result.addCheck('ai-review:error', false, {
        severity: 'warning',
        ...failureDetails('AI review could not run.', err),
        suggestion: 'Check the AI API key is valid and has available credits',
      });
    }
  }

  /**
   * Build a compact memory-context block the prompt can condition on.
   * Keeps token usage bounded while giving Claude real codebase context.
   */
  _buildMemoryContext(memory) {
    if (!memory) return '';

    const lines = [];
    const fp = memory.fingerprint || {};
    const langs = Object.keys(fp.languages || {}).join(', ') || 'unknown';
    const frameworks = (fp.frameworks || []).join(', ') || 'none detected';
    lines.push(`Stack: languages=[${langs}], frameworks=[${frameworks}]`);

    const scanCount = memory.previous?.scans?.totalScans || 0;
    if (scanCount > 0) lines.push(`Scan history: ${scanCount} previous scan(s)`);

    const recurring = (memory.recurring || []).slice(0, 8);
    if (recurring.length > 0) {
      lines.push(`Recurring issues already tracked (do NOT re-flag these — they are known):`);
      for (const r of recurring) {
        lines.push(`  - ${r.key} (seen ${r.count}x)`);
      }
    }

    const fps = memory.previous?.falsePositives || {};
    const fpKeys = Object.keys(fps).slice(0, 8);
    if (fpKeys.length > 0) {
      lines.push(`Known false positives (never flag these):`);
      for (const k of fpKeys) lines.push(`  - ${k}`);
    }

    // Fix patterns: tell Claude what GateTest has already auto-fixed here.
    // This lets Claude suggest the same kind of fix for matching issues
    // rather than inventing a new approach each scan.
    const topFixPatterns = memory.topFixPatterns || [];
    if (topFixPatterns.length > 0) {
      lines.push(`Known fix patterns (GateTest has auto-fixed these before — prefer matching strategies):`);
      for (const p of topFixPatterns.slice(0, 5)) {
        const desc = p.lastDescription ? ` — "${p.lastDescription}"` : '';
        lines.push(`  - ${p.key} (fixed ${p.count}x)${desc}`);
      }
    }

    return lines.length > 0
      ? `\n## CODEBASE MEMORY\n${lines.join('\n')}\n\nUse this context to:\n- Skip issues already in the recurring list (they're tracked elsewhere).\n- Tailor suggestions to the detected stack.\n- Never suggest fixes that match known false positives.\n- When an issue matches a known fix pattern, propose a fix consistent with the prior fix.\n`
      : '';
  }

  async _callClaude(apiKey, files, memory, opts = {}) {
    const filesText = files.map(f =>
      `--- ${f.path} ---\n${f.content}\n`
    ).join('\n');

    const memoryContext = this._buildMemoryContext(memory);

    const promptParts = [
      'You are a senior code reviewer for GateTest, the most advanced QA system available. Review the following source files and find REAL bugs, security issues, performance problems, and quality concerns.',
      ...(memoryContext ? ['\n', untrusted('memory_context', memoryContext)] : []),
      `\n\nFor each issue found, respond in this exact JSON format:
{
  "issues": [
    {
      "file": "path/to/file.js",
      "line": 42,
      "evidence": "the EXACT code from the flagged line(s), copied verbatim from the file",
      "severity": "error|warning|info",
      "category": "security|performance|bug|quality|accessibility",
      "title": "Short description",
      "explanation": "Why this is a problem",
      "suggestion": "How to fix it",
      "fixedCode": "The corrected code (if applicable, just the relevant lines)"
    }
  ],
  "summary": "One paragraph overall assessment"
}

Rules:
- Only report REAL issues. No style nitpicks. No subjective preferences.
- Security issues are always severity "error"
- Bugs that cause incorrect behavior are severity "error"
- Performance issues are severity "warning"
- Minor quality improvements are severity "info"
- If the code is clean, return an empty issues array
- Be specific about line numbers
- EVERY issue MUST include "evidence": the flagged code copied VERBATIM from
  the file. Findings whose evidence does not appear in the file are
  DISCARDED by an automated gate — a finding without checkable evidence
  does not exist.

Files to review:

`,
      untrusted('review_files', filesText),
    ];

    const res = await callModel({
      model: MODEL,
      apiKey,
      keySource: 'cli',
      maxTokens: 4096,
      timeoutMs: opts.timeoutMs || 60000,
      messages: [{ role: 'user', content: promptParts }],
      fetchImpl: typeof opts.fetchImpl === 'function' ? opts.fetchImpl : undefined,
    });

    if (!res.ok) {
      if (res.code === 'TIMEOUT') throw new Error('AI review timed out after 60s');
      if (res.code === 'PROVIDER_ERROR') throw new Error(`API returned ${res.httpStatus}: ${res.reason}`);
      throw new Error(res.reason || res.code || 'AI model call failed');
    }
    if (res.data && res.data.error) {
      let msg = redactText(String(res.data.error.message || res.data.error.type || 'unknown'));
      if (apiKey && msg.includes(apiKey)) msg = msg.split(apiKey).join('[REDACTED:api_key]');
      throw new Error(`API returned error: ${msg.slice(0, 240)}`);
    }
    return parseReviewText(res.text || '');
  }

  _processReview(review, result, memory, fileContents) {
    // "No issues found" is only sayable when the model actually returned an
    // issues array. A missing array, or a reply we could not parse, means the
    // review did not produce a verdict — claiming it was clean there is a
    // false negative on a paid feature. Non-blocking (warning, not error) so
    // an AI hiccup never becomes the bottleneck, but visible so nobody reads
    // it as a pass.
    if (!review || !Array.isArray(review.issues) || review.unparsed) {
      const said = review && review.summary
        ? ` Model returned: ${String(review.summary).slice(0, 200)}`
        : '';
      result.addCheck('ai-review:inconclusive', false, {
        severity: 'warning',
        message: `AI review did not return a usable verdict — treat this code as NOT reviewed.${said}`,
        suggestion: 'Re-run the scan. If it persists, verify ANTHROPIC_API_KEY and the configured model.',
      });
      return;
    }

    let issues = review.issues;

    if (issues.length === 0) {
      result.addCheck('ai-review:clean', true, {
        severity: 'info',
        message: `AI review complete — code looks clean. ${review.summary || ''}`,
      });
      return;
    }

    // Evidence gate (2026-08-18 audit advancement #5, complaint #9):
    // every finding must quote code that ACTUALLY APPEARS in a reviewed
    // file, or it does not ship as a defect. Relocated findings (real
    // quote, wrong line number) survive with the corrected line — models
    // see bugs well and count lines badly. Rejects are surfaced in one
    // aggregate info line so the gate is auditable, never silent.
    if (Array.isArray(fileContents) && fileContents.length > 0) {
      const { gateAiReview } = require('../core/ai-evidence-gate');
      const gated = gateAiReview(issues, fileContents);
      if (gated.rejected.length > 0) {
        const listed = gated.rejected
          .slice(0, 5)
          .map((r) => `"${String(r.issue && r.issue.title || 'untitled').slice(0, 60)}" (${r.reason})`)
          .join('; ');
        const extra = gated.rejected.length > 5 ? ` +${gated.rejected.length - 5} more` : '';
        result.addCheck('ai-review:evidence-rejected', true, {
          severity: 'info',
          message: `${gated.rejected.length} AI finding(s) rejected by the evidence gate — the quoted code is not in the reviewed files: ${listed}${extra}`,
        });
      }
      issues = gated.accepted;
      if (issues.length === 0) {
        result.addCheck('ai-review:clean', true, {
          severity: 'info',
          message: `AI review complete — every raised finding failed the evidence gate; nothing verifiable to report. ${review.summary || ''}`,
        });
        return;
      }
    }

    // Convert AI findings to GateTest checks — but honour memory's
    // recorded false positives so we don't re-flag dismissed issues.
    const store = memory?.store;
    let filtered = 0;
    for (const issue of issues) {
      if (store) {
        const key = `ai-review:${issue.category || 'quality'}:${issue.file}:${issue.line || 0}`;
        if (store.isFalsePositive(key)) {
          filtered += 1;
          continue;
        }
      }
      const severity = ['error', 'warning', 'info'].includes(issue.severity)
        ? issue.severity : 'warning';

      const checkDetails = {
        file: issue.file,
        line: issue.line,
        severity,
        message: `[AI] ${issue.title}`,
        suggestion: issue.suggestion,
        explanation: issue.explanation,
        fixedCode: issue.fixedCode,
        // Verified quote — reporters can attach it so the reader never has
        // to take an AI finding on faith (advancement #5: evidence-attached).
        evidence: issue.evidence,
        ...(issue.evidenceVerdict === 'relocated'
          ? { note: 'line corrected by the evidence gate — the model quoted real code at a different line' }
          : {}),
      };

      // Wire up auto-fix: if Claude returned fixedCode, apply it to the file
      if (issue.fixedCode && issue.file && issue.line) {
        const filePath = issue.file;
        const lineNum = issue.line;
        const fixed = issue.fixedCode;
        const projectRoot = this._lastProjectRoot;
        checkDetails.autoFix = () => this._applyFix(projectRoot, filePath, lineNum, fixed);
      }

      result.addCheck(`ai-review:${issue.category || 'quality'}:${issue.file}:${issue.line || 0}`, false, checkDetails);
    }

    // Summary
    if (review.summary) {
      result.addCheck('ai-review:summary', true, {
        severity: 'info',
        message: `AI Review: ${review.summary}`,
      });
    }

    const reportedCount = issues.length - filtered;
    const filteredMsg = filtered > 0 ? ` (${filtered} filtered by memory as known false positives)` : '';
    result.addCheck('ai-review:complete', true, {
      severity: 'info',
      message: `AI found ${reportedCount} issue(s) across reviewed files${filteredMsg}`,
    });
  }

  /**
   * Apply Claude's fixedCode to the source file.
   * Replaces lines around the issue location with the AI-generated fix.
   */
  _applyFix(projectRoot, relPath, lineNum, fixedCode) {
    try {
      const absPath = path.join(projectRoot, relPath);
      if (!fs.existsSync(absPath)) return { fixed: false };

      const content = fs.readFileSync(absPath, 'utf-8');
      const lines = splitLines(content);
      const fixLines = splitLines(fixedCode);
      const idx = lineNum - 1;

      if (idx < 0 || idx >= lines.length) return { fixed: false };

      // Replace the target line(s) with the fix.
      // If the fix is multi-line, replace the same number of lines from the
      // original, or just replace the single target line if we can't be sure.
      const replaceCount = Math.min(fixLines.length, lines.length - idx);
      lines.splice(idx, replaceCount, ...fixLines);

      fs.writeFileSync(absPath, joinLines(lines, content), 'utf-8');
      return {
        fixed: true,
        description: `AI fix applied to ${relPath}:${lineNum}`,
        filesChanged: [relPath],
      };
    } catch {
      return { fixed: false };
    }
  }

  _isReviewableFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const reviewable = ['.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.java', '.rb', '.rs', '.php'];
    return reviewable.includes(ext);
  }

  _getRecentChanges(projectRoot) {
    try {
      let res = this._execFile('git', ['diff', '--name-only', 'HEAD~5'], { cwd: projectRoot });
      if (res.exitCode !== 0) res = this._execFile('git', ['diff', '--name-only', 'HEAD'], { cwd: projectRoot });
      const stdout = res.stdout || '';

      return stdout.trim().split(/\r?\n/)
        .filter(f => f && this._isReviewableFile(f))
        .map(f => path.join(projectRoot, f))
        .filter(f => fs.existsSync(f));
    } catch {
      // Not a git repo or no commits — review all source files
      return this._collectFiles(projectRoot, JS_SOURCE_EXTS).slice(0, MAX_FILES_PER_REVIEW);
    }
  }
}

module.exports = AiReviewModule;
// Attached as a static rather than changing the export shape — the registry
// loads this file expecting the class itself.
module.exports.interpretAnthropicResponse = interpretAnthropicResponse;
