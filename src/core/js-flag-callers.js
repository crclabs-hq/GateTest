'use strict';
/**
 * Do a function's CALLERS leave a flag parameter off? The second half of
 * the opt-in proof in src/core/js-flag-owner.js (review of #6980 round 2):
 *
 *     function charge(card, debug) { if (debug) console.log(card.cvv) }
 *     module.exports = function pay(card) { return charge(card, true) }
 *
 * `debug` is a parameter, but the file's only caller switches it on — the
 * "debugging left on" defect one call away. A parameter flag is the
 * caller's switch only when every caller the repo can show leaves it off:
 *
 *   - the function has a name its callers use (`function f`, `const f =
 *     (…) =>`); an anonymous function, a method or a `let`/`var` binding has
 *     callers nobody can list, so it is not proven;
 *   - every mention of the name in its own file is the declaration, a call,
 *     or an export (`export`, `export { f }`, `module.exports = f`,
 *     `exports.x = f`); a reference handed elsewhere (`map(f)`, `{ f }`,
 *     `f.call(…)`) is not proven;
 *   - at each call, the argument for the parameter — walked down the flag's
 *     key path (`opts.debug` → the `debug` key of argument `opts`) — is
 *     missing, a falsy literal, an object literal whose key is absent or
 *     falsy (each `...spread` judged the same way), a parameter of the
 *     calling function (which then needs the same proof from ITS callers),
 *     or a `const` bound once to such a value;
 *   - an EXPORTED function's parameter is its consumer's switch — the
 *     opt-in a library offers its users — but every call in ANY other
 *     non-test text file of the repo must still pass a falsy literal, an
 *     object literal with the key absent or falsy, or nothing; no repo view
 *     means not proven. No extension list decides which files can call
 *     (review of #6980 round 3, c18: `<script type="module">` in
 *     public/index.html; the caller index settled the same in batch 4,
 *     src/core/caller-index.js). A .js/.ts/.jsx/.tsx file is read as
 *     JavaScript; any other file has its inline JavaScript `<script>`
 *     bodies read as JavaScript, and every `name(` in the rest of it —
 *     markup, template attributes (`onclick="f(…)"`, `@click`), Astro
 *     frontmatter, Markdown, another language — is judged from the raw
 *     text where that is exact, and fails the proof where it is not
 *     (`restCallsLeaveOff`);
 *   - an exported `const` object used in the proof must not be written
 *     (`NAME.seg =`, `NAME[…] =`, `Object.assign(NAME`) in any other file.
 * Recursion stops at depth 24 (not proven): each hop (a value, a name, a
 * caller) is one level.
 */

const path = require('path');
const { matchForward } = require('./js-functions');
const { maskSource } = require('./source-strip');
const { functionParams, flagWrittenOn, enclosingBlocks, FALSY_LITERAL_RE, ASSIGN_OP, esc } = require('./js-flag-owner');

// Files read whole as JavaScript. Every other text file is still read:
// its inline scripts as JavaScript, the rest for a bare `name(`.
const PLAIN_JS_RE = /\.[cm]?[jt]sx?$/i;
const JS_SCRIPT_TYPE_RE = /^(?:|module|(?:text|application)\/(?:javascript|ecmascript|babel|jsx|typescript)|text\/x-(?:javascript|typescript))$/i;
const MAX_DEPTH = 24;

/** Split an argument / entry list at top-level commas (no angle-bracket counting). */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter((p, i, a) => p !== '' || i < a.length - 1);
}

/** Masked text of an argument `expr` at absolute offset `at` → raw text. */
const rawAt = (state, at, len) => state.raw.slice(at, at + len);

/**
 * Is the value of `expr` (masked text at offset `at`), walked down `keys`,
 * falsy for every way this file lets it be built?
 */
function valueLeavesOff(state, expr, at, keys, depth, seen, foreign = false) {
  if (depth > MAX_DEPTH) return false;
  const lead = expr.length - expr.trimStart().length;
  const e = expr.trim();
  const eAt = at + lead;
  const raw = rawAt(state, eAt, e.length).trim();
  if (e === '' || FALSY_LITERAL_RE.test(raw)) return true;
  if (e.startsWith('{') && matchForward(e, 0) === e.length - 1) {
    if (keys.length === 0) return false; // an object is truthy
    const [k, ...rest] = keys;
    let off = 1;
    for (const entry of splitTop(e.slice(1, -1))) {
      const entryAt = e.indexOf(entry, off);
      off = entryAt + entry.length;
      if (entry.startsWith('...')) {
        if (foreign || !valueLeavesOff(state, entry.slice(3), eAt + entryAt + 3, keys, depth + 1, seen)) return false;
        continue;
      }
      if (entry.startsWith('[')) return false; // a computed key may be `k`
      const rawEntry = rawAt(state, eAt + entryAt, entry.length);
      const kv = /^(?:(['"`])([^'"`]*)\1|([A-Za-z_$][\w$]*))\s*(:)?/.exec(rawEntry);
      if (!kv) return false;
      const key = kv[2] !== undefined ? kv[2] : kv[3];
      if (key !== k) continue;
      if (!kv[4]) { // shorthand `{ k }`
        if (foreign || !identifierLeavesOff(state, k, eAt + entryAt, rest, depth + 1, seen)) return false;
        continue;
      }
      if (!valueLeavesOff(state, entry.slice(kv[0].length), eAt + entryAt + kv[0].length, rest, depth + 1, seen, foreign)) return false;
    }
    return true;
  }
  if (!foreign && /^[A-Za-z_$][\w$]*$/.test(e)) return identifierLeavesOff(state, e, eAt, keys, depth + 1, seen);
  return false;
}

/** An identifier used at `at`: a parameter of an enclosing function (its callers decide), or a `const` bound once. */
function identifierLeavesOff(state, name, at, keys, depth, seen) {
  for (const open of enclosingBlocks(state.blocks, at)) {
    const info = functionParams(state, open);
    const entry = info && info.names.get(name);
    if (!entry) continue;
    if (!entry.path || flagWrittenOn(state, name, keys[keys.length - 1] || name)) return false;
    return callersLeaveOff(state, info, entry.index, entry.path.concat(keys), depth + 1, seen);
  }
  if (!state.declsOf) state.declsOf = new Map();
  if (!state.declsOf.has(name)) state.declsOf.set(name, [...state.code.matchAll(new RegExp(`\\b(const|let|var)\\s+${esc(name)}\\s*(?::[^=;]{0,160})?=(?!=)\\s*`, 'g'))]);
  const decls = state.declsOf.get(name);
  if (decls.length !== 1 || decls[0][1] !== 'const') return false;
  if (keys.length && flagWrittenOn(state, name, keys[keys.length - 1])) return false;
  const initAt = decls[0].index + decls[0][0].length;
  const init = state.code[initAt] === '{' ? state.code.slice(initAt, matchForward(state.code, initAt) + 1) : state.code.slice(initAt, initAt + 200).split(/[;\n]/)[0];
  if (/\bexport\s+$/.test(state.code.slice(Math.max(0, decls[0].index - 20), decls[0].index)) && keys.length && writtenElsewhere(state, name, keys[keys.length - 1])) return false;
  return valueLeavesOff(state, init, initAt, keys, depth + 1, seen);
}

/**
 * Split a non-JavaScript text into its inline JavaScript `<script>` bodies
 * and the rest, both the same length as `text` (what is not theirs is
 * blanked, newlines kept, so offsets line up): `{ script, rest }`. A
 * `<script>` whose type is not JavaScript (a template, JSON) stays in the
 * rest; an unclosed one makes the rest of the file "rest". One pass.
 */
function splitInlineScripts(text) {
  const blank = (t) => t.replace(/[^\n]/g, ' ');
  let script = '';
  let rest = '';
  let at = 0;
  const lower = text.toLowerCase();
  for (;;) {
    const open = lower.indexOf('<script', at);
    if (open === -1) break;
    const tagEnd = lower.indexOf('>', open);
    const close = tagEnd === -1 ? -1 : lower.indexOf('</script', tagEnd);
    if (close === -1) break;
    const attrs = text.slice(open + 7, tagEnd);
    const type = (/\btype\s*=\s*["']?([^"'\s>]*)/i.exec(attrs) || [null, ''])[1];
    if (!/^[\s/]/.test(attrs) && attrs !== '') { // `<scripts>`, `<script-x>`: not a script tag
      script += blank(text.slice(at, tagEnd + 1)); rest += text.slice(at, tagEnd + 1); at = tagEnd + 1; continue;
    }
    if (!JS_SCRIPT_TYPE_RE.test(type)) {
      script += blank(text.slice(at, close)); rest += text.slice(at, close); at = close; continue;
    }
    script += blank(text.slice(at, tagEnd + 1)) + text.slice(tagEnd + 1, close);
    rest += text.slice(at, tagEnd + 1) + blank(text.slice(tagEnd + 1, close));
    at = close;
  }
  script += blank(text.slice(at));
  rest += text.slice(at);
  return { script, rest };
}

/**
 * Per-run views of every other non-test text file of the repo:
 * `{ rel, code, raw, rest }`. `code`/`raw` are the JavaScript the file
 * holds (masked / as written) — the whole file for .js/.ts/.jsx/.tsx, its
 * inline scripts otherwise; `rest` is the raw text of everything else
 * ('' for a plain JavaScript file). Null with no repo view.
 */
function otherFiles(state) {
  const repo = state.repo;
  if (!repo || typeof repo.texts !== 'function') return null;
  const { sources, blind } = repo.texts();
  if (blind) return null;
  if (!repo._jsViews) repo._jsViews = new Map();
  const out = [];
  for (const s of sources) {
    if (path.resolve(s.file) === state.file) continue;
    out.push({ rel: s.rel, text: s.text, view: () => {
      if (!repo._jsViews.has(s.file)) {
        if (PLAIN_JS_RE.test(s.rel)) repo._jsViews.set(s.file, { code: maskSource(s.text, s.rel), raw: s.text, rest: '' });
        else {
          const { script, rest } = splitInlineScripts(s.text);
          repo._jsViews.set(s.file, { code: maskSource(script, 'inline.js'), raw: script, rest });
        }
      }
      return repo._jsViews.get(s.file);
    } });
  }
  return out;
}

/**
 * Do the calls of `name` in `rest` — text not read as JavaScript (markup,
 * template attributes, frontmatter, Markdown, another language) — leave
 * parameter `index` off along `keys`? Each `name(` is judged from the raw
 * text when its argument list holds no quote and no comment marker (so
 * bracket counting is exact) and closes within 2 000 characters: the
 * argument must be missing, a falsy literal, or an object literal with the
 * key absent or falsy. Any other call — or a bare reference handed to
 * something (`(name)`, `, name,`) — cannot be judged: no.
 * hono docs/MIGRATION.md "Use `showRoutes()` in `hono/dev`" is a call that
 * passes nothing.
 */
function restCallsLeaveOff(rest, name, index, keys, depth, seen) {
  if (!rest.includes(name)) return true;
  if (new RegExp(`[(,]\\s*${esc(name)}\\s*[),]`).test(rest)) return false;
  const re = new RegExp(`(?<![\\w$.])${esc(name)}\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(rest)) !== null) {
    const open = m.index + m[0].length - 1;
    let depthB = 0;
    let close = -1;
    for (let k = open; k < Math.min(rest.length, open + 2000); k++) {
      const ch = rest[k];
      if ('\'"`'.includes(ch) || (ch === '/' && (rest[k + 1] === '*' || rest[k + 1] === '/'))) break;
      if ('([{'.includes(ch)) depthB++;
      else if (')]}'.includes(ch) && --depthB === 0) { close = k; break; }
    }
    if (close === -1) return false;
    const view = { code: rest, raw: rest, blocks: null };
    const arg = argumentAt({ args: rest.slice(open + 1, close), argsAt: open + 1 }, index);
    if (!arg || !valueLeavesOff(view, arg.text, arg.at, keys, depth + 1, seen, true)) return false;
    re.lastIndex = close;
  }
  return true;
}

/** Does another file write `name.seg` / `name[…]` / `Object.assign(name, …)`? No repo view → yes. */
function writtenElsewhere(state, name, seg) {
  const files = otherFiles(state);
  if (!files) return true;
  const re = new RegExp(`(?<![\\w$.])${esc(name)}\\s*(?:\\.\\s*${esc(seg)}\\s*|\\[[^\\]]*\\]\\s*)${ASSIGN_OP}|\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${esc(name)}\\b`);
  return files.some((f) => {
    if (!f.text.includes(name)) return false;
    const v = f.view();
    return re.test(v.code) || (v.rest.includes(name) && re.test(v.rest));
  });
}

/** Every mention of `name` in masked `code`: { at, kind: 'call'|'export'|'import'|'other', args, argsAt }. */
function mentions(code, name, nameAt) {
  const out = [];
  const re = new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`, 'g');
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index === nameAt) continue;
    const lineStart = code.lastIndexOf('\n', m.index) + 1;
    const line = code.slice(lineStart, code.indexOf('\n', m.index) === -1 ? code.length : code.indexOf('\n', m.index));
    const after = /^\s*\(/.exec(code.slice(m.index + name.length, m.index + name.length + 40));
    // `function name(` elsewhere is another function's own name (a named
    // function expression or a nested declaration), not a call: its own
    // scope is judged when ITS parameters are asked about.
    if (after && /\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index))) {
      out.push({ at: m.index, kind: 'shadow' });
      continue;
    }
    if (after) {
      const open = m.index + name.length + after[0].length - 1;
      const close = matchForward(code, open);
      out.push(close < 0 ? { at: m.index, kind: 'other' } : { at: m.index, kind: 'call', args: code.slice(open + 1, close), argsAt: open + 1 });
      continue;
    }
    const before = code.slice(Math.max(0, m.index - 200), m.index);
    if (/^\s*(?:import\b|export\b[^\n]*\bfrom\b)/.test(line) || /\brequire\s*\(/.test(line)) out.push({ at: m.index, kind: 'import' });
    else if (/\bexport\s+default\s+$|\bmodule\s*\.\s*exports\s*(?:\.\s*[\w$]+\s*)?=\s*$|\bexports\s*\.\s*[\w$]+\s*=\s*$/.test(before)) out.push({ at: m.index, kind: 'export' });
    else if (/\bexport\s*\{[^}]*$/.test(before) || /\bmodule\s*\.\s*exports\s*=\s*\{[^}]*$/.test(before)) out.push({ at: m.index, kind: 'export' });
    else out.push({ at: m.index, kind: 'other' });
  }
  return out;
}

/** The argument text (and its offset) a call passes at `index`, '' when it passes none, null when a spread hides it. */
function argumentAt(call, index) {
  const parts = splitTop(call.args);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    const at = call.args.indexOf(parts[i], off);
    off = at + parts[i].length;
    if (parts[i].startsWith('...')) return null;
    if (i === index) return { text: parts[i], at: call.argsAt + at };
  }
  return { text: '', at: call.argsAt };
}

/**
 * Does every caller the repo can show leave parameter `index` of the
 * function described by `info` off, along `keys`? See the file comment.
 */
function callersLeaveOff(state, info, index, keys, depth, seen) {
  if (!info.fnName || depth > MAX_DEPTH) return false;
  const key = `${info.open}:${index}:${keys.join('.')}`;
  if (seen.has(key)) return true; // a cycle adds no new caller
  // One answer per function, parameter and key path per file: a file with
  // thousands of guarded calls reads its callers once.
  if (!state.callerAnswers) state.callerAnswers = new Map();
  if (state.callerAnswers.has(key)) return state.callerAnswers.get(key);
  seen.add(key);
  const answer = callersLeaveOffOnce(state, info, index, keys, depth, seen);
  state.callerAnswers.set(key, answer);
  return answer;
}

function callersLeaveOffOnce(state, info, index, keys, depth, seen) {
  let exported = info.exported;
  for (const m of mentions(state.code, info.fnName, info.nameAt)) {
    if (m.kind === 'export') { exported = true; continue; }
    if (m.kind === 'shadow') continue;
    if (m.kind !== 'call') return false;
    const arg = argumentAt(m, index);
    if (!arg || !valueLeavesOff(state, arg.text, arg.at, keys, depth + 1, seen)) return false;
  }
  if (!exported) return true;
  const files = otherFiles(state);
  if (!files) return false;
  for (const f of files) {
    if (!f.text.includes(info.fnName)) continue;
    const v = f.view();
    if (!restCallsLeaveOff(v.rest, info.fnName, index, keys, depth, seen)) return false;
    const foreign = { code: v.code, raw: v.raw, blocks: null };
    for (const m of mentions(v.code, info.fnName, -1)) {
      if (m.kind === 'import' || m.kind === 'export' || m.kind === 'shadow') continue;
      if (m.kind !== 'call') return false;
      const arg = argumentAt(m, index);
      if (!arg || !valueLeavesOff(foreign, arg.text, arg.at, keys, depth + 1, seen, true)) return false;
    }
  }
  return true;
}

module.exports = { callersLeaveOff };
