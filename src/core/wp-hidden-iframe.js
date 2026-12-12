'use strict';

/**
 * HTML/CSS hidden-iframe detector extracted from `src/modules/wp-malware-patterns.js`
 * (KI #260 / GT-F.263).
 *
 * Quote-aware HTML attribute tokenizer + linear-time CSS declaration, comment,
 * escape, numeric dimension, calc(), transform, clip/clip-path, and off-screen
 * position evaluator, paired with benign-frame evidence checks (same-origin /
 * closed-noscript Tag Manager beacon).
 */

const NAMED_ENTITIES = { amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", colon: ':', sol: '/', bsol: '\\', Tab: '\t', NewLine: '\n', nbsp: '\u00a0' };
const UNKNOWN_ENTITY = '\u0001';

function decodeEntities(v) {
  return v.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z][A-Za-z0-9]*));?/g, (all, dec, hex, name) => {
    if (dec || hex) {
      const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name)) return NAMED_ENTITIES[name];
    return all.endsWith(';') ? UNKNOWN_ENTITY : all;
  });
}

// Tokenise `<iframe ...>` starting at `index`: quoted, single-quoted and
// unquoted values; first occurrence of a name wins. null = unterminated/over cap.
const MAX_TAG_SCAN = 32768;
let parseBudget = { html: null, left: 0 };

function parseIframeAttrs(html, index) {
  if (parseBudget.html !== html) parseBudget = { html, left: html.length * 4 + 1048576 };
  if (parseBudget.left <= 0) return null;
  const spent = { i: index };
  const parsed = scanIframeTag(html, index, spent);
  parseBudget.left -= Math.max(spent.i - index, 1);
  return parsed;
}

function scanIframeTag(html, index, spent) {
  let i = index + '<iframe'.length;
  const limit = Math.min(html.length, i + MAX_TAG_SCAN);
  const attrs = {};
  while (i < limit) {
    spent.i = i;
    while (i < limit && /[\s/]/.test(html[i])) i += 1;
    spent.i = i;
    if (html[i] === '>') return { attrs, end: i };
    let name = '';
    while (i < limit && !/[\s=>/]/.test(html[i])) name += html[i++];
    while (i < limit && /\s/.test(html[i])) i += 1;
    let value = '';
    if (html[i] === '=') {
      i += 1;
      while (i < limit && /\s/.test(html[i])) i += 1;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close < 0 || close >= limit) { spent.i = close < 0 ? html.length : close; return null; }
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        while (i < limit && !/[\s>]/.test(html[i])) value += html[i++];
      }
    }
    if (name) {
      const key = name.toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(attrs, key)) attrs[key] = value;
    }
  }
  spent.i = i;
  return null;
}

// One linear pass per page: comment / script spans and <noscript> / </noscript> tags.
const INERT_OR_NOSCRIPT = /<!--[\s\S]*?(?:-->|$)|<script\b[\s\S]*?(?:<\/script\s*>|$)|<(\/?)noscript\b/gi;
let pageCache = { html: null, inert: [], tags: [] };

function indexPage(html) {
  if (pageCache.html === html) return pageCache;
  const inert = [];
  const tags = [];
  INERT_OR_NOSCRIPT.lastIndex = 0;
  let m;
  while ((m = INERT_OR_NOSCRIPT.exec(html))) {
    if (m[0].length === 0) { INERT_OR_NOSCRIPT.lastIndex += 1; continue; }
    if (m[0][1] === '!' || /^<script/i.test(m[0])) inert.push([m.index, m.index + m[0].length]);
    else tags.push({ pos: m.index, close: m[1] === '/' });
  }
  pageCache = { html, inert, tags };
  return pageCache;
}

function lastAtOrBefore(arr, x, key) {
  let lo = 0; let hi = arr.length - 1; let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]) <= x) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

function insideClosedNoscript(html, index) {
  const { inert, tags } = indexPage(html);
  const k = lastAtOrBefore(inert, index, (e) => e[0]);
  if (k >= 0 && index < inert[k][1]) return false;
  const t = lastAtOrBefore(tags, index, (e) => e.pos);
  return t >= 0 && !tags[t].close && t + 1 < tags.length && tags[t + 1].close;
}

function isBenignHiddenIframe(html, index, baseHost) {
  const parsed = parseIframeAttrs(html, index);
  if (!parsed) return false;
  const { attrs } = parsed;
  if (Object.prototype.hasOwnProperty.call(attrs, 'srcdoc')) return false;
  const src = decodeEntities(attrs.src === undefined ? '' : attrs.src).trim();
  if (!src || /[\\\t\n\r\u0001]/.test(src)) return false;
  let url;
  try { url = new URL(src, `https://${baseHost || 'invalid.invalid'}/`); } catch { return false; }
  if (!/^https?:$/.test(url.protocol)) return false;
  const host = url.hostname.toLowerCase();
  if (baseHost && host === baseHost.toLowerCase()) return true;
  if (host === 'www.googletagmanager.com' && url.pathname === '/ns.html') {
    return insideClosedNoscript(html, index);
  }
  return false;
}

const HIDDEN_KEYWORD = /(?:^|[;\s])(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;
const STYLE_DIM = /(?:^|[;\s])(?:width|height)\s*:\s*([^;]*)/gi;
const DIM_VALUE = /^\s*([+-]?)(\d+\.?\d*|\.\d+)(?:e([+-]?\d+))?\s*([a-z%]*)/i;
const OFFSCREEN_PX = -1000;

function stripCssComments(style) {
  if (!style.includes('/*')) return style;
  let out = '';
  let last = 0;
  let i = 0;
  while (i < style.length) {
    const c = style[i];
    if (c === '\'' || c === '"') {
      i += 1;
      while (i < style.length && style[i] !== c) i += style[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (c === '/' && style[i + 1] === '*') {
      out += style.slice(last, i) + ' ';
      const close = style.indexOf('*/', i + 2);
      if (close < 0) return out;
      i = close + 2;
      last = i;
    } else {
      i += 1;
    }
  }
  return out + style.slice(last);
}

function parseNum(raw) {
  const m = DIM_VALUE.exec(raw);
  if (!m) return null;
  const n = Number(m[2]) * 10 ** Number(m[3] || 0) * (m[1] === '-' ? -1 : 1);
  return { n, unit: m[4].toLowerCase() };
}

function evalCalc(raw) {
  const m = /^\s*calc\(([^()]*)\)\s*$/i.exec(raw);
  if (!m || /[*/]/.test(m[1])) return null;
  const tokens = m[1].trim().split(/\s+/);
  if (tokens.length === 0 || tokens.length % 2 === 0) return null;
  let sum = 0;
  let unit = null;
  let sign = 1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (i % 2 === 1) {
      if (tokens[i] !== '+' && tokens[i] !== '-') return null;
      sign = tokens[i] === '-' ? -1 : 1;
      continue;
    }
    const num = tokens[i].length <= 24 ? parseNum(tokens[i]) : null;
    if (!num) return null;
    if (num.n !== 0) {
      if (unit !== null && unit !== num.unit) return null;
      unit = num.unit;
    }
    sum += sign * num.n;
  }
  return { n: sum, unit: unit === null ? '' : unit };
}

function calcResolvesToZero(raw) {
  const v = evalCalc(raw);
  return v !== null && v.n <= 0;
}

function parseNumOrCalc(raw) {
  const s = String(raw || '');
  if (/^\s*calc\(/i.test(s)) return evalCalc(s);
  return parseNum(s);
}

function isTinyDimension(raw) {
  if (/^\s*calc\(/i.test(raw)) return calcResolvesToZero(raw);
  const num = parseNum(raw);
  if (!num) return false;
  if (num.n === 0) return true;
  return num.n > 0 && num.n < 1 && (num.unit === '' || num.unit === 'px' || num.unit === 'pt');
}

function splitCssDeclarations(style) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < style.length; i += 1) {
    const c = style[i];
    if (c === '\'' || c === '"') {
      i += 1;
      while (i < style.length && style[i] !== c) i += style[i] === '\\' ? 2 : 1;
    } else if (c === ';') {
      parts.push(style.slice(start, i));
      start = i + 1;
    }
  }
  if (start < style.length) parts.push(style.slice(start));
  return parts;
}

function splitValues(raw) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const c of raw.trim()) {
    if (c === '(') depth += 1;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(c) && depth === 0) { if (cur) out.push(cur); cur = ''; } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

const LENGTH_UNIT = /^(?:%|px|em|rem|ex|ch|vw|vh|vmin|vmax|svw|svh|lvw|lvh|dvw|dvh|cap|lh|rlh)$/;
function validInsetToken(tok) {
  const t = tok.trim().toLowerCase();
  if (t.includes('\\')) return false;
  if (t === 'auto') return true;
  const calc = /^calc\(\s*([^()\s]+)\s*\)$/.exec(t);
  const term = calc ? calc[1] : t;
  if (!calc && /^calc\(/.test(t)) return false;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[a-z%]*$/.test(term)) return false;
  const v = parseNum(term);
  return !!v && (v.unit === '' ? v.n === 0 : LENGTH_UNIT.test(v.unit));
}

const INSET_SIDES = {
  inset: ['top', 'right', 'bottom', 'left'],
  'inset-inline': ['left', 'right'],
  'inset-block': ['top', 'bottom'],
};
function expandInset(name, value) {
  if (name === 'inset-inline-start' || name === 'inset-block-start') {
    return validInsetToken(value) ? [[name === 'inset-inline-start' ? 'left' : 'top', value]] : [];
  }
  const sides = INSET_SIDES[name];
  if (!sides) return [[name, value]];
  const v = splitValues(value);
  if (v.length < 1 || v.length > sides.length || !v.every(validInsetToken)) return [];
  if (sides.length === 2) return [[sides[0], v[0]], [sides[1], v[1] === undefined ? v[0] : v[1]]];
  const [t, r = t, b = t, l = r] = v;
  return [['top', t], ['right', r], ['bottom', b], ['left', l]];
}

const RELATIVE_UNITS = /^(?:em|rem|ex|ch|vw|vh|vmin|vmax)$/;
function farNegative(raw, percent = false) {
  const v = parseNumOrCalc(raw || '');
  if (!v) return false;
  if (v.unit === 'px') return v.n <= OFFSCREEN_PX;
  if (v.unit === '%') return percent && v.n <= -1000;
  return RELATIVE_UNITS.test(v.unit) && v.n <= -100;
}

const OFFSET_PROPS = new Set(['left', 'top', 'right', 'bottom', 'margin-left', 'margin-top']);
const FULL_NUM_PCT_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?$/i;
function validDeclarationValue(k, value) {
  if (!value) return false;
  if (k === 'opacity') return FULL_NUM_PCT_RE.test(value) || evalCalc(value) !== null;
  if (k === 'visibility') return /^(?:visible|hidden|collapse)$/i.test(value);
  if (k === 'transform') return /^none$/i.test(value) || /[a-z][a-z0-9-]*\([^()]*\)/i.test(value);
  if (k === 'scale') {
    if (/^none$/i.test(value)) return true;
    const vals = splitValues(value);
    return vals.length > 0 && vals.every((a) => FULL_NUM_PCT_RE.test(a) || evalCalc(a) !== null);
  }
  if (k === 'translate') {
    if (/^none$/i.test(value)) return true;
    const vals = splitValues(value);
    return vals.length > 0 && vals.every((a) => validInsetToken(a) || farNegative(a));
  }
  if (k === 'clip-path') return /^none$/i.test(value) || /[a-z][a-z0-9-]*\([^()]*\)/i.test(value);
  if (k === 'clip') return /^auto$/i.test(value) || /^rect\([^()]*\)$/i.test(value);
  if (OFFSET_PROPS.has(k)) return validInsetToken(value) || farNegative(value, true);
  return true;
}

function lastDeclarations(style) {
  const decls = new Map();
  const important = new Set();
  for (const part of splitCssDeclarations(style)) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim().split(/\s+/).pop().toLowerCase();
    const bang = /!\s*important\s*$/i.test(part);
    const value = part.slice(colon + 1).replace(/!\s*important\s*$/i, '').trim();
    for (const [k, v] of expandInset(name, value)) {
      if (!validDeclarationValue(k, v)) continue;
      if (important.has(k) && !bang) continue;
      if (bang) important.add(k);
      decls.set(k, v);
    }
  }
  return decls;
}

const argList = (s) => s.trim().split(/[\s,]+/).filter(Boolean);

const tinyScale = (a) => {
  const v = parseNumOrCalc(a);
  if (!v) return false;
  if (v.n === 0) return true;
  if (v.unit !== '' && v.unit !== '%') return false;
  const n = v.unit === '%' ? v.n / 100 : v.n;
  return Math.abs(n) <= 0.01;
};

function matrixCollapses(f, args) {
  const nums = args.map((a) => parseNum(a));
  if (nums.some((x) => !x || x.unit !== '')) return false;
  const n = nums.map((x) => x.n);
  if (f === 'matrix' && n.length === 6) return Math.abs(n[0] * n[3] - n[1] * n[2]) <= 1e-4;
  if (f === 'matrix3d' && n.length === 16) return Math.abs(n[0] * n[5] - n[1] * n[4]) <= 1e-4;
  return false;
}

function scalePropHides(value) {
  const args = splitValues(value);
  return args.length > 0 && args.slice(0, 2).some(tinyScale);
}

function translatePropHides(value) {
  const args = splitValues(value);
  return args.length > 0 && args.slice(0, 2).some((a) => farNegative(a));
}

function transformHides(value) {
  const re = /(scale3d|scalex|scaley|scale|matrix3d|matrix|translate3d|translatex|translatey|translate)\(([^()]*)\)/gi;
  let m;
  while ((m = re.exec(value))) {
    const args = argList(m[2]);
    const f = m[1].toLowerCase();
    if (f.startsWith('scale')) {
      if ((f === 'scale3d' || f === 'scale' ? args.slice(0, 2) : args.slice(0, 1)).some(tinyScale)) return true;
    } else if (f.startsWith('matrix')) {
      if (matrixCollapses(f, args)) return true;
    } else if ((f === 'translate' || f === 'translate3d' ? args.slice(0, 2) : args.slice(0, 1)).some(farNegative)) {
      return true;
    }
  }
  return false;
}

function opacityHides(raw) {
  const v = parseNumOrCalc(raw || '');
  if (!v || (v.unit !== '' && v.unit !== '%')) return false;
  return (v.unit === '%' ? v.n / 100 : v.n) <= 0.01;
}

function filterHides(value) {
  const re = /opacity\(([^()]*)\)/gi;
  let m;
  while ((m = re.exec(value))) if (opacityHides(m[1])) return true;
  return false;
}

function clipCollapses(value) {
  const m = /^\s*rect\(([^()]*)\)/i.exec(value);
  if (!m) return false;
  const raw = argList(m[1].split(/\sround\s/i)[0]);
  if (raw.length !== 4) return false;
  const nums = raw.map((x) => parseNum(x));
  if (nums.some((x) => !x)) return false;
  const emptyPair = (a, b) => (a.n === 0 && b.n === 0) || (a.unit === b.unit && a.n >= b.n);
  return emptyPair(nums[0], nums[2]) || emptyPair(nums[3], nums[1]);
}

function shapeCollapses(value) {
  const poly = /^\s*polygon\(([^()]*)\)/i.exec(value);
  if (poly) {
    let pts = poly[1].split(',').map((p) => p.trim().toLowerCase().replace(/\s+/g, ' '));
    if (/^(?:nonzero|evenodd)$/.test(pts[0])) pts = pts.slice(1);
    pts = pts.filter(Boolean);
    return pts.length > 0 && (pts.length < 3 || pts.every((p) => p === pts[0]));
  }
  const xywh = /^\s*xywh\(([^()]*)\)/i.exec(value);
  if (xywh) {
    const a = argList(xywh[1].split(/\sround\s/i)[0]);
    return a.length === 4 && (isTinyDimension(a[2]) || isTinyDimension(a[3]));
  }
  const round = /^\s*(circle|ellipse)\(([^()]*)\)/i.exec(value);
  if (!round) return false;
  const radii = argList(round[2].split(/\sat\s/i)[0]);
  const zero = (a) => { const v = parseNum(a); return !!v && v.n === 0; };
  return round[1].toLowerCase() === 'circle' ? radii.length > 0 && zero(radii[0]) : radii.slice(0, 2).some(zero);
}

function insetCollapses(value) {
  const m = /^\s*inset\(([^()]*)\)/i.exec(value);
  if (!m) return false;
  const v = argList(m[1].split(/\sround\s/i)[0]).slice(0, 4).map(parseNum);
  if (v.length === 0 || v.some((x) => !x || (x.unit !== '%' && !(x.n === 0 && x.unit === '')))) return false;
  const [t, r = t, b = t, l = r] = v.map((x) => x.n);
  return t + b >= 100 || l + r >= 100;
}

function offscreen(decls) {
  const unset = (k) => { const v = (decls.get(k) || '').trim().toLowerCase(); return v === '' || v === 'auto'; };
  const positioned = /^(?:absolute|fixed|relative)$/i.test(decls.get('position') || '');
  const pairs = [['left', 'right'], ['top', 'bottom']];
  const moved = positioned && pairs.some(([near, far]) => {
    const f = parseNum(decls.get(far) || '');
    return farNegative(decls.get(near), true) || (unset(near) && f && f.unit === 'px' && f.n >= -OFFSCREEN_PX);
  });
  return moved || ['margin-left', 'margin-top'].some((k) => farNegative(decls.get(k), true));
}

function keywordOrDimHides(style) {
  if (HIDDEN_KEYWORD.test(style)) return true;
  STYLE_DIM.lastIndex = 0;
  let m;
  while ((m = STYLE_DIM.exec(style))) if (isTinyDimension(m[1])) return true;
  return false;
}

function decodeCssEscapes(style) {
  if (!style.includes('\\')) return style;
  let out = '';
  let i = 0;
  while (i < style.length) {
    const c = style[i];
    if (c !== '\\' || i + 1 >= style.length) { out += c; i += 1; continue; }
    let j = i + 1;
    while (j < style.length && j < i + 7 && /[0-9a-f]/i.test(style[j])) j += 1;
    if (j > i + 1) {
      const cp = parseInt(style.slice(i + 1, j), 16);
      out += cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp);
      i = /\s/.test(style[j] || '') ? j + 1 : j;
    } else {
      out += style[i + 1];
      i += 2;
    }
  }
  return out;
}

function declarationsHide(d) {
  const clipPath = d.get('clip-path') || '';
  return opacityHides(d.get('opacity')) || filterHides(d.get('filter') || '')
    || (d.get('visibility') || '').toLowerCase() === 'collapse'
    || transformHides(d.get('transform') || '')
    || scalePropHides(d.get('scale') || '')
    || translatePropHides(d.get('translate') || '')
    || clipCollapses(d.get('clip') || '')
    || clipCollapses(clipPath)
    || insetCollapses(clipPath) || shapeCollapses(clipPath) || offscreen(d);
}

function styleHidesFrame(rawStyle) {
  const style = stripCssComments(rawStyle);
  if (keywordOrDimHides(rawStyle)) return true;
  const decoded = decodeCssEscapes(style);
  return [style, decoded].some((v) => keywordOrDimHides(v) || declarationsHide(lastDeclarations(v)));
}

function isHiddenIframe(html, index) {
  const parsed = parseIframeAttrs(html, index);
  if (!parsed) return true;
  const { attrs } = parsed;
  if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) return true;
  if (attrs.style !== undefined && styleHidesFrame(decodeEntities(attrs.style))) return true;
  return ['width', 'height'].some((k) => attrs[k] !== undefined && isTinyDimension(attrs[k]));
}

module.exports = { isHiddenIframe, isBenignHiddenIframe };
