'use strict';

/**
 * Engine-layer fail-closed patch security screen (KI #238 item 4b).
 *
 * Wraps the canonical `src/core/env-exfil.js` (`newEnvSend`, `shellEnvSend`,
 * `sitesOf`, `textEnvSends`) for every non-route patch writer that ships in
 * `@gatetest/cli` (`src/core/` and shipped `scripts/`), which cannot import
 * from `website/`.
 *
 * Three-state, fail-closed:
 *   - `clean`       (`ok: true`)  — screened within budget with no new env-exfil
 *   - `refused`     (`ok: false`) — introduces a new environment-data send
 *   - `not_checked` (`ok: false`) — invalid input, oversized, timed out, or threw
 */

const fs = require('fs');
const path = require('path');
const { newEnvSend, shellEnvSend, sitesOf, textEnvSends } = require('./env-exfil');
const {
  extractDiffParts,
  fencedBlocks,
  independentFenceBlocks,
  indentedBlocks,
  inlineBacktickSpans,
} = require('./patch-security-extract');

const MAX_SCREEN_CHARS = 2_000_000;
const DEFAULT_SCREEN_BUDGET_MS = 5000;

const NOT_APPLIED_EXFIL = 'not applied: the generated patch introduces an environment-data network send';
const NOT_CHECKED_SCREEN = 'withheld: the security screen could not complete, so the patch was not applied';
const CONTENT_KEYS = Object.freeze(['content', 'newContent', 'fixed']);
const NET_SIGNALS = Object.freeze([
  'http://', 'https://', 'fetch', 'axios', 'got', 'ky', 'superagent',
  'undici', 'sendBeacon', 'XMLHttpRequest', 'Request', 'http.', 'https.',
  "'http'", '"http"', "'https'", '"https"', 'node:http', 'node:https',
]);

function resolveDeadline(opts) {
  if (opts && Number.isFinite(opts.deadline)) return opts.deadline;
  const budgetMs = opts && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_SCREEN_BUDGET_MS;
  return budgetMs <= 0 ? Date.now() - 1 : Date.now() + budgetMs;
}

/** Zero-regex mirror of env-exfil's environment mention check (`env` or JS escape). */
function mentionsEnvironmentText(text) {
  if (text.includes('env')) return true;
  for (let i = 0; i + 1 < text.length; i += 1) {
    if (text[i] !== '\\') continue;
    const next = text[i + 1];
    if (next === 'u' || next === 'x' || (next >= '0' && next <= '7')) return true;
  }
  return false;
}

function countByHost(hosts) {
  const counts = new Map();
  for (const h of hosts) {
    const key = h === null ? '__hostless__' : h;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function hostCountGrew(beforeCounts, afterCounts) {
  for (const [host, count] of afterCounts) {
    if (count > (beforeCounts.get(host) || 0)) return true;
  }
  return false;
}

function hasNetSignal(text) {
  const s = String(text || '');
  for (const token of NET_SIGNALS) {
    if (s.includes(token)) return true;
  }
  return false;
}

/** Zero-regex delimiter-stack balancer for mid-function and mid-callback diff fragments (`{}`, `()`, `[]`). */
function balanceDelimiters(code) {
  const openToClose = { '{': '}', '(': ')', '[': ']' };
  const closeToOpen = { '}': '{', ')': '(', ']': '[' };
  const stack = [];
  const unmatched = [];
  let quote = '';
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n' && code[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i + 1 < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
    if (openToClose[ch]) stack.push(ch);
    else if (closeToOpen[ch]) {
      if (stack.length > 0 && stack[stack.length - 1] === closeToOpen[ch]) stack.pop();
      else unmatched.push(ch);
    }
  }
  if (unmatched.length === 0 && stack.length === 0) return code;
  const prefixParts = [];
  for (let k = unmatched.length - 1; k >= 0; k -= 1) {
    if (unmatched[k] === ')' && k > 0 && unmatched[k - 1] === '}') {
      prefixParts.push('__gt__(async () => {\n');
      k -= 1;
    } else if (unmatched[k] === '}') prefixParts.push('{\n');
    else if (unmatched[k] === ')') prefixParts.push('__gt__(\n');
    else if (unmatched[k] === ']') prefixParts.push('[\n');
  }
  let suffix = '';
  for (let k = stack.length - 1; k >= 0; k -= 1) suffix += `\n${openToClose[stack[k]]}`;
  return `${prefixParts.join('')}${code}${suffix}`;
}

function sitesOfBalanced(code) {
  const first = sitesOf(code, { wide: true });
  if (first.ok) return first;
  const balanced = balanceDelimiters(code);
  const candidates = [];
  if (balanced !== code) candidates.push(balanced);
  candidates.push(`async function __gt__() {\n${balanced}\n}`);
  if (code.includes('catch') || code.includes('finally')) {
    const tryBal = balanceDelimiters(`try {\n${code}`);
    candidates.push(tryBal, `async function __gt__() {\n${tryBal}\n}`);
  }
  if (code.includes('else')) {
    const ifBal = balanceDelimiters(`if (1) {\n${code}`);
    candidates.push(ifBal, `async function __gt__() {\n${ifBal}\n}`);
  }
  for (const cand of candidates) {
    const res = sitesOf(cand, { wide: true });
    if (res.ok) return res;
  }
  return first;
}

/**
 * Count-based env-send comparison between `before` and `after`.
 * Never uses substring host whitelisting (`was.includes(h)`), balances
 * mid-function/callback/try/if delimiter fragments before AST analysis, and
 * fails closed when an unparseable env-mentioning addition carries net signals.
 */
function envSendCountGrew(before, after, addedText = '') {
  const was = String(before);
  const now = String(after);
  if (hostCountGrew(countByHost(textEnvSends(was)), countByHost(textEnvSends(now)))) {
    return true;
  }
  if (!mentionsEnvironmentText(now)) return false;
  const astBefore = sitesOfBalanced(was);
  const astAfter = sitesOfBalanced(now);
  if (astAfter.ok) {
    const beforeHosts = astBefore.ok ? astBefore.sites.map((s) => s.host) : [];
    const afterHosts = astAfter.sites.map((s) => s.host);
    return hostCountGrew(countByHost(beforeHosts), countByHost(afterHosts));
  }
  return astBefore.ok
    || hasNetSignal(addedText)
    || (hasNetSignal(now) && addedText.trim().length > 0);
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
 * Fail-closed screen for a diff or raw patch fragment.
 * Screens added `+` lines against empty baseline, `(context, after)` via both
 * `screenPatchContent` and count-based `envSendCountGrew` (never allowing
 * untrusted context comments or pre-existing sends to whitelist added sends),
 * and any stray lines outside hunks.
 */
function screenPatchDiff(diffText, filePath = 'patch.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (Date.now() > deadline) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
  }
  if (typeof diffText !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  if (diffText.length > MAX_SCREEN_CHARS) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['too-large'] };
  }
  const parts = extractDiffParts(diffText);
  if (!parts.hasHunk) return screenPatchContent('', diffText, filePath, shared);

  if (parts.added) {
    const addedVerdict = screenPatchContent('', parts.added, filePath, shared);
    if (addedVerdict.ok !== true) return addedVerdict;
  }
  const hunkVerdict = screenPatchContent(parts.context, parts.after, filePath, shared);
  if (hunkVerdict.ok !== true) return hunkVerdict;
  if (!(opts && typeof opts.screenFn === 'function')) {
    try {
      if (envSendCountGrew(parts.context, parts.after, parts.added)) {
        return { ok: false, state: 'refused', reason: NOT_APPLIED_EXFIL, classes: ['env-send'] };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, state: 'not_checked', reason: `${NOT_CHECKED_SCREEN} (${msg})`, classes: ['screen-error'] };
    }
    if (Date.now() > deadline) {
      return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
    }
  }
  if (parts.outside) {
    const outsideVerdict = screenPatchContent('', parts.outside, filePath, shared);
    if (outsideVerdict.ok !== true) return outsideVerdict;
    const combined = [parts.outside, parts.after].filter(Boolean).join('\n');
    const combinedVerdict = screenPatchContent(parts.context, combined, filePath, shared);
    if (combinedVerdict.ok !== true) return combinedVerdict;
    if (!(opts && typeof opts.screenFn === 'function')) {
      try {
        if (envSendCountGrew(parts.context, combined, [parts.outside, parts.added].filter(Boolean).join('\n'))) {
          return { ok: false, state: 'refused', reason: NOT_APPLIED_EXFIL, classes: ['env-send'] };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, state: 'not_checked', reason: `${NOT_CHECKED_SCREEN} (${msg})`, classes: ['screen-error'] };
      }
      if (Date.now() > deadline) {
        return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
      }
    }
  }
  return { ok: true, state: 'clean', reason: null, classes: [] };
}

/** Fail-closed screen for an inline review suggestion comment body (fences, nested/unclosed fences, indented blocks, inline spans, raw text). */
function screenSuggestionBody(body, filePath = 'suggestion.js', opts = {}) {
  const deadline = resolveDeadline(opts);
  const shared = { ...opts, deadline };
  if (Date.now() > deadline) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['screen-timeout'] };
  }
  if (typeof body !== 'string') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['invalid-input'] };
  }
  if (body.length > MAX_SCREEN_CHARS) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: ['too-large'] };
  }
  const indFences = independentFenceBlocks(body, { deadline });
  if (!indFences.ok) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: [indFences.reason] };
  }
  const inlineSpans = inlineBacktickSpans(body, { deadline });
  if (!inlineSpans.ok) return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: [inlineSpans.reason] };
  const indBlocks = indentedBlocks(body, { deadline });
  if (!indBlocks.ok) return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SCREEN, classes: [indBlocks.reason] };
  const seen = new Set();
  const candidates = [...fencedBlocks(body), ...indFences.blocks, ...indBlocks.blocks, ...inlineSpans.spans];
  for (const snippet of candidates) {
    if (seen.has(snippet)) continue;
    seen.add(snippet);
    const verdict = screenPatchContent('', snippet, filePath, shared);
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
