'use strict';

/**
 * Pure zero-regex diff and Markdown extractors for
 * `src/core/patch-security-screen.js` (KI #238 item 4b).
 */

const UNSAFE_META_CHARS = new Set([';', '(', ')', '{', '}', "'", '"', '`', '$', '=', '|', '&', '<', '>']);

/** Zero-regex line splitter honouring CRLF, LF, and standalone CR. */
function splitAllLines(text) {
  const s = String(text || '');
  const lines = [];
  let start = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\r') {
      lines.push(s.slice(start, i));
      if (s[i + 1] === '\n') i += 1;
      start = i + 1;
    } else if (ch === '\n') {
      lines.push(s.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(s.slice(start));
  return lines;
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
 * Honours hunk line counts so `+++ ` / `--- ` inside active hunks stay hunk lines,
 * only skips strictly safe paired file headers / metadata outside hunks, preserves
 * extra `+` and `' '` lines after understated hunk counts into `after`/`context`,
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

function extractFenceTag(info) {
  const trimmed = info.trimStart();
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === ' ' || ch === '\t' || ch === '{') { end = i; break; }
  }
  return trimmed.slice(0, end).toLowerCase();
}

function parseFenceOpenRaw(str) {
  const marker = str[0];
  if (marker !== '`' && marker !== '~') return null;
  let count = 0;
  while (str[count] === marker) count += 1;
  if (count < 3) return null;
  const info = str.slice(count);
  if (marker === '`' && info.includes('`')) return null;
  return { marker, count, tag: extractFenceTag(info) };
}

function isFenceCloseRaw(str, marker, minCount) {
  let count = 0;
  while (str[count] === marker) count += 1;
  if (count < minCount) return false;
  for (let i = count; i < str.length; i += 1) {
    if (str[i] !== ' ' && str[i] !== '\t') return false;
  }
  return true;
}

function parseFenceOpen(line) {
  let indent = 0;
  while (indent < 3 && line[indent] === ' ') indent += 1;
  return parseFenceOpenRaw(line.slice(indent));
}

function isFenceClose(line, marker, minCount) {
  let indent = 0;
  while (indent < 3 && line[indent] === ' ') indent += 1;
  return isFenceCloseRaw(line.slice(indent), marker, minCount);
}

/** CommonMark 4-column tab-stop indentation measurement. */
function leadingIndentInfo(line) {
  let col = 0;
  let idx = 0;
  let cutIdx = -1;
  let extraSpaces = 0;
  while (idx < line.length) {
    const ch = line[idx];
    if (ch === ' ') {
      col += 1;
      idx += 1;
    } else if (ch === '\t') {
      col += 4 - (col % 4);
      idx += 1;
    } else {
      break;
    }
    if (cutIdx < 0 && col >= 4) {
      cutIdx = idx;
      extraSpaces = col - 4;
    }
  }
  return { col, idx, cutIdx, extraSpaces };
}

function stripColumns(str, maxCols) {
  if (maxCols <= 0) return str;
  let col = 0;
  let idx = 0;
  while (idx < str.length && col < maxCols) {
    const ch = str[idx];
    if (ch === ' ') { col += 1; idx += 1; }
    else if (ch === '\t') {
      const next = col + (4 - (col % 4));
      idx += 1;
      if (next > maxCols) return `${' '.repeat(next - maxCols)}${str.slice(idx)}`;
      col = next;
    } else {
      break;
    }
  }
  return str.slice(idx);
}

function matchListMarker(str, pos) {
  const ch = str[pos];
  if ((ch === '-' || ch === '*' || ch === '+') && (str[pos + 1] === ' ' || str[pos + 1] === '\t')) return 2;
  let d = pos;
  while (d < str.length && d - pos < 9 && str.charCodeAt(d) >= 48 && str.charCodeAt(d) <= 57) d += 1;
  if (d > pos && (str[d] === '.' || str[d] === ')') && (str[d + 1] === ' ' || str[d + 1] === '\t')) return d - pos + 2;
  return 0;
}

function stripBlockquotes(line) {
  let i = 0;
  let quoteDepth = 0;
  while (i < line.length) {
    let j = i;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    if (line[j] === '>') {
      quoteDepth += 1;
      i = j + 1;
      if (line[i] === ' ' || line[i] === '\t') i += 1;
    } else break;
  }
  return { rest: line.slice(i), quoteDepth };
}

/** Strip CommonMark blockquote (`>`) markers, list markers (`- `, `* `, `+ `, `1. `), and indentation. */
function stripContainerPrefix(line) {
  let i = 0;
  let quoteDepth = 0;
  let leadCols = 0;
  while (i < line.length) {
    const indent = leadingIndentInfo(line.slice(i));
    const j = i + indent.idx;
    if (line[j] === '>') {
      quoteDepth += 1;
      i = j + 1;
      if (line[i] === ' ' || line[i] === '\t') i += 1;
      leadCols = 0;
      continue;
    }
    const listLen = matchListMarker(line, j);
    if (listLen > 0) {
      leadCols += indent.col + listLen;
      i = j + listLen;
      continue;
    }
    leadCols += indent.col;
    i = j;
    break;
  }
  return { rest: line.slice(i), quoteDepth, leadCols };
}

function stripMatchingBodyPrefix(line, quoteDepth, leadCols) {
  let i = 0;
  let stripped = 0;
  while (stripped < quoteDepth && i < line.length) {
    let j = i;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    if (line[j] === '>') {
      stripped += 1;
      i = j + 1;
      if (line[i] === ' ' || line[i] === '\t') i += 1;
    } else break;
  }
  return stripColumns(line.slice(i), leadCols);
}

/** Extract all top-level fenced blocks (backtick or tilde, including unterminated). */
function fencedBlocks(text) {
  const lines = splitAllLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const open = parseFenceOpen(lines[i]);
    if (open) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j], open.marker, open.count)) j += 1;
      blocks.push(lines.slice(i + 1, j).join('\n'));
      i = j + 1;
    } else i += 1;
  }
  return blocks;
}

/** Independently extract EVERY fence opener (any tag, blockquote/list-nested, indented, or after unclosed fences). */
function independentFenceBlocks(text) {
  const lines = splitAllLines(String(text));
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const c = stripContainerPrefix(lines[i]);
    const open = parseFenceOpenRaw(c.rest);
    if (!open) continue;
    let j = i + 1;
    while (j < lines.length) {
      const inner = stripContainerPrefix(lines[j]);
      if (isFenceCloseRaw(inner.rest, open.marker, open.count)) break;
      j += 1;
    }
    const body = lines.slice(i + 1, j).map((l) => stripMatchingBodyPrefix(l, c.quoteDepth, c.leadCols));
    blocks.push(body.join('\n'));
  }
  return blocks;
}

function isIndentedCodeLine(line) {
  return leadingIndentInfo(line).col >= 4;
}

function stripOneIndent(line) {
  const info = leadingIndentInfo(line);
  if (info.cutIdx < 0) return line;
  return `${' '.repeat(info.extraSpaces)}${line.slice(info.cutIdx)}`;
}

function extractIndentedFromLines(lines) {
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    if (isIndentedCodeLine(lines[i]) && lines[i].trim().length > 0) {
      let j = i;
      while (j + 1 < lines.length) {
        if (isIndentedCodeLine(lines[j + 1])) { j += 1; continue; }
        if (lines[j + 1].trim().length === 0) {
          let k = j + 1;
          while (k < lines.length && lines[k].trim().length === 0) k += 1;
          if (k < lines.length && isIndentedCodeLine(lines[k]) && lines[k].trim().length > 0) { j = k; continue; }
        }
        break;
      }
      blocks.push(lines.slice(i, j + 1).map(stripOneIndent).join('\n'));
      i = j + 1;
    } else i += 1;
  }
  return blocks;
}

/** Extract CommonMark 4-column indented code blocks (spaces, tab stops, multi-blank-line, post-heading, and blockquote-nested). */
function indentedBlocks(text) {
  const lines = splitAllLines(String(text));
  const rawBlocks = extractIndentedFromLines(lines);
  const quoted = lines.map((l) => stripBlockquotes(l));
  if (!quoted.some((q) => q.quoteDepth > 0)) return rawBlocks;
  return [...rawBlocks, ...extractIndentedFromLines(quoted.map((q) => q.rest))];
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
  splitAllLines,
  parseHunkHeader,
  isSafeDiffMetadataLine,
  extractDiffParts,
  parseFenceOpen,
  fencedBlocks,
  independentFenceBlocks,
  indentedBlocks,
  inlineBacktickSpans,
};
