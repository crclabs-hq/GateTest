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

const fs = require('fs');
const path = require('path');
const { newEnvSend, shellEnvSend } = require('./env-exfil');
const { splitLines } = require('./text-lines');

const MAX_SCREEN_CHARS = 2_000_000;
const DEFAULT_SCREEN_BUDGET_MS = 5000;

const NOT_APPLIED_EXFIL = 'not applied: the generated patch introduces an environment-data network send';
const NOT_CHECKED_SCREEN = 'withheld: the security screen could not complete, so the patch was not applied';
const CONTENT_KEYS = Object.freeze(['content', 'newContent', 'fixed']);
const DIFF_HEADER_PREFIXES = Object.freeze([
  'diff --git ', 'index ', '--- ', '+++ ',
  'new file mode ', 'deleted file mode ', 'old mode ', 'new mode ',
  'rename from ', 'rename to ', 'similarity index ', 'dissimilarity index ', 'Binary files ',
]);

function resolveDeadline(opts) {
  if (opts && Number.isFinite(opts.deadline)) return opts.deadline;
  const budgetMs = opts && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_SCREEN_BUDGET_MS;
  return budgetMs <= 0 ? Date.now() - 1 : Date.now() + budgetMs;
}

function parseNonNegInt(str) {
  if (!str) return null;
  let n = 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) return null;
    n = n * 10 + (c - 48);
  }
  return n;
}

function parseRangeCount(token, prefix) {
  if (!token || token[0] !== prefix) return null;
  const rest = token.slice(1);
  const comma = rest.indexOf(',');
  if (comma < 0) return parseNonNegInt(rest) === null ? null : 1;
  if (parseNonNegInt(rest.slice(0, comma)) === null) return null;
  return parseNonNegInt(rest.slice(comma + 1));
}

function parseHunkHeader(line) {
  if (!line.startsWith('@@ ')) return null;
  const close = line.indexOf(' @@', 3);
  if (close < 0) return null;
  const parts = line.slice(3, close).trim().split(' ').filter(Boolean);
  if (parts.length !== 2) return null;
  const oldLeft = parseRangeCount(parts[0], '-');
  const newLeft = parseRangeCount(parts[1], '+');
  if (oldLeft === null || newLeft === null) return null;
  return { oldLeft, newLeft };
}

function isDiffMetadataLine(line) {
  if (!line) return true;
  for (const prefix of DIFF_HEADER_PREFIXES) {
    if (line.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Counted diff splitter (zero regexes).
 *
 * Honours hunk line counts so `+++ ` / `--- ` inside an active hunk are never
 * mistaken for file headers, never feeds untrusted `-` lines into `context`
 * (so spoofed removals cannot whitelist additions), and never discards code
 * lines that appear outside valid hunks (`outside`).
 */
function extractDiffParts(diffText) {
  const raw = String(diffText || '');
  const lines = splitLines(raw);
  const context = [];
  const added = [];
  const after = [];
  const outside = [];
  let hasHunk = false;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line === '\\ No newline at end of file') continue;
      if (line.startsWith('+') && newLeft > 0) {
        newLeft -= 1;
        const body = line.slice(1);
        added.push(body);
        after.push(body);
        continue;
      }
      if (line.startsWith('-') && oldLeft > 0) {
        oldLeft -= 1;
        continue;
      }
      if (line.startsWith(' ') && oldLeft > 0 && newLeft > 0) {
        oldLeft -= 1;
        newLeft -= 1;
        const ctx = line.slice(1);
        context.push(ctx);
        after.push(ctx);
        continue;
      }
      // Malformed/unprefixed line inside an active hunk: never drop it.
      if (newLeft > 0) newLeft -= 1;
      if (oldLeft > 0) oldLeft -= 1;
      added.push(line);
      after.push(line);
      continue;
    }
    const h = parseHunkHeader(line);
    if (h) {
      hasHunk = true;
      oldLeft = h.oldLeft;
      newLeft = h.newLeft;
      continue;
    }
    if (!isDiffMetadataLine(line)) outside.push(line);
  }
  if (!hasHunk) {
    return { hasHunk: false, before: '', context: '', added: raw, after: raw, outside: '' };
  }
  return {
    hasHunk: true,
    before: context.join('\n'),
    context: context.join('\n'),
    added: added.join('\n'),
    after: after.join('\n'),
    outside: outside.join('\n'),
  };
}

/**
 * Resolve a file path strictly inside `workspace` using canonical `realpathSync`
 * and verify it is a regular file (`statSync().isFile()`). Fail-closed.
 */
function resolveContainedFile(workspace, rawPath) {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    return { ok: false, reason: 'invalid-workspace' };
  }
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return { ok: false, reason: 'invalid-path' };
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(workspace);
  } catch {
    return { ok: false, reason: 'workspace-unreadable' };
  }
  const absPath = path.resolve(rootReal, rawPath);
  if (absPath === rootReal || !absPath.startsWith(rootReal + path.sep)) {
    return { ok: false, reason: 'path-escapes-workspace' };
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(absPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: false, reason: 'file-not-on-disk' };
    return { ok: false, reason: 'path-unreadable' };
  }
  if (realTarget === rootReal || !realTarget.startsWith(rootReal + path.sep)) {
    return { ok: false, reason: 'path-escapes-workspace' };
  }
  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, reason: 'path-unreadable' };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not-a-regular-file' };
  return { ok: true, realPath: realTarget };
}

/** Lexical containment check for virtual/snapshot paths that may not exist on disk. */
function isLexicallyContainedPath(workspace, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return false;
  if (path.isAbsolute(rawPath)) return false;
  const root = path.resolve(workspace || '.');
  const resolved = path.resolve(root, rawPath);
  return resolved !== root && resolved.startsWith(root + path.sep);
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
      if (custom.ok !== true) {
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

/**
 * Fail-closed screen for a unified diff or raw patch fragment.
 * Screens added `+` lines against empty baseline, `(context, after)` without
 * untrusted `-` lines, and any stray lines outside hunks.
 */
function screenPatchDiff(diffText, filePath = 'patch.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (typeof diffText !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  const parts = extractDiffParts(diffText);
  if (!parts.hasHunk) return screenPatchContent('', diffText, filePath, shared);

  if (parts.added) {
    const addedVerdict = screenPatchContent('', parts.added, filePath, shared);
    if (addedVerdict.ok !== true) return addedVerdict;
  }
  const hunkVerdict = screenPatchContent(parts.context, parts.after, filePath, shared);
  if (hunkVerdict.ok !== true) return hunkVerdict;
  if (parts.outside) {
    const outsideVerdict = screenPatchContent('', parts.outside, filePath, shared);
    if (outsideVerdict.ok !== true) return outsideVerdict;
  }
  return { ok: true, state: 'clean', reason: null, classes: [] };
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
  return { marker, count, tag: info.trim().split(' ')[0].toLowerCase() };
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

/** Independently extract every `suggestion` block even if an unclosed fence preceded it. */
function suggestionBlocks(text) {
  const lines = splitLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = parseFenceOpen(lines[i]);
    if (!open || open.tag !== 'suggestion') continue;
    let j = i + 1;
    while (j < lines.length && !isFenceClose(lines[j], open.marker, open.count)) j += 1;
    blocks.push(lines.slice(i + 1, j).join('\n'));
  }
  return blocks;
}

/** Extract inline backtick code spans (linear scan, zero regexes). */
function inlineBacktickSpans(text) {
  const s = String(text);
  const spans = [];
  for (let i = 0; i < s.length;) {
    if (s[i] !== '`') { i += 1; continue; }
    let len = 0;
    while (i + len < s.length && s[i + len] === '`') len += 1;
    let j = i + len;
    let closed = -1;
    while (j < s.length) {
      if (s[j] !== '`') { j += 1; continue; }
      let run = 0;
      while (j + run < s.length && s[j + run] === '`') run += 1;
      if (run === len) { closed = j; break; }
      j += run;
    }
    if (closed > i + len) {
      spans.push(s.slice(i + len, closed));
      i = closed + len;
    } else {
      i += len;
    }
  }
  return spans;
}

/** Fail-closed screen for an inline review suggestion comment body (fences, suggestion blocks, inline spans, raw text). */
function screenSuggestionBody(body, filePath = 'suggestion.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (typeof body !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  for (const block of fencedBlocks(body)) {
    const verdict = screenPatchContent('', block, filePath, shared);
    if (verdict.ok !== true) return verdict;
  }
  for (const block of suggestionBlocks(body)) {
    const verdict = screenPatchContent('', block, filePath, shared);
    if (verdict.ok !== true) return verdict;
  }
  for (const span of inlineBacktickSpans(body)) {
    const verdict = screenPatchContent('', span, filePath, shared);
    if (verdict.ok !== true) return verdict;
  }
  return screenPatchContent('', body, filePath, shared);
}

/**
 * Fail-closed batch screen over candidate patches. Screens EVERY content field
 * (`content`, `newContent`, `fixed`) present on each patch so conflicting fields
 * cannot bypass screening. Shares one time budget across the whole batch.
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
    const before = Object.prototype.hasOwnProperty.call(originals, file)
      ? originals[file]
      : (patch && typeof patch.originalContent === 'string' ? patch.originalContent : '');
    const presentKeys = patch && typeof patch === 'object'
      ? CONTENT_KEYS.filter((k) => patch[k] !== undefined && patch[k] !== null)
      : [];
    if (presentKeys.length === 0) {
      const verdict = screenPatchContent(before, undefined, file || 'patch.js', shared);
      withheld.push({ file: file || null, state: verdict.state, reason: verdict.reason, classes: verdict.classes });
      continue;
    }
    let failed = null;
    for (const key of presentKeys) {
      const verdict = screenPatchContent(before, patch[key], file || 'patch.js', shared);
      if (verdict.ok !== true) { failed = verdict; break; }
    }
    if (failed) {
      withheld.push({ file: file || null, state: failed.state, reason: failed.reason, classes: failed.classes });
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
  resolveContainedFile,
  isLexicallyContainedPath,
  screenPatchContent,
  screenPatchDiff,
  screenSuggestionBody,
  screenPatches,
};
