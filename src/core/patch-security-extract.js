'use strict';

/**
 * Pure zero-regex diff extractors for `src/core/patch-security-screen.js`
 * (KI #238 item 4b). Re-exports Markdown extractors from `./patch-security-md`.
 */

const md = require('./patch-security-md');
const { splitAllLines } = md;

const UNSAFE_META_CHARS = new Set([';', '(', ')', '{', '}', "'", '"', '`', '$', '=', '|', '&', '<', '>']);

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

function isHexString(str) {
  if (!str) return false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

function isOctalString(str) {
  if (!str) return false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 55) return false;
  }
  return true;
}

function hasUnsafeMetaChar(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (UNSAFE_META_CHARS.has(line[i])) return true;
  }
  return false;
}

function isSinglePathToken(str) {
  if (!str) return false;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ' ' || str[i] === '\t') return false;
  }
  return true;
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
  return { oldLeft, newLeft, trailing: line.slice(close + 3).trim() };
}

/** True iff `line` is a strictly safe `--- <single-path>` or `+++ <single-path>` header. */
function isSafeSinglePathHeader(line, prefix) {
  if (!line.startsWith(prefix) || hasUnsafeMetaChar(line)) return false;
  const rest = line.slice(prefix.length);
  const tab = rest.indexOf('\t');
  const pathPart = (tab >= 0 ? rest.slice(0, tab) : rest).trimEnd();
  return isSinglePathToken(pathPart);
}

/** True iff `line` strictly matches a safe non-code diff metadata line. */
function isSafeDiffMetadataLine(line) {
  if (!line) return true;
  if (hasUnsafeMetaChar(line)) return false;
  if (line.startsWith('diff --git ')) {
    const parts = line.slice(11).trim().split(' ').filter(Boolean);
    return parts.length === 2;
  }
  if (line.startsWith('index ')) {
    const parts = line.slice(6).trim().split(' ').filter(Boolean);
    if (parts.length < 1 || parts.length > 2) return false;
    const range = parts[0].split('..');
    if (range.length !== 2 || !isHexString(range[0]) || !isHexString(range[1])) return false;
    return parts.length === 1 || isOctalString(parts[1]);
  }
  for (const modePrefix of ['new file mode ', 'deleted file mode ', 'old mode ', 'new mode ']) {
    if (line.startsWith(modePrefix)) return isOctalString(line.slice(modePrefix.length).trim());
  }
  if (line.startsWith('rename from ')) return isSinglePathToken(line.slice(12).trim());
  if (line.startsWith('rename to ')) return isSinglePathToken(line.slice(10).trim());
  for (const idxPrefix of ['similarity index ', 'dissimilarity index ']) {
    if (line.startsWith(idxPrefix)) {
      const pct = line.slice(idxPrefix.length).trim();
      return pct.endsWith('%') && parseNonNegInt(pct.slice(0, -1)) !== null;
    }
  }
  if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
    const middle = line.slice(13, -7);
    const parts = middle.split(' and ');
    return parts.length === 2 && isSinglePathToken(parts[0]) && isSinglePathToken(parts[1]);
  }
  return false;
}

/**
 * Counted diff splitter (zero regexes).
 *
 * Honours hunk line counts, always strips `+` and `' '` inside active hunks,
 * skips only strictly safe paired file headers / metadata outside hunks, keeps
 * extra `+` and `' '` lines after understated hunk counts in `after`/`context`,
 * preserves trailing hunk-header comments into `outside`, never feeds untrusted
 * `-` lines into `context`, and never drops non-metadata outside lines.
 */
function extractDiffParts(diffText) {
  const raw = String(diffText || '');
  const lines = splitAllLines(raw);
  const context = [];
  const added = [];
  const after = [];
  const outside = [];
  let hasHunk = false;
  let oldLeft = 0;
  let newLeft = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (oldLeft > 0 || newLeft > 0) {
      if (line === '\\ No newline at end of file') continue;
      if (line.startsWith('+')) {
        if (newLeft > 0) newLeft -= 1;
        else oldLeft -= 1;
        const body = line.slice(1);
        added.push(body);
        after.push(body);
        continue;
      }
      if (line.startsWith('-') && oldLeft > 0) {
        oldLeft -= 1;
        continue;
      }
      if (line.startsWith(' ')) {
        if (oldLeft > 0) oldLeft -= 1;
        if (newLeft > 0) newLeft -= 1;
        const ctx = line.slice(1);
        context.push(ctx);
        after.push(ctx);
        continue;
      }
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
      if (h.trailing) outside.push(h.trailing);
      continue;
    }
    if (isSafeSinglePathHeader(line, '--- ') && i + 1 < lines.length && isSafeSinglePathHeader(lines[i + 1], '+++ ')) {
      i += 1;
      continue;
    }
    if (isSafeDiffMetadataLine(line)) continue;
    if (hasHunk && line.startsWith('+')) {
      const body = line.slice(1);
      added.push(body);
      after.push(body);
      continue;
    }
    if (hasHunk && line.startsWith(' ')) {
      const ctx = line.slice(1);
      context.push(ctx);
      after.push(ctx);
      continue;
    }
    outside.push(line);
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

module.exports = {
  ...md,
  parseHunkHeader,
  isSafeDiffMetadataLine,
  extractDiffParts,
};
