'use strict';
/**
 * Production-error diagnosis — the ONE definition of the prompt, the model
 * and the token accounting the medic surgeon rung spends on (Doctrine #4).
 * Moved out of website/app/api/heal/sentry-webhook/route.ts (KI #119 rung a,
 * 2026-10-24): the webhook no longer diagnoses anything, it observes; the
 * medic diagnoses at the next sweep under its budgets.
 *
 * Pure + DI: `fetch` and `env` are injected, so a test proves "zero calls"
 * by counting, and nothing here reads process.env. The model is CHEAP_MODEL
 * through engine-models (Usage Doctrine Meter 3 rule 10: the cheapest model
 * that passes the control pair, never a literal id — KI #78).
 *
 * Three-state result (Doctrine #1): `{ ok: true, … }` carries a diagnosis
 * the model actually produced; `{ ok: false, reason }` says why none exists.
 * The old route answered a refused call with the string "Diagnosis
 * unavailable" and confidence LOW — a fallback wearing a verdict — and that
 * shape is gone.
 */

const { CHEAP_MODEL } = require('../engine-models');
const { apiUrl: anthropicApiUrl, apiVersion: anthropicVersion } = require('../anthropic-config');

const DIAGNOSE_MAX_TOKENS = 1024;
const DIAGNOSE_TIMEOUT_MS = 45_000;

/** Source excerpt handed to the model: this many lines each side of the frame. */
const SOURCE_CONTEXT_LINES = 40;

/**
 * The lines around the failing frame, numbered from `startLine` (1-based),
 * so the model's hunk can carry the real line numbers and exact context.
 * @param {string} content  the whole file
 * @param {number|null} lineno
 */
function sourceExcerpt(content, lineno, context = SOURCE_CONTEXT_LINES) {
  const lines = String(content).split('\n');
  const centre = Number.isInteger(lineno) && lineno > 0 ? Math.min(lineno, lines.length) : 1;
  const startLine = Math.max(1, centre - context);
  const endLine = Math.min(lines.length, centre + context);
  return { startLine, endLine, text: lines.slice(startLine - 1, endLine).join('\n') };
}

/**
 * @param {import('./store').HealTarget} target
 * @param {{ path: string, excerpt: { startLine: number, endLine: number, text: string } }|null} source
 */
function buildPrompt(target, source) {
  const frameContext = (Array.isArray(target.frames) ? target.frames : [])
    .map((f) => `  ${f.filename || '?'}:${f.lineno || '?'}  in ${f.function || '?'}`)
    .join('\n');

  const patchInstructions = source
    ? [
        'PATCH:',
        '```diff',
        `--- a/${source.path}`,
        `+++ b/${source.path}`,
        '@@ -<old start>,<old count> +<new start>,<new count> @@',
        '<a minimal unified-diff hunk; every context line copied EXACTLY from the source below, line numbers relative to the whole file>',
        '```',
      ]
    : ['PATCH:', '```', '<minimal code fix or precise description>', '```'];

  const sourceBlock = source
    ? [
        '',
        `SOURCE (${source.path}, lines ${source.excerpt.startLine}-${source.excerpt.endLine} of the file as it is on the default branch)`,
        '```',
        source.excerpt.text,
        '```',
      ]
    : [];

  return [
    'A production error just fired. Diagnose root cause and provide a fix.',
    '',
    'ERROR',
    `Type: ${target.errorType}`,
    `Message: ${target.message}`,
    `File: ${target.file}${target.lineno ? `:${target.lineno}` : ''}`,
    `Function: ${target.functionName}`,
    `Culprit: ${target.culprit}`,
    '',
    'STACK FRAMES (innermost last)',
    frameContext || '  (no frame data)',
    ...sourceBlock,
    '',
    'Reply with:',
    'DIAGNOSIS: <2-3 sentences on root cause>',
    ...patchInstructions,
    'CONFIDENCE: <LOW|MEDIUM|HIGH>',
  ].join('\n');
}

/** Parse the model's reply into its three fields; never throws. */
function parseDiagnosis(text) {
  const t = String(text || '');
  const diagMatch = t.match(/DIAGNOSIS:\s*([\s\S]*?)(?=PATCH:|CONFIDENCE:|$)/i);
  const patchMatch =
    t.match(/PATCH:\s*```[\w]*\n([\s\S]*?)```/i) || t.match(/PATCH:\s*([\s\S]*?)(?=CONFIDENCE:|$)/i);
  const confMatch = t.match(/CONFIDENCE:\s*(LOW|MEDIUM|HIGH)/i);
  return {
    diagnosis: (diagMatch && diagMatch[1] ? diagMatch[1].trim() : '') || t.slice(0, 400),
    patch: patchMatch && patchMatch[1] ? patchMatch[1].trim() : '',
    confidence: confMatch && confMatch[1] ? confMatch[1].toUpperCase() : 'LOW',
  };
}

/**
 * One diagnosis call on the platform key.
 * @param {import('./store').HealTarget} target
 * @param {{ fetch: Function, env: Record<string, string|undefined>, source?: object|null }} deps
 * @returns {Promise<{ ok: true, diagnosis: string, patch: string, confidence: string, inputTokens: number, outputTokens: number, model: string }
 *          | { ok: false, reason: string, inputTokens: number, outputTokens: number, model: string }>}
 */
async function diagnoseWithClaude(target, { fetch: fetchImpl, env, source = null }) {
  const apiKey = env && typeof env.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY : '';
  const none = { inputTokens: 0, outputTokens: 0, model: CHEAP_MODEL };
  if (!apiKey) return { ok: false, reason: 'ANTHROPIC_API_KEY not set', ...none };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'no fetch available', ...none };

  const body = JSON.stringify({
    model: CHEAP_MODEL,
    max_tokens: DIAGNOSE_MAX_TOKENS,
    messages: [{ role: 'user', content: buildPrompt(target, source) }],
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DIAGNOSE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(anthropicApiUrl(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': anthropicVersion(),
        'x-api-key': apiKey,
      },
      body,
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, reason: `model API answered HTTP ${res.status}`, ...none };
    const json = await res.json();
    const content = json && Array.isArray(json.content) ? json.content : [];
    const text = content.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
    const usage = json && json.usage ? json.usage : {};
    const parsed = parseDiagnosis(text);
    return {
      ok: true,
      ...parsed,
      inputTokens: Number(usage.input_tokens) || 0,
      outputTokens: Number(usage.output_tokens) || 0,
      model: CHEAP_MODEL,
    };
  } catch (err) {
    return { ok: false, reason: `model call threw: ${err instanceof Error ? err.message : String(err)}`, ...none };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DIAGNOSE_MAX_TOKENS,
  DIAGNOSE_TIMEOUT_MS,
  SOURCE_CONTEXT_LINES,
  sourceExcerpt,
  buildPrompt,
  parseDiagnosis,
  diagnoseWithClaude,
};
