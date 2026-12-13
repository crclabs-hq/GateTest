'use strict';

/**
 * Engine-layer fail-closed patch security screen (KI #238 item 4b).
 *
 * Wraps the canonical `src/core/env-exfil.js` (`newEnvSend`, `shellEnvSend`)
 * for every non-route patch writer that ships in `@gatetest/cli` (`src/core/`
 * and shipped `scripts/`), which cannot import from `website/`.
 *
 * Three-state, fail-closed:
 *   - `clean`       (`ok: true`)  — screened within budget with no new env-exfil
 *   - `refused`     (`ok: false`) — introduces a new environment-data send
 *   - `not_checked` (`ok: false`) — invalid input, oversized, timed out, or threw
 */

const { newEnvSend, shellEnvSend } = require('./env-exfil');
const { splitLines } = require('./text-lines');

const MAX_SCREEN_CHARS = 2_000_000;
const DEFAULT_SCREEN_BUDGET_MS = 5000;

const NOT_APPLIED_EXFIL = 'not applied: the generated patch introduces an environment-data network send';
const NOT_CHECKED_SCREEN = 'withheld: the security screen could not complete, so the patch was not applied';

function resolveDeadline(opts) {
  if (opts && Number.isFinite(opts.deadline)) return opts.deadline;
  const budgetMs = opts && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_SCREEN_BUDGET_MS;
  return Date.now() + budgetMs;
}

/**
 * Split a unified diff into comparable `{ before, after }` slices.
 * Non-diff text returns `{ before: '', after: diffText }`.
 */
function extractDiffParts(diffText) {
  const raw = String(diffText || '');
  const lines = splitLines(raw);
  const hasHunk = lines.some((l) => l.startsWith('@@ '));
  if (!hasHunk) return { before: '', after: raw };
  const before = [];
  const after = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) { inHunk = true; continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) after.push(line.slice(1));
    else if (line.startsWith('-')) before.push(line.slice(1));
    else if (line.startsWith(' ')) {
      const ctx = line.slice(1);
      before.push(ctx);
      after.push(ctx);
    }
  }
  return { before: before.join('\n'), after: after.join('\n') };
}

/**
 * Fail-closed screen for a candidate `(before, after)` file transition.
 *
 * @returns {{ ok: boolean, state: 'clean'|'refused'|'not_checked', reason: string|null, classes: string[] }}
 */
function screenPatchContent(before, after, filePath = 'patch.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  if (Date.now() > deadline) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
  }
  if (typeof after !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  const prev = typeof before === 'string' ? before : '';
  if (prev.length > MAX_SCREEN_CHARS || after.length > MAX_SCREEN_CHARS) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['too-large'] };
  }
  if (opts && typeof opts.screenFn === 'function') {
    try {
      const custom = opts.screenFn(prev, after, filePath);
      if (Date.now() > deadline) {
        return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
      }
      if (!custom || typeof custom !== 'object') {
        return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-verdict'] };
      }
      if (!custom.ok) {
        return {
          ok: false,
          state: custom.state || 'refused',
          reason: custom.reason || NOT_APPLIED_EXFIL,
          classes: Array.isArray(custom.classes) ? custom.classes : ['custom-refusal'],
        };
      }
      return { ok: true, state: 'clean', reason: null, classes: [] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, state: 'not_checked', reason: `${NOT_CHECKED_SCREEN} (${msg})`, classes: ['screen-error'] };
    }
  }
  try {
    if (newEnvSend(prev, after)) {
      return { ok: false, state: 'refused', reason: NOT_APPLIED_EXFIL, classes: ['env-send'] };
    }
    if (shellEnvSend(after) && !shellEnvSend(prev)) {
      return { ok: false, state: 'refused', reason: NOT_APPLIED_EXFIL, classes: ['env-send'] };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, state: 'not_checked', reason: `${NOT_CHECKED_SCREEN} (${msg})`, classes: ['screen-error'] };
  }
  if (Date.now() > deadline) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
  }
  return { ok: true, state: 'clean', reason: null, classes: [] };
}

/** Fail-closed screen for a unified diff or raw patch fragment. */
function screenPatchDiff(diffText, filePath = 'patch.js', opts = {}) {
  if (typeof diffText !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  const { before, after } = extractDiffParts(diffText);
  return screenPatchContent(before, after, filePath, opts);
}

function parseFenceOpen(line) {
  let indent = 0;
  while (indent < 3 && line[indent] === ' ') indent += 1;
  const marker = line[indent];
  if (marker !== '`' && marker !== '~') return null;
  let count = 0;
  while (line[indent + count] === marker) count += 1;
  if (count < 3) return null;
  const info = line.slice(indent + count);
  if (marker === '`' && info.includes('`')) return null;
  return { marker, count };
}

function isFenceClose(line, marker, minCount) {
  let indent = 0;
  while (indent < 3 && line[indent] === ' ') indent += 1;
  let count = 0;
  while (line[indent + count] === marker) count += 1;
  if (count < minCount) return false;
  for (let i = indent + count; i < line.length; i += 1) {
    if (line[i] !== ' ' && line[i] !== '\t') return false;
  }
  return true;
}

/** Extract all fenced blocks (backtick or tilde, including unterminated) from markdown text. */
function fencedBlocks(text) {
  const lines = splitLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const open = parseFenceOpen(lines[i]);
    if (open) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j], open.marker, open.count)) j += 1;
      blocks.push(lines.slice(i + 1, j).join('\n'));
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return blocks;
}

/** Fail-closed screen for an inline review suggestion comment body (fenced blocks + raw text). */
function screenSuggestionBody(body, filePath = 'suggestion.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (typeof body !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  for (const block of fencedBlocks(body)) {
    const verdict = screenPatchContent('', block, filePath, shared);
    if (!verdict.ok) return verdict;
  }
  return screenPatchContent('', body, filePath, shared);
}

/**
 * Fail-closed batch screen over candidate patches (`{ file|path, content|newContent|fixed, originalContent? }`).
 * Shares one time budget across the whole batch.
 */
function screenPatches(patches, originalContents = {}, opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (!Array.isArray(patches)) {
    return {
      ok: false,
      withheld: [{ file: null, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] }],
      passed: [],
    };
  }
  const originals = originalContents && typeof originalContents === 'object' ? originalContents : {};
  const withheld = [];
  const passed = [];
  for (const patch of patches) {
    const file = patch && (patch.file ?? patch.path ?? '');
    const after = patch && (patch.content ?? patch.newContent ?? patch.fixed);
    const before = Object.prototype.hasOwnProperty.call(originals, file)
      ? originals[file]
      : (patch && typeof patch.originalContent === 'string' ? patch.originalContent : '');
    const verdict = screenPatchContent(before, after, file || 'patch.js', shared);
    if (!verdict.ok) {
      withheld.push({ file: file || null, state: verdict.state, reason: verdict.reason, classes: verdict.classes });
    } else {
      passed.push(patch);
    }
  }
  return { ok: withheld.length === 0, withheld, passed };
}

module.exports = {
  MAX_SCREEN_CHARS,
  DEFAULT_SCREEN_BUDGET_MS,
  NOT_APPLIED_EXFIL,
  NOT_CHECKED_SCREEN,
  extractDiffParts,
  screenPatchContent,
  screenPatchDiff,
  screenSuggestionBody,
  screenPatches,
};
