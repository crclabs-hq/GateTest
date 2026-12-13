/**
 * Intent Verification — AI verifies code does what the PR description claims.
 *
 * The most common source of production bugs is not technical complexity —
 * it's the gap between intent and implementation. A developer (or AI agent)
 * writes "Fix null check in payment flow" but the diff actually changes an
 * unrelated timeout. This module uses Claude to audit that gap.
 *
 * Process:
 *   1. Get the git diff (staged or HEAD~1..HEAD).
 *   2. Get the commit message / PR description.
 *   3. Ask Claude: "Does this diff implement what the message claims?
 *      List any code changes not mentioned in the message, and any claims
 *      in the message not reflected in the diff."
 *   4. Flag discrepancies as warnings (not errors — intent drift is not
 *      always wrong, but it should be visible).
 *
 * Requires: ANTHROPIC_API_KEY.
 * No-op when no diff is available or no commit message.
 */

'use strict';

const { safeGitSync } = require('../core/safe-git');
const BaseModule = require('./base-module');
const { aiCallError, aiNotCheckedReason } = require('../core/ai-call-errors');
// MODEL resolves through engine-models so GATETEST_CHEAP_MODEL reaches
// this call site — it was a hardcoded literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require('../core/engine-models');
const { callModel, untrusted } = require('../core/ai-gateway');

const MODEL          = CHEAP_MODEL;
const MAX_DIFF_SIZE  = 80_000; // 80 KB cap
const TIMEOUT_MS     = 45_000;

async function callAnthropic(apiKey, messages, systemPrompt, opts = {}) {
  const res = await callModel({
    model: MODEL,
    apiKey,
    keySource: 'cli',
    system: systemPrompt,
    messages,
    maxTokens: 1024,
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
function safeGit(args, cwd, hosted) {
  try {
    return safeGitSync(args, cwd, { hosted, encoding: 'utf-8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch { return ''; } // error-ok — no repo, no parent commit or a refused call: no diff to read, reported as skipped below
}

// ─── module ────────────────────────────────────────────────────────────────

class IntentVerification extends BaseModule {
  constructor() {
    super('intentVerification', 'Intent Verification — AI checks that the diff matches the commit message / PR description');
  }

  async run(result, config) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      // No key means the review did not run: not checked, never a pass.
      this._notChecked(result, 'Intent verification did not run: no ANTHROPIC_API_KEY is set (reason: no key)');
      return;
    }

    const projectRoot = config.projectRoot;

    // Get diff
    const hosted = this.hosted === true;
    let diff = safeGit(['diff', 'HEAD~1..HEAD'], projectRoot, hosted);
    if (!diff) diff = safeGit(['diff', '--staged'], projectRoot, hosted);
    if (!diff) diff = safeGit(['diff', 'HEAD'], projectRoot, hosted);

    if (!diff || diff.trim().length < 50) {
      this._notChecked(result, 'Intent verification did not run: no git diff was found to compare with the commit message');
      return;
    }

    // Get commit message
    let commitMsg = safeGit(['log', '-n', '1', '--format=%B'], projectRoot, hosted).trim();
    if (!commitMsg || commitMsg.length < 5) {
      this._notChecked(result, 'Intent verification did not run: no commit message was found to compare the diff with');
      return;
    }

    // Cap diff size
    if (diff.length > MAX_DIFF_SIZE) {
      diff = diff.slice(0, MAX_DIFF_SIZE) + '\n... (diff truncated)';
    }

    result.addCheck('intent-verification:running', true, {
      severity: 'info',
      message: `Verifying intent: "${commitMsg.split(/\r?\n/)[0].slice(0, 80)}"`,
    });

    try {
      const systemPrompt = `You are a senior code reviewer specialising in intent-vs-implementation audits. You are precise, brief, and honest. You output JSON only.`;

      const userContent = [
        'Commit message:\n',
        untrusted('commit_message', commitMsg),
        `\n\nGit diff (${diff.length} chars):\n\`\`\`diff\n`,
        untrusted('git_diff', diff),
        `\n\`\`\`

Analyse whether the diff implements what the commit message claims.

Return ONLY valid JSON:
{
  "aligned": true | false,
  "confidence": 0-100,
  "summary": "one sentence assessment",
  "unmentioned_changes": ["change in diff not mentioned in message", ...],
  "unimplemented_claims": ["claim in message with no corresponding diff change", ...],
  "risk_level": "low | medium | high"
}

Rules:
- Minor style/whitespace changes that the message doesn't mention are OK (don't flag).
- If the message is vague ("various fixes", "cleanup"), be lenient.
- Only flag substantive behavioural changes or missing implementations.`,
      ];

      const rawFetch = config && (config._fetchImpl || config.fetchImpl);
      const fetchImpl = typeof rawFetch === 'function' ? rawFetch : undefined;
      const responseText = await callAnthropic(apiKey, [{ role: 'user', content: userContent }], systemPrompt, {
        fetchImpl,
        timeoutMs: config && config._timeoutMs,
      });

      // Extract JSON
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON in response');
      const analysis = JSON.parse(jsonMatch[0]);

      if (!analysis.aligned) {
        const issues = [
          ...(analysis.unmentioned_changes || []).map(c => `Unmentioned: ${c}`),
          ...(analysis.unimplemented_claims || []).map(c => `Unimplemented: ${c}`),
        ];

        const severity = analysis.risk_level === 'high' ? 'error' : 'warning';

        result.addCheck('intent-verification:drift', false, {
          severity,
          message: `Intent drift detected (confidence: ${analysis.confidence}%): ${analysis.summary}`,
          details: issues,
          fix: `Update the commit message to accurately describe all changes, or revert changes unrelated to the stated intent.`,
        });

        for (const issue of issues.slice(0, 5)) {
          result.addCheck(`intent-verification:detail:${issue.slice(0, 40)}`, false, {
            severity: 'warning',
            message: issue,
          });
        }
      } else {
        result.addCheck('intent-verification:aligned', true, {
          severity: 'info',
          message: `Diff matches commit message (confidence: ${analysis.confidence}%): ${analysis.summary}`,
        });
      }
    } catch (err) {
      // A key typo, an outage, a timeout or a refusal ends the review without a
      // verdict: not checked, with the error CLASS (never the key or the body).
      this._notChecked(result, aiNotCheckedReason('Intent verification', err));
    }
  }
}

module.exports = IntentVerification;
