'use strict';

/**
 * Pure zero-regex CommonMark/GFM Markdown code extractors for
 * `src/core/patch-security-screen.js` (KI #238 item 4b).
 * Linear/budgeted: O(L) prefix & closer indexing, O(N) unmatched backtick memo.
 */

const MAX_FENCE_BLOCKS = 256;
const MAX_INLINE_SPANS = 512;
const MAX_CLOSER_PROBES = 65_536;
const MIN_TOTAL_EXTRACT_CHARS = 256_000;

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

function extractFenceTag(info) {
  const trimmed = info.trimStart();
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === '{') { end = i; break; }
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
  for (let i = count; i < str.length; i += 1) if (str[i] !== ' ' && str[i] !== '\t') return false;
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

/** CommonMark 4-column tab-stop indentation measurement starting at `start`. */
function leadingIndentInfo(line, start = 0) {
  let col = 0;
  let idx = start;
  let cutIdx = -1;
  let extraSpaces = 0;
  while (idx < line.length) {
    if (line[idx] === ' ') { col += 1; idx += 1; }
    else if (line[idx] === '\t') { col += 4 - (col % 4); idx += 1; }
    else break;
    if (cutIdx < 0 && col >= 4) { cutIdx = idx; extraSpaces = col - 4; }
  }
  return { col, idx: idx - start, cutIdx: cutIdx < 0 ? -1 : cutIdx - start, extraSpaces };
}

function stripColumns(str, maxCols) {
  if (maxCols <= 0) return str;
  let col = 0;
  let idx = 0;
  while (idx < str.length && col < maxCols) {
    if (str[idx] === ' ') { col += 1; idx += 1; }
    else if (str[idx] === '\t') {
      const next = col + (4 - (col % 4));
      idx += 1;
      if (next > maxCols) return `${' '.repeat(next - maxCols)}${str.slice(idx)}`;
      col = next;
    } else break;
  }
  return str.slice(idx);
}

function matchListMarker(str, pos) {
  const ch = str[pos];
  if ((ch === '-' || ch === '*' || ch === '+') && (str[pos + 1] === ' ' || str[pos + 1] === '\t')) return 2;
  let d = pos;
  while (d < str.length && d - pos < 9 && str.charCodeAt(d) >= 48 && str.charCodeAt(d) <= 57) d += 1;
  return d > pos && (str[d] === '.' || str[d] === ')') && (str[d + 1] === ' ' || str[d + 1] === '\t') ? d - pos + 2 : 0;
}

function stripBlockquotes(line, maxDepth = Infinity) {
  let i = 0;
  let quoteDepth = 0;
  while (quoteDepth < maxDepth && i < line.length) {
    let j = i;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    if (line[j] !== '>') break;
    quoteDepth += 1;
    i = j + 1;
    if (line[i] === ' ' || line[i] === '\t') i += 1;
  }
  return { rest: line.slice(i), quoteDepth };
}

/** Strip CommonMark blockquote (`>`) markers, list markers (`- `, `* `, `+ `, `1. `), and indentation. */
function stripContainerPrefix(line) {
  let i = 0;
  let quoteDepth = 0;
  let leadCols = 0;
  while (i < line.length) {
    const indent = leadingIndentInfo(line, i);
    const j = i + indent.idx;
    if (line[j] === '>') {
      quoteDepth += 1;
      i = j + 1;
      if (line[i] === ' ' || line[i] === '\t') i += 1;
      leadCols = 0;
      continue;
    }
    const listLen = matchListMarker(line, j);
    if (listLen > 0) { leadCols += indent.col + listLen; i = j + listLen; continue; }
    leadCols += indent.col;
    i = j;
    break;
  }
  return { rest: line.slice(i), quoteDepth, leadCols };
}

function stripMatchingBodyPrefix(line, quoteDepth, leadCols) {
  return stripColumns(stripBlockquotes(line, quoteDepth).rest, leadCols);
}

/** Extract all top-level fenced blocks (linear O(L)). */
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

function matchesContainerCloser(line, quoteDepth, leadCols, marker, minCount) {
  const q = stripBlockquotes(line, quoteDepth);
  return q.quoteDepth === quoteDepth && isFenceClose(stripColumns(q.rest, leadCols), marker, minCount);
}

function findCloserLine(closerList, startIdx, minCount, lines, c, marker, deadline, state) {
  let lo = 0;
  let hi = closerList.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (closerList[mid].idx <= startIdx) lo = mid + 1;
    else hi = mid;
  }
  for (let k = lo; k < closerList.length; k += 1) {
    state.probes += 1;
    if (state.probes > MAX_CLOSER_PROBES) return { err: 'too-large', idx: -1 };
    if ((state.probes & 1023) === 0 && deadline !== null && Date.now() > deadline) return { err: 'screen-timeout', idx: -1 };
    if (closerList[k].count < minCount) continue;
    const candIdx = closerList[k].idx;
    if (matchesContainerCloser(lines[candIdx], c.quoteDepth, c.leadCols, marker, minCount)) return { err: null, idx: candIdx };
  }
  return { err: null, idx: -1 };
}

/**
 * Bounded, budget-aware independent fence extractor (O(L) prefix/closer indexing,
 * container-matched closers so inner quotes/lists/indented lines cannot close an outer fence).
 * Returns `{ ok: true, blocks }` or `{ ok: false, reason: 'screen-timeout'|'too-large', blocks: [] }`.
 */
function independentFenceBlocks(text, opts = {}) {
  const s = String(text || '');
  const deadline = opts && Number.isFinite(opts.deadline) ? opts.deadline : null;
  const maxTotalChars = opts && Number.isFinite(opts.maxTotalChars) ? opts.maxTotalChars : Math.max(MIN_TOTAL_EXTRACT_CHARS, s.length * 4);
  const maxBlocks = opts && Number.isFinite(opts.maxBlocks) ? opts.maxBlocks : MAX_FENCE_BLOCKS;
  if (deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };

  const lines = splitAllLines(s);
  const stripped = new Array(lines.length);
  const closers = { '`': [], '~': [] };
  const prefixLen = new Array(lines.length + 1);
  prefixLen[0] = 0;
  let ticks = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if ((++ticks & 1023) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
    const c = stripContainerPrefix(lines[i]);
    stripped[i] = c;
    prefixLen[i + 1] = prefixLen[i] + lines[i].length + 1;
    const ch = c.rest[0];
    if ((ch === '`' || ch === '~') && isFenceCloseRaw(c.rest, ch, 3)) {
      let count = 0;
      while (c.rest[count] === ch) count += 1;
      closers[ch].push({ idx: i, count });
    }
  }

  const blocks = [];
  const state = { probes: 0 };
  let totalChars = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if ((++ticks & 255) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
    const c = stripped[i];
    const open = parseFenceOpenRaw(c.rest);
    if (!open) continue;
    if (blocks.length >= maxBlocks) return { ok: false, reason: 'too-large', blocks: [] };
    const found = findCloserLine(closers[open.marker], i, open.count, lines, c, open.marker, deadline, state);
    if (found.err) return { ok: false, reason: found.err, blocks: [] };
    const endIdx = found.idx >= 0 ? found.idx : lines.length;
    if (totalChars + (prefixLen[endIdx] - prefixLen[i + 1]) > maxTotalChars) return { ok: false, reason: 'too-large', blocks: [] };
    const joined = lines.slice(i + 1, endIdx).map((l) => stripMatchingBodyPrefix(l, c.quoteDepth, c.leadCols)).join('\n');
    totalChars += joined.length;
    if (totalChars > maxTotalChars) return { ok: false, reason: 'too-large', blocks: [] };
    blocks.push(joined);
  }
  return { ok: true, blocks };
}

function isIndentedCodeLine(line) { return leadingIndentInfo(line).col >= 4; }

function stripOneIndent(line) {
  const info = leadingIndentInfo(line);
  return info.cutIdx < 0 ? line : `${' '.repeat(info.extraSpaces)}${line.slice(info.cutIdx)}`;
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

/** Extract CommonMark 4-column indented code blocks (spaces, tab stops, multi-blank-line, post-heading, blockquote-nested). */
function indentedBlocks(text) {
  const lines = splitAllLines(String(text));
  const rawBlocks = extractIndentedFromLines(lines);
  const quoted = lines.map((l) => stripBlockquotes(l));
  return quoted.some((q) => q.quoteDepth > 0) ? [...rawBlocks, ...extractIndentedFromLines(quoted.map((q) => q.rest))] : rawBlocks;
}

/**
 * Strict O(N) single-pass indexed inline backtick span extractor.
 * Returns `{ ok: true, spans }` or `{ ok: false, reason: 'screen-timeout'|'too-large', spans: [] }`.
 */
function inlineBacktickSpans(text, opts = {}) {
  const s = String(text || '');
  const deadline = opts && Number.isFinite(opts.deadline) ? opts.deadline : null;
  const maxTotalChars = opts && Number.isFinite(opts.maxTotalChars) ? opts.maxTotalChars : Math.max(MIN_TOTAL_EXTRACT_CHARS, s.length * 4);
  const maxSpans = opts && Number.isFinite(opts.maxSpans) ? opts.maxSpans : MAX_INLINE_SPANS;
  if (deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', spans: [] };

  const runs = [];
  const byLen = new Map();
  let ticks = 0;
  for (let i = 0; i < s.length;) {
    if ((++ticks & 4095) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', spans: [] };
    if (s[i] !== '`') { i += 1; continue; }
    const start = i;
    while (i < s.length && s[i] === '`') i += 1;
    const len = i - start;
    const idx = runs.length;
    runs.push({ start, end: i, len });
    let list = byLen.get(len);
    if (!list) { list = []; byLen.set(len, list); }
    list.push(idx);
  }

  const cursor = new Map();
  const spans = [];
  let totalChars = 0;
  for (let r = 0; r < runs.length;) {
    if ((++ticks & 4095) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', spans: [] };
    const run = runs[r];
    const list = byLen.get(run.len);
    let pos = cursor.get(run.len) || 0;
    while (pos < list.length && list[pos] <= r) pos += 1;
    cursor.set(run.len, pos);
    if (pos < list.length) {
      const closeIdx = list[pos];
      cursor.set(run.len, pos + 1);
      const closeRun = runs[closeIdx];
      if (closeRun.start > run.end) {
        if (spans.length >= maxSpans) return { ok: false, reason: 'too-large', spans: [] };
        const spanLen = closeRun.start - run.end;
        if (totalChars + spanLen > maxTotalChars) return { ok: false, reason: 'too-large', spans: [] };
        spans.push(s.slice(run.end, closeRun.start));
        totalChars += spanLen;
      }
      r = closeIdx + 1;
    } else r += 1;
  }
  return { ok: true, spans };
}

module.exports = {
  MAX_FENCE_BLOCKS,
  MAX_INLINE_SPANS,
  splitAllLines,
  parseFenceOpen,
  fencedBlocks,
  independentFenceBlocks,
  indentedBlocks,
  inlineBacktickSpans,
};
