'use strict';

// Single-pass O(n) HTML tokenizer and comment blanker (GT-F.276 / KI 214).
// Zero backtracking regexes: every step strictly advances `state.i`, so
// unterminated comments, repeated `<`, and unmatched closes run in linear time.

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style']);

const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isTagChar = (c) => isAlpha(c) || (c >= 48 && c <= 57) || c === 45 || c === 95 || c === 58 || c === 46;
const isAttrChar = (c) => c > 32 && c !== 61 && c !== 62 && c !== 60 && c !== 47 && c !== 34 && c !== 39;
const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

function advanceTo(state, target) {
  let pos = state.i;
  if (target <= pos) return;
  let nl = state.nextNl;
  if (nl === -1 || nl >= target) { state.col += target - pos; state.i = target; return; }
  while (nl !== -1 && nl < target) {
    state.line += 1;
    pos = nl + 1;
    nl = state.src.indexOf('\n', pos);
  }
  state.nextNl = nl;
  state.col = target - pos + 1;
  state.i = target;
}

function skipSpaces(state) {
  let pos = state.i;
  while (pos < state.len && isWs(state.src.charCodeAt(pos))) pos += 1;
  advanceTo(state, pos);
}

function readComment(state, comments, unterminatedComments) {
  const { i: start, line, src, len } = state;
  const closeIdx = src.indexOf('-->', start + 4);
  const unterminated = closeIdx === -1;
  const end = unterminated ? len : closeIdx + 3;
  advanceTo(state, end);
  const entry = { start, end, line, unterminated };
  comments.push(entry);
  if (unterminated) unterminatedComments.push(entry);
}

function skipBangOrPi(state) {
  const { src, len } = state;
  if (src.startsWith('<![CDATA[', state.i)) {
    const closeIdx = src.indexOf(']]>', state.i + 9);
    advanceTo(state, closeIdx === -1 ? len : closeIdx + 3);
    return;
  }
  let quote = 0;
  for (let pos = state.i + 2; pos < len; pos += 1) {
    const c = src.charCodeAt(pos);
    if (quote) { if (c === quote) quote = 0; }
    else if (c === 34 || c === 39) quote = c;
    else if (c === 62) { advanceTo(state, pos + 1); return; }
  }
  advanceTo(state, len);
}

function readAttrValue(state) {
  skipSpaces(state);
  if (state.i >= state.len) return { value: '', quoted: false, unterminated: true };
  const c = state.src.charCodeAt(state.i);
  if (c === 62 || c === 60) return { value: '', quoted: false, unterminated: false };
  if (c === 34 || c === 39) {
    const valStart = state.i + 1;
    const closeIdx = state.src.indexOf(c === 34 ? '"' : "'", valStart);
    advanceTo(state, closeIdx === -1 ? state.len : closeIdx + 1);
    return { value: state.src.slice(valStart, closeIdx === -1 ? state.len : closeIdx), quoted: true, unterminated: closeIdx === -1 };
  }
  let pos = state.i;
  while (pos < state.len) {
    const ch = state.src.charCodeAt(pos);
    if (isWs(ch) || ch === 62 || ch === 60 || (ch === 47 && state.src.charCodeAt(pos + 1) === 62)) break;
    pos += 1;
  }
  const value = state.src.slice(state.i, pos);
  advanceTo(state, pos);
  return { value, quoted: false, unterminated: false };
}

function readAttributes(state) {
  const attributes = [];
  while (state.i < state.len) {
    skipSpaces(state);
    if (state.i >= state.len) return { attributes, selfClosing: false, valid: false };
    const c = state.src.charCodeAt(state.i);
    if (c === 62) { advanceTo(state, state.i + 1); return { attributes, selfClosing: false, valid: true }; }
    if (c === 60) return { attributes, selfClosing: false, valid: false };
    if (c === 47) {
      advanceTo(state, state.i + 1);
      if (state.i < state.len && state.src.charCodeAt(state.i) === 62) {
        advanceTo(state, state.i + 1);
        return { attributes, selfClosing: true, valid: true };
      }
      continue;
    }
    let end = state.i;
    while (end < state.len && isAttrChar(state.src.charCodeAt(end))) end += 1;
    if (end === state.i) { advanceTo(state, state.i + 1); continue; }
    const name = state.src.slice(state.i, end);
    advanceTo(state, end);
    skipSpaces(state);
    if (state.i < state.len && state.src.charCodeAt(state.i) === 61) {
      advanceTo(state, state.i + 1);
      const v = readAttrValue(state);
      attributes.push({ name, value: v.value, quoted: v.quoted });
      if (v.unterminated) return { attributes, selfClosing: false, valid: false };
    } else attributes.push({ name, value: '', quoted: false });
  }
  return { attributes, selfClosing: false, valid: false };
}

function readTag(state) {
  const { line, col, src, len } = state;
  const closing = src.charCodeAt(state.i + 1) === 47;
  const nameStart = closing ? state.i + 2 : state.i + 1;
  if (nameStart >= len || !isAlpha(src.charCodeAt(nameStart))) {
    state.i += 1; state.col += 1; return null;
  }
  let nameEnd = nameStart + 1;
  while (nameEnd < len && isTagChar(src.charCodeAt(nameEnd))) nameEnd += 1;
  const name = src.slice(nameStart, nameEnd);
  advanceTo(state, nameEnd);
  if (closing) {
    skipSpaces(state);
    while (state.i < len) {
      const c = src.charCodeAt(state.i);
      if (c === 62) { advanceTo(state, state.i + 1); return { name, line, col, selfClosing: false, closing: true, attributes: [] }; }
      if (c === 60) return null;
      advanceTo(state, state.i + 1);
    }
    return null;
  }
  const res = readAttributes(state);
  return res.valid ? { name, line, col, selfClosing: res.selfClosing, closing: false, attributes: res.attributes } : null;
}

function matchCloseRawTag(src, lt, lowerTag) {
  const end = lt + 2 + lowerTag.length;
  if (src.charCodeAt(lt + 1) !== 47 || end >= src.length) return false;
  if (src.slice(lt + 2, end).toLowerCase() !== lowerTag) return false;
  const after = src.charCodeAt(end);
  return after === 62 || isWs(after);
}

function consumeRawText(state, lowerTag, tags, stack, openCounts, unclosedTags) {
  let pos = state.i;
  while (pos < state.len) {
    const lt = state.src.indexOf('<', pos);
    if (lt === -1) { advanceTo(state, state.len); return; }
    if (matchCloseRawTag(state.src, lt, lowerTag)) {
      advanceTo(state, lt);
      const closeTag = readTag(state);
      if (closeTag) { tags.push(closeTag); trackTagStack(closeTag, stack, openCounts, unclosedTags); return; }
      pos = state.i > lt ? state.i : lt + 1;
    } else pos = lt + 1;
  }
}

function trackTagStack(tag, stack, openCounts, unclosedTags) {
  const lower = tag.name.toLowerCase();
  if (!tag.closing) {
    if (tag.selfClosing || VOID_ELEMENTS.has(lower)) return;
    stack.push({ name: tag.name, lower, line: tag.line, col: tag.col });
    openCounts.set(lower, (openCounts.get(lower) || 0) + 1);
    return;
  }
  if (!openCounts.get(lower)) return;
  while (stack.length > 0) {
    const top = stack.pop();
    const count = openCounts.get(top.lower) - 1;
    if (count <= 0) openCounts.delete(top.lower); else openCounts.set(top.lower, count);
    if (top.lower === lower) break;
    unclosedTags.push({ name: top.name, line: top.line, col: top.col });
  }
}

function notChecked(reason) {
  return { status: 'NOT CHECKED', reason, tags: [], comments: [], unclosedTags: [], unterminatedComments: [] };
}

function scanHtmlLinear(input, options) {
  const maxBytes = options && typeof options.maxBytes === 'number' && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  if (typeof input !== 'string') return notChecked('Input must be a string');
  if (Buffer.byteLength(input, 'utf8') > maxBytes) return notChecked(`Input exceeds maxBytes (${maxBytes})`);
  const state = { src: input, len: input.length, i: 0, line: 1, col: 1, nextNl: input.indexOf('\n', 0) };
  const tags = [], comments = [], unclosedTags = [], unterminatedComments = [], stack = [];
  const openCounts = new Map();
  while (state.i < state.len) {
    const lt = input.indexOf('<', state.i);
    if (lt === -1) { advanceTo(state, state.len); break; }
    if (lt > state.i) advanceTo(state, lt);
    const next = input.charCodeAt(state.i + 1);
    if (next === 33 && input.startsWith('<!--', state.i)) readComment(state, comments, unterminatedComments);
    else if (next === 33 || next === 63) skipBangOrPi(state);
    else {
      const tag = readTag(state);
      if (tag) {
        tags.push(tag);
        trackTagStack(tag, stack, openCounts, unclosedTags);
        const lower = tag.name.toLowerCase();
        if (!tag.closing && !tag.selfClosing && RAW_TEXT_ELEMENTS.has(lower)) {
          consumeRawText(state, lower, tags, stack, openCounts, unclosedTags);
        }
      }
    }
  }
  for (const open of stack) unclosedTags.push({ name: open.name, line: open.line, col: open.col });
  return { status: 'PASSED', tags, comments, unclosedTags, unterminatedComments };
}

function blankSpanPreserveNewlines(input, start, end, chunks, nlState) {
  let cursor = start;
  if (nlState.nextNl !== -1 && nlState.nextNl < cursor) nlState.nextNl = input.indexOf('\n', cursor);
  while (cursor < end) {
    const nl = nlState.nextNl;
    if (nl === -1 || nl >= end) { chunks.push(' '.repeat(end - cursor)); return; }
    if (nl > cursor) chunks.push(' '.repeat(nl - cursor));
    chunks.push('\n');
    cursor = nl + 1;
    nlState.nextNl = input.indexOf('\n', cursor);
  }
}

function stripHtmlCommentsLinear(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  let pos = 0;
  let openIdx = input.indexOf('<!--', 0);
  if (openIdx === -1) return input;
  const chunks = [];
  const nlState = { nextNl: input.indexOf('\n', openIdx) };
  while (openIdx !== -1) {
    if (openIdx > pos) chunks.push(input.slice(pos, openIdx));
    const closeIdx = input.indexOf('-->', openIdx + 4);
    const end = closeIdx === -1 ? input.length : closeIdx + 3;
    blankSpanPreserveNewlines(input, openIdx, end, chunks, nlState);
    if (closeIdx === -1) return chunks.join('');
    pos = end;
    openIdx = input.indexOf('<!--', pos);
  }
  if (pos < input.length) chunks.push(input.slice(pos));
  return chunks.join('');
}

const SPA_MOUNT_IDS = new Set(['root', 'app', '__next', '__nuxt', 'svelte', 'q-app']);
const SPA_MOUNT_TAGS = new Set(['app-root', 'router-view']);
const SPA_MOUNT_TAG_RE = /<app-root\b|<router-view\b|%sveltekit\.body%/i;
const SPA_ID_ATTR_RE = /\bid=["'](?:root|app|__next|__nuxt|svelte|q-app)["']/i;

function hasSpaMount(body) {
  if (typeof body !== 'string' || body.length === 0) return false;
  if (SPA_MOUNT_TAG_RE.test(body)) return true;
  const scan = scanHtmlLinear(body);
  if (scan.status === 'PASSED') {
    for (const tag of scan.tags) {
      if (tag.closing) continue;
      const lower = tag.name.toLowerCase();
      if (SPA_MOUNT_TAGS.has(lower)) return true;
      if ((lower === 'div' || lower === 'main') && tag.attributes.some((a) => a.quoted && a.name.toLowerCase() === 'id' && SPA_MOUNT_IDS.has(a.value.toLowerCase()))) return true;
    }
  }
  const openRe = /<(?:div|main)/gi;
  let pos = 0;
  while (pos < body.length) {
    openRe.lastIndex = pos;
    const m = openRe.exec(body);
    if (!m) break;
    const gt = body.indexOf('>', m.index + m[0].length);
    const end = gt === -1 ? body.length : gt;
    if (SPA_ID_ATTR_RE.test(body.slice(m.index, end))) return true;
    if (gt === -1) break;
    pos = gt + 1;
  }
  return false;
}

function isEmptyHtmlFragment(input) {
  if (typeof input !== 'string' || input.trim() !== '') return false;
  const scan = scanHtmlLinear(input);
  return scan.status === 'PASSED' && scan.tags.length === 0;
}

module.exports = { DEFAULT_MAX_BYTES, scanHtmlLinear, stripHtmlCommentsLinear, hasSpaMount, isEmptyHtmlFragment };
