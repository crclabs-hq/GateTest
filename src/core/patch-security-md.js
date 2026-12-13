'use strict';

/**
 * Pure zero-regex CommonMark/GFM Markdown code extractors for
 * `src/core/patch-security-screen.js` (KI #238 item 4b).
 * Zero-copy scalar cursor (`{ line, pos, col, virt }`) guarantees O(N) time
 * across CommonMark §2.2 tab expansion, §4.5 fences, §5.1 blockquotes, §5.2 lists.
 */

const MAX_FENCE_BLOCKS = 256;
const MAX_INLINE_SPANS = 512;
const MAX_STEP_WORK = 250_000;
const MIN_TOTAL_EXTRACT_CHARS = 256_000;
const EMPTY_STRIPPED = Object.freeze({ steps: Object.freeze([]), fenceIndent: 0, open: null });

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

function makeCursor(line, withEnd = false) {
  let endNonWs = line.length;
  if (withEnd) while (endNonWs > 0 && (line[endNonWs - 1] === ' ' || line[endNonWs - 1] === '\t')) endNonWs -= 1;
  return { line, pos: 0, col: 0, virt: 0, endNonWs };
}
function isCursorBlank(cur) { return cur.pos >= cur.endNonWs; }
function materializeRest(cur) { return cur.virt > 0 ? `${' '.repeat(cur.virt)}${cur.line.slice(cur.pos)}` : (cur.pos === 0 ? cur.line : cur.line.slice(cur.pos)); }

/** Zero-allocation column consumer handling virtual tab spaces and CommonMark 4-col tab stops. */
function consumeCols(cur, maxCols) {
  let eaten = 0;
  while (eaten < maxCols) {
    if (cur.virt > 0) { const take = Math.min(cur.virt, maxCols - eaten); cur.virt -= take; cur.col += take; eaten += take; continue; }
    if (cur.pos >= cur.line.length) break;
    const ch = cur.line[cur.pos];
    if (ch === ' ') { cur.pos += 1; cur.col += 1; eaten += 1; }
    else if (ch === '\t') {
      const w = 4 - (cur.col % 4); const rem = maxCols - eaten; cur.pos += 1;
      if (w <= rem) { cur.col += w; eaten += w; } else { cur.col += rem; cur.virt = w - rem; eaten += rem; }
    } else break;
  }
  return eaten;
}

/** CommonMark §5.1 + §2.2 blockquote step (0–3 cols before `>`, optional 1-col space/tab after). */
function consumeOneBlockquote(cur) {
  const { pos, col, virt } = cur;
  consumeCols(cur, 3);
  if (cur.virt !== 0 || cur.line[cur.pos] !== '>') { cur.pos = pos; cur.col = col; cur.virt = virt; return false; }
  cur.pos += 1; cur.col += 1; consumeCols(cur, 1);
  return true;
}

/** CommonMark §5.2 list marker step (0–3 lead cols, bullet or 1–9 digits + `.`/`)`, 1–4 or 1 post-space cols). */
function consumeListMarker(cur) {
  const { pos, col, virt } = cur;
  const lead = consumeCols(cur, 3);
  if (cur.virt !== 0 || cur.pos >= cur.line.length) { cur.pos = pos; cur.col = col; cur.virt = virt; return null; }
  const s = cur.line;
  let mLen = 0;
  const ch = s[cur.pos];
  if (ch === '-' || ch === '*' || ch === '+') mLen = 1;
  else {
    let d = cur.pos;
    while (d < s.length && d - cur.pos < 9 && s.charCodeAt(d) >= 48 && s.charCodeAt(d) <= 57) d += 1;
    if (d > cur.pos && (s[d] === '.' || s[d] === ')')) mLen = d - cur.pos + 1;
  }
  if (mLen === 0) { cur.pos = pos; cur.col = col; cur.virt = virt; return null; }
  cur.pos += mLen; cur.col += mLen;
  const probe = { line: s, pos: cur.pos, col: cur.col, virt: cur.virt };
  const sp = consumeCols(probe, 5);
  if (sp === 0 && probe.pos < s.length) { cur.pos = pos; cur.col = col; cur.virt = virt; return null; }
  const afterCols = (sp >= 5 || (probe.virt === 0 && probe.pos >= s.length)) ? consumeCols(cur, 1) : consumeCols(cur, sp);
  return { kind: 'cols', n: lead + mLen + (afterCols || 1) };
}

function extractFenceTag(info) {
  const trimmed = info.trimStart();
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === ' ' || trimmed[i] === '\t' || trimmed[i] === '{') { end = i; break; }
  }
  return trimmed.slice(0, end).toLowerCase();
}

function parseFenceOpenAt(str, start) {
  const marker = str[start];
  if (marker !== '`' && marker !== '~') return null;
  let count = 0;
  while (str[start + count] === marker) count += 1;
  if (count < 3) return null;
  const info = str.slice(start + count);
  if (marker === '`' && info.includes('`')) return null;
  return { marker, count, tag: extractFenceTag(info) };
}

function isFenceCloseCur(cur, marker, minCount) {
  consumeCols(cur, 3);
  if (cur.virt !== 0) return false;
  const s = cur.line;
  let count = 0;
  while (s[cur.pos + count] === marker) count += 1;
  if (count < minCount) return false;
  for (let i = cur.pos + count; i < s.length; i += 1) if (s[i] !== ' ' && s[i] !== '\t') return false;
  return true;
}

function parseFenceOpen(line) {
  const cur = makeCursor(line);
  consumeCols(cur, 3);
  return cur.virt === 0 ? parseFenceOpenAt(line, cur.pos) : null;
}

function isFenceClose(line, marker, minCount) { return isFenceCloseCur(makeCursor(line), marker, minCount); }

/** Parse ordered CommonMark container steps (`bq` / `cols`, incl. list-continuation containers) + fence indent. */
function stripContainerPrefix(line) {
  const cur = makeCursor(line);
  const steps = [];
  while (cur.pos < line.length || cur.virt > 0) {
    if (consumeOneBlockquote(cur)) { steps.push({ kind: 'bq' }); continue; }
    const lm = consumeListMarker(cur);
    if (lm) { steps.push(lm); continue; }
    const { pos, col, virt } = cur;
    const lead = consumeCols(cur, (line.length - cur.pos) * 4 + cur.virt);
    if (lead >= 4 && (cur.pos < line.length || cur.virt > 0)) {
      const probe = { line, pos: cur.pos, col: cur.col, virt: cur.virt };
      const isBq = consumeOneBlockquote(probe);
      if (isBq || consumeListMarker(probe)) {
        steps.push(isBq ? { kind: 'cols', n: lead, min: Math.max(1, lead - 3) } : { kind: 'cols', n: lead });
        continue;
      }
    }
    cur.pos = pos; cur.col = col; cur.virt = virt;
    break;
  }
  const fenceIndent = consumeCols(cur, (line.length - cur.pos) * 4 + cur.virt);
  return { steps, fenceIndent, open: cur.virt === 0 ? parseFenceOpenAt(line, cur.pos) : null };
}

function closerCandidateInfo(line) {
  let end = line.length - 1;
  while (end >= 0 && (line[end] === ' ' || line[end] === '\t')) end -= 1;
  if (end < 2) return null;
  const ch = line[end];
  if (ch !== '`' && ch !== '~') return null;
  let count = 0;
  while (end - count >= 0 && line[end - count] === ch) count += 1;
  return count >= 3 ? { marker: ch, count, markerStart: end - count + 1 } : null;
}

function closerIndentIfMatch(line, steps, cand, minCount) {
  if (cand.count < minCount) return -1;
  const cur = makeCursor(line);
  for (const step of steps) {
    if (step.kind === 'bq') { if (!consumeOneBlockquote(cur)) return -1; }
    else consumeCols(cur, step.n);
    if (cur.pos > cand.markerStart) return -1;
  }
  const extra = consumeCols(cur, (cand.markerStart - cur.pos) * 4 + cur.virt);
  return cur.virt === 0 && cur.pos === cand.markerStart ? extra : -1;
}

function stripMatchingBodyPrefix(line, steps, fenceIndent) {
  const cur = makeCursor(line, true);
  for (const step of steps) {
    if (step.kind === 'bq') {
      if (!consumeOneBlockquote(cur)) return { ok: false, text: '', blank: false, indentCols: 0 };
    } else {
      if (isCursorBlank(cur)) return { ok: true, text: '', blank: true, indentCols: fenceIndent };
      if (consumeCols(cur, step.n) < (step.min ?? step.n)) return { ok: false, text: '', blank: false, indentCols: 0 };
    }
  }
  const blank = isCursorBlank(cur);
  const eaten = fenceIndent > 0 ? consumeCols(cur, fenceIndent) : 0;
  return { ok: true, text: blank ? '' : materializeRest(cur), blank, indentCols: eaten };
}

function chargeWork(state, n, deadline) {
  state.stepWork += n;
  if (state.stepWork > MAX_STEP_WORK) return 'too-large';
  if (state.stepWork >= state.nextCheck) {
    state.nextCheck = state.stepWork + 4096;
    if (deadline !== null && Date.now() > deadline) return 'screen-timeout';
  }
  return null;
}

/** Extract all top-level fenced blocks (linear O(L)). */
function fencedBlocks(text, opts = {}) {
  const s = String(text || '');
  if (!s.includes('```') && !s.includes('~~~')) return [];
  const lines = opts && Array.isArray(opts.lines) ? opts.lines : splitAllLines(s);
  const blocks = [];
  for (let i = 0; i < lines.length;) {
    const open = lines[i].length >= 3 ? parseFenceOpen(lines[i]) : null;
    if (open) {
      let j = i + 1;
      while (j < lines.length && !isFenceClose(lines[j], open.marker, open.count)) j += 1;
      blocks.push(lines.slice(i + 1, j).join('\n'));
      i = j + 1;
    } else i += 1;
  }
  return blocks;
}

function findCloserEnds(closerList, startIdx, minCount, lines, c, deadline, state) {
  let lo = 0; let hi = closerList.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (closerList[mid].idx <= startIdx) lo = mid + 1; else hi = mid; }
  const wantCont = c.fenceIndent >= 2;
  let exactContIdx = -1; let minLooseExtra = c.fenceIndent + 3; let strictIdx = -1;
  const looseEnds = [];
  for (let k = lo; k < closerList.length; k += 1) {
    const cand = closerList[k];
    const err = chargeWork(state, c.steps.length + cand.markerStart + 1, deadline);
    if (err) return { err, ends: [] };
    if (cand.count < minCount) continue;
    const extra = closerIndentIfMatch(lines[cand.idx], c.steps, cand, minCount);
    if (extra < 0) continue;
    if (extra <= 3) { strictIdx = cand.idx; break; }
    if (wantCont) {
      if (exactContIdx < 0 && extra <= c.fenceIndent) exactContIdx = cand.idx;
      else if (extra > c.fenceIndent && extra <= minLooseExtra) { looseEnds.push(cand.idx); minLooseExtra = extra - 1; }
    }
  }
  const strictEnd = strictIdx >= 0 ? strictIdx : lines.length;
  const ends = [];
  for (const idx of [exactContIdx, ...looseEnds]) {
    if (idx >= 0 && idx < strictEnd && !ends.includes(idx)) ends.push(idx);
  }
  ends.push(strictEnd);
  return { err: null, ends };
}

/** Bounded, budget-aware independent fence extractor (O(N) work + raw-char + deadline caps). */
function independentFenceBlocks(text, opts = {}) {
  const s = String(text || '');
  const deadline = opts && Number.isFinite(opts.deadline) ? opts.deadline : null;
  const maxTotalChars = opts && Number.isFinite(opts.maxTotalChars) ? opts.maxTotalChars : Math.max(MIN_TOTAL_EXTRACT_CHARS, s.length * 4);
  const maxBlocks = opts && Number.isFinite(opts.maxBlocks) ? opts.maxBlocks : MAX_FENCE_BLOCKS;
  if (deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
  if (!s.includes('```') && !s.includes('~~~')) return { ok: true, blocks: [] };

  const lines = opts && Array.isArray(opts.lines) ? opts.lines : splitAllLines(s);
  const stripped = new Array(lines.length);
  const closers = { '`': [], '~': [] };
  const prefixLen = new Array(lines.length + 1);
  prefixLen[0] = 0;
  let ticks = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if ((++ticks & 1023) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
    const line = lines[i];
    if (line.length === 0) {
      stripped[i] = EMPTY_STRIPPED;
      prefixLen[i + 1] = prefixLen[i] + 1;
      continue;
    }
    stripped[i] = stripContainerPrefix(line);
    prefixLen[i + 1] = prefixLen[i] + line.length + 1;
    const cand = closerCandidateInfo(line);
    if (cand) closers[cand.marker].push({ idx: i, count: cand.count, markerStart: cand.markerStart });
  }

  const blocks = [];
  const state = { stepWork: 0, nextCheck: 4096 };
  let rawScanned = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if ((++ticks & 255) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
    const c = stripped[i];
    if (!c.open) continue;
    const found = findCloserEnds(closers[c.open.marker], i, c.open.count, lines, c, deadline, state);
    if (found.err) return { ok: false, reason: found.err, blocks: [] };
    for (const endIdx of found.ends) {
      if (blocks.length >= maxBlocks) return { ok: false, reason: 'too-large', blocks: [] };
      rawScanned += prefixLen[endIdx] - prefixLen[i + 1];
      if (rawScanned > maxTotalChars) return { ok: false, reason: 'too-large', blocks: [] };
      const body = [];
      let dedentCut = -1;
      for (let m = i + 1; m < endIdx; m += 1) {
        const err = chargeWork(state, c.steps.length + 1, deadline);
        if (err) return { ok: false, reason: err, blocks: [] };
        const sLine = stripMatchingBodyPrefix(lines[m], c.steps, c.fenceIndent);
        if (!sLine.ok) break;
        if (dedentCut < 0 && c.fenceIndent >= 2 && !sLine.blank && sLine.indentCols < c.fenceIndent) dedentCut = body.length;
        body.push(sLine.text);
      }
      if (dedentCut > 0) {
        if (blocks.length >= maxBlocks) return { ok: false, reason: 'too-large', blocks: [] };
        blocks.push(body.slice(0, dedentCut).join('\n'));
      }
      if (blocks.length >= maxBlocks) return { ok: false, reason: 'too-large', blocks: [] };
      blocks.push(body.join('\n'));
    }
  }
  return { ok: true, blocks };
}

function isIndentedCodeLine(line) { return line.length > 0 && (line[0] === ' ' || line[0] === '\t') && consumeCols(makeCursor(line), 4) >= 4; }

function stripOneIndent(line) {
  const cur = makeCursor(line);
  return consumeCols(cur, 4) >= 4 ? materializeRest(cur) : line;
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

/** Extract CommonMark 4-column indented code blocks (O(1) blank-line stack jump + deadline). */
function indentedBlocks(text, opts = {}) {
  const deadline = opts && Number.isFinite(opts.deadline) ? opts.deadline : null;
  if (deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
  const lines = opts && Array.isArray(opts.lines) ? opts.lines : splitAllLines(String(text));
  const out = extractIndentedFromLines(lines);
  let hasContainer = false; let ticks = 0;
  const stack = []; const bqIdx = []; const unboxed = [];
  for (const line of lines) {
    if ((++ticks & 4095) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
    if (line.length === 0) {
      if (stack.length > 0) {
        const matched = bqIdx.length > 0 ? bqIdx[0] : stack.length;
        if (matched < stack.length) {
          stack.length = matched;
          while (bqIdx.length > 0 && bqIdx[bqIdx.length - 1] >= matched) bqIdx.pop();
          unboxed.push('x');
        }
      }
      if (unboxed.length > 0 && unboxed[unboxed.length - 1] !== '') unboxed.push('');
      continue;
    }
    const cur = makeCursor(line, true);
    let matched = 0; let bqPos = 0;
    while (matched < stack.length) {
      if ((++ticks & 4095) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
      const step = stack[matched];
      if (step.kind === 'bq') { if (!consumeOneBlockquote(cur)) break; matched += 1; bqPos += 1; }
      else if (isCursorBlank(cur)) { matched = bqPos < bqIdx.length ? bqIdx[bqPos] : stack.length; break; }
      else {
        const { pos, col, virt } = cur;
        if (consumeCols(cur, step.n) === step.n) { matched += 1; continue; }
        cur.pos = pos; cur.col = col; cur.virt = virt;
        break;
      }
    }
    const shrank = matched < stack.length;
    stack.length = matched;
    while (bqIdx.length > 0 && bqIdx[bqIdx.length - 1] >= matched) bqIdx.pop();
    let pushed = 0;
    if (!isCursorBlank(cur)) {
      while (cur.pos < line.length || cur.virt > 0) {
        if ((++ticks & 4095) === 0 && deadline !== null && Date.now() > deadline) return { ok: false, reason: 'screen-timeout', blocks: [] };
        if (consumeOneBlockquote(cur)) { bqIdx.push(stack.length); stack.push({ kind: 'bq' }); pushed += 1; continue; }
        const lm = consumeListMarker(cur);
        if (lm) { stack.push(lm); pushed += 1; continue; }
        break;
      }
    }
    if (stack.length > 0) hasContainer = true;
    if (shrank || pushed > 0) unboxed.push('x');
    unboxed.push(isCursorBlank(cur) ? '' : materializeRest(cur));
  }
  return { ok: true, blocks: hasContainer ? [...out, ...extractIndentedFromLines(unboxed)] : out };
}

/** Strict O(N) single-pass indexed inline backtick span extractor. */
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

module.exports = { MAX_FENCE_BLOCKS, MAX_INLINE_SPANS, splitAllLines, parseFenceOpen, fencedBlocks, independentFenceBlocks, indentedBlocks, inlineBacktickSpans };
