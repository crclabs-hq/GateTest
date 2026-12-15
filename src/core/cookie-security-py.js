'use strict';

/**
 * Python cookie/session-security static helpers extracted from
 * `src/modules/cookie-security.js` (KI #259 / GT-F.263).
 *
 * Offset-preserving triple-quoted / single-line string + `#` comment masking,
 * fail-closed identifier binding index, and CSRF double-submit cookie matching.
 */

const { maskSource } = require('./source-strip');

// Python patterns (matched on offset-preserving `scanPyCode` output where
// triple-quoted strings, single-line string bodies, and `#` comments are blanked).
const PY_COOKIE_SECURE_FALSE_RE =
  /(?:^|;)\s*(SESSION_COOKIE_SECURE|CSRF_COOKIE_SECURE)\s*=\s*False\b/;
const PY_COOKIE_HTTPONLY_FALSE_RE =
  /(?:^|;)\s*(SESSION_COOKIE_HTTPONLY|CSRF_COOKIE_HTTPONLY)\s*=\s*False\b/;
// FastAPI / Starlette set_cookie kwarg: `httponly=False`.
const PY_HTTPONLY_KWARG_FALSE_G_RE = /[,(]\s*httponly\s*=\s*False\b/g;

// The file that DEFINES a framework's settings defaults, by basename.
const PY_FRAMEWORK_DEFAULTS_RE = /(?:^|\/)(?:global_settings|default_settings|settings_defaults|defaults)\.py$/i;
const PY_CSRF_HTTPONLY_SETTING = 'CSRF_COOKIE_HTTPONLY';

const PY_SET_COOKIE_OPEN_G_RE = /\bset_cookie\s*\(/g;
const CREDENTIAL_NAME_STEMS = ['sess', 'sid', 'auth', 'token', 'jwt', 'refresh', 'access', 'login', 'bearer'];
const CSRF_TOKEN_TAILS = [['csrf'], ['csrftoken'], ['csrf', 'token'], ['xsrf'], ['xsrftoken'], ['xsrf', 'token']];

function nameSegments(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function endsWithTokenTail(segs) {
  return CSRF_TOKEN_TAILS.find((tail) => tail.length <= segs.length
    && tail.every((t, k) => segs[segs.length - tail.length + k] === t));
}

/** True when `name` (a cookie name literal) is, as a whole, a CSRF token cookie name. */
function isCsrfCookieName(name) {
  const norm = String(name).normalize('NFKC');
  if (/[^\x00-\x7f]/.test(norm)) return false;
  const segs = nameSegments(norm);
  const tail = endsWithTokenTail(segs);
  if (!tail) return false;
  return !segs.slice(0, segs.length - tail.length).some((s) => CREDENTIAL_NAME_STEMS.some((stem) => s.includes(stem)));
}

const PY_BINDING_LITERAL_RE = /^([A-Za-z_]\w*)\s*=(?!=)\s*(["'])([^"'\\]*)\2\s*(?:#.*)?$/;
const PY_PLAIN_IMPORT_RE = /^from\s+[\w.]+\s+import\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:#.*)?$/;
const PY_BANNED_LINE_RE = /;|:=|\bas\b|\blambda\b|^\s*(?:async\s+)?(?:def|class)\b|^\s*(?:global|nonlocal|del|import|from|case)\b/;
const PY_IDENT_RE = /[A-Za-z_]\w*/g;

/** Offset of the last assignment `=` at bracket depth 0 on a masked line (-1 when none). */
function lastTopLevelEquals(m) {
  let depth = 0;
  let last = -1;
  for (let k = 0; k < m.length; k += 1) {
    const ch = m[k];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === '=' && depth === 0 && !'=!<>'.includes(m[k - 1] || ' ') && m[k + 1] !== '=') last = k;
  }
  return last;
}

/** The `for TARGET in` span on a masked line as [forEnd, inStart]; null = none, false = unreadable (ban). */
function forTargetSpan(m) {
  const fors = [...m.matchAll(/\bfor\b/g)];
  if (fors.length === 0) return null;
  if (fors.length > 1) return false;
  const forEnd = fors[0].index + 3;
  const inAt = m.slice(forEnd).search(/\bin\b/);
  return inAt < 0 ? false : [forEnd, forEnd + inAt];
}

/**
 * One linear pass over a Python file's lines. Returns, per line, the code on
 * it with string bodies (triple-quoted and single-line) and comments blanked
 * (preserving 1:1 column offsets before `#`), or null when the line holds no
 * code because it is wholly inside a triple-quoted string.
 */
function scanPyCode(lines) {
  const out = new Array(lines.length);
  let tri = null;
  let single = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const startedInside = tri !== null;
    let code = '';
    let sawCode = false;
    let continued = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (tri) {
        if (ch === '\\') {
          if (j + 1 < line.length) { code += '  '; j += 1; }
          else { code += ' '; }
          continue;
        }
        if (line.startsWith(tri, j)) { code += '   '; j += 2; tri = null; continue; }
        code += ' ';
        continue;
      }
      if (single) {
        if (ch === '\\') {
          if (j + 1 < line.length) { code += '  '; j += 1; }
          else { code += ' '; continued = true; }
        } else if (ch === single) {
          code += ch;
          single = null;
        } else {
          code += ' ';
        }
        continue;
      }
      if (ch === '#') break;
      if ((ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), j)) {
        tri = ch.repeat(3);
        j += 2;
        code += '   ';
        continue;
      }
      if (ch === '"' || ch === "'") single = ch;
      if (!/\s/.test(ch)) sawCode = true;
      code += ch;
    }
    if (!continued) single = null;
    out[i] = startedInside && !sawCode ? null : code;
  }
  return out;
}

/** Every place a name can be rebound, found FAIL-CLOSED in ONE pass per file. */
function buildNameIndex(text, physicalLines) {
  let lines = physicalLines;
  const maskedPhysical = maskSource(text, 'cookies.py').split(/\r?\n/);
  const joined = [];
  const masked = [];
  for (let n = 0; n < lines.length; n += 1) {
    let r = lines[n];
    let mk = maskedPhysical[n] === undefined ? '' : maskedPhysical[n];
    while (/\\\s*$/.test(mk) && n + 1 < lines.length) {
      r = r.replace(/\\\s*$/, ' ') + ' ' + lines[n + 1];
      mk = mk.replace(/\\\s*$/, ' ') + ' ' + (maskedPhysical[n + 1] === undefined ? '' : maskedPhysical[n + 1]);
      n += 1;
    }
    joined.push(r);
    masked.push(mk);
  }
  lines = joined;
  const index = new Map();
  const note = (name) => {
    if (!index.has(name)) index.set(name, { bad: false, bindings: [] });
    return index.get(name);
  };
  let depth = 0;
  let prevCode = '';
  for (let n = 0; n < lines.length; n += 1) {
    const raw = lines[n];
    const m = masked[n] === undefined ? '' : masked[n];
    const startDepth = depth;
    const lit = startDepth === 0 ? PY_BINDING_LITERAL_RE.exec(raw) : null;
    const imp = startDepth === 0 ? PY_PLAIN_IMPORT_RE.exec(raw) : null;
    const importNames = imp ? new Set(imp[1].split(',').map((x) => x.trim())) : null;
    const banned = !lit && !imp && PY_BANNED_LINE_RE.test(m);
    const span = forTargetSpan(m);
    const eq = lastTopLevelEquals(m);
    const firstTok = /\S/.exec(m);
    const setCookieFirst = startDepth > 0 && /\bset_cookie\s*\(\s*$/.test(prevCode);
    let endDepth = startDepth;
    for (const ch of m) {
      if (ch === '(' || ch === '[' || ch === '{') endDepth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') endDepth = Math.max(0, endDepth - 1);
    }
    for (const t of raw.matchAll(PY_IDENT_RE)) {
      const name = t[0];
      const col = t.index;
      if (imp && (name === 'from' || name === 'import')) continue;
      if (lit && col === 0) { note(name).bindings.push(lit[3]); continue; }
      if (imp && importNames.has(name)) { note(name).bindings.push(null); continue; }
      const after = /\S/.exec(m.slice(col + name.length));
      const nextCh = after ? m[col + name.length + after.index] : '';
      const afterNext = after ? m[col + name.length + after.index + 1] : '';
      const before = m.slice(0, col).trimEnd();
      const isCode = m.slice(col, col + name.length) === name;
      const read = isCode && !imp && !lit && !banned && span !== false
        && before[before.length - 1] !== '.'
        && !(nextCh === '=' && afterNext !== '=')
        && col > eq
        && !(span && col >= span[0] && col < span[1])
        && (startDepth === 0 || (setCookieFirst && firstTok && firstTok.index === col))
        && (endDepth === 0 || /\bset_cookie\s*\(\s*$/.test(before) || (setCookieFirst && firstTok && firstTok.index === col));
      if (!read) note(name).bad = true;
    }
    depth = endDepth;
    if (m.trim()) prevCode = m.trim();
  }
  return index;
}

/** Judge the first argument: a literal, a constant bound once to a literal, or an unbound (imported) token-named constant. */
function isCsrfCookieArg(index, arg) {
  if (arg.quoted) return isCsrfCookieName(arg.text);
  const info = index.get(arg.text);
  if (info && info.bad) return false;
  if (info && info.bindings.length > 1) return false;
  if (info && info.bindings.length === 1 && info.bindings[0] !== null) return isCsrfCookieName(info.bindings[0]);
  if (!/^[A-Z][A-Z0-9_]*$/.test(arg.text)) return false;
  const segs = nameSegments(arg.text).filter((x) => x !== 'cookie' && x !== 'name');
  return segs.length > 0 && isCsrfCookieName(segs.join('_'));
}

/** Parentheses still open after already-masked Python code `maskedText`, from `depth`. 0 means closed. */
function parenDepthAfter(maskedText, depth) {
  let d = depth;
  for (const ch of maskedText) {
    if (ch === '(') d += 1;
    else if (ch === ')') { d -= 1; if (d <= 0) return 0; }
  }
  return d;
}

/** Last live `set_cookie(` match on `codeLine` starting before `maxIndex` (when given). */
function lastSetCookieOpenBefore(codeLine, maxIndex) {
  const slice = maxIndex === undefined ? codeLine : codeLine.slice(0, maxIndex);
  PY_SET_COOKIE_OPEN_G_RE.lastIndex = 0;
  let m;
  let last = null;
  while ((m = PY_SET_COOKIE_OPEN_G_RE.exec(slice)) !== null) last = m;
  return last;
}

/**
 * First argument of the live `set_cookie(` call still OPEN at column `hitIndex`
 * on `lines[i]` (up to 8 lines earlier). Searches only `scanned` so docstrings,
 * strings, and comments mentioning `set_cookie("csrf_token",` never exempt a
 * real `httponly=False` call.
 */
function setCookieFirstArg(lines, scanned, i, hitIndex) {
  const hitCode = scanned[i] || '';
  if (hitCode[hitIndex] === '(') return null;
  for (let k = i; k >= Math.max(0, i - 8); k -= 1) {
    const codeK = scanned[k];
    if (codeK === null || codeK === undefined) continue;
    const open = lastSetCookieOpenBefore(codeK, k === i ? hitIndex : undefined);
    if (!open) continue;
    const startCol = open.index + open[0].length;
    const codeParts = [
      k === i ? codeK.slice(startCol, hitIndex) : codeK.slice(startCol),
      ...scanned.slice(k + 1, i).map((s) => (s === null ? '' : s)),
      ...(k === i ? [] : [hitCode.slice(0, hitIndex)]),
    ];
    if (parenDepthAfter(codeParts.join('\n'), 1) === 0) return null;
    const rawParts = [
      k === i ? lines[k].slice(startCol, hitIndex) : lines[k].slice(startCol),
      ...lines.slice(k + 1, i),
      ...(k === i ? [] : [lines[i].slice(0, hitIndex)]),
    ];
    const m = /^\s*(?:key\s*=\s*)?(?:(["'])([^"']*)\1|([A-Za-z_]\w*))\s*[,)]/.exec(rawParts.join('\n'));
    if (!m) return null;
    return m[2] !== undefined ? { quoted: true, text: m[2] } : { quoted: false, text: m[3] };
  }
  return null;
}

/** Collect all live `httponly=False` match offsets on one masked Python line. */
function findLiveHttponlyFalseIndices(codeLine) {
  const hits = [];
  PY_HTTPONLY_KWARG_FALSE_G_RE.lastIndex = 0;
  let m;
  while ((m = PY_HTTPONLY_KWARG_FALSE_G_RE.exec(codeLine)) !== null) hits.push(m.index);
  return hits;
}

module.exports = {
  PY_COOKIE_SECURE_FALSE_RE,
  PY_COOKIE_HTTPONLY_FALSE_RE,
  PY_FRAMEWORK_DEFAULTS_RE,
  PY_CSRF_HTTPONLY_SETTING,
  scanPyCode,
  buildNameIndex,
  isCsrfCookieArg,
  setCookieFirstArg,
  findLiveHttponlyFalseIndices,
};
