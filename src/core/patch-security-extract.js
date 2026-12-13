'use strict';

/**
 * Pure zero-regex extractors and path-containment helpers for
 * `src/core/patch-security-screen.js` (KI #238 item 4b).
 */

const fs = require('fs');
const path = require('path');
const { splitLines } = require('./text-lines');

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
  return { oldLeft, newLeft };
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
  if (line.startsWith('Binary files ') && line.endsWith(' differ')) return true;
  return false;
}

/**
 * Counted diff splitter (zero regexes).
 *
 * Honours hunk line counts so `+++ ` / `--- ` inside active hunks stay hunk lines,
 * only skips strictly safe paired file headers / metadata outside hunks, preserves
 * extra `+` lines after understated hunk counts into `added`/`after`, never feeds
 * untrusted `-` lines into `context`, and never drops non-metadata outside lines.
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

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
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

function extractFenceTag(info) {
  const trimmed = info.trimStart();
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === ' ' || ch === '\t' || ch === '{') { end = i; break; }
  }
  return trimmed.slice(0, end).toLowerCase();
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
  return { marker, count, tag: extractFenceTag(info) };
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

/** Independently extract EVERY fence opener (any tag, including nested or after unclosed fences). */
function independentFenceBlocks(text) {
  const lines = splitLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const open = parseFenceOpen(lines[i]);
    if (!open) continue;
    let j = i + 1;
    while (j < lines.length && !isFenceClose(lines[j], open.marker, open.count)) j += 1;
    blocks.push(lines.slice(i + 1, j).join('\n'));
  }
  return blocks;
}

function isIndentedCodeLine(line) {
  return line.startsWith('    ') || line.startsWith('\t');
}

function stripOneIndent(line) {
  if (line.startsWith('    ')) return line.slice(4);
  if (line.startsWith('\t')) return line.slice(1);
  return line;
}

/** Extract 4-space or tab-indented Markdown code blocks (linear scan, zero regexes). */
function indentedBlocks(text) {
  const lines = splitLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    if (isIndentedCodeLine(lines[i]) && lines[i].trim().length > 0 && (i === 0 || lines[i - 1].trim().length === 0)) {
      let j = i;
      while (j + 1 < lines.length) {
        if (isIndentedCodeLine(lines[j + 1])) { j += 1; continue; }
        if (lines[j + 1].trim().length === 0 && j + 2 < lines.length && isIndentedCodeLine(lines[j + 2]) && lines[j + 2].trim().length > 0) {
          j += 1;
          continue;
        }
        break;
      }
      blocks.push(lines.slice(i, j + 1).map(stripOneIndent).join('\n'));
      i = j + 1;
    } else {
      i += 1;
    }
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

module.exports = {
  parseHunkHeader,
  isSafeDiffMetadataLine,
  extractDiffParts,
  resolveContainedFile,
  isLexicallyContainedPath,
  parseFenceOpen,
  fencedBlocks,
  independentFenceBlocks,
  indentedBlocks,
  inlineBacktickSpans,
};
