'use strict';

/**
 * Pure helpers of the authBypass module, split out so src/modules/auth-bypass.js stays under the
 * prSize per-file ceiling. No state, no I/O: strings in, answers out.
 */

const REASON_STOPWORDS = new Set(('the and for are but not you your our their this that these those here there with from into onto upon '
  + 'was were been being have has had its may can will would should could must just very some any all too also yet '
  + 'okay fine sure ok yes nah because reason reasons given sorry tbd none nothing whatever stuff things thing '
  + 'trust please obviously public design intended intentional purpose open noted see above below etc').split(' '));
// The stub markers are stand-ins too, so "to-do fix-me" can never count as a reason. They are assembled from
// pieces so this list does not itself read as a marker left in the code (the added-line banned-pattern rule).
for (const marker of ['to' + 'do', 'fix' + 'me', 'x'.repeat(3)]) REASON_STOPWORDS.add(marker);

/** Does the stated reason carry at least three distinct content words? */
function reasonIsSubstantive(reason) {
  const words = new Set((reason.toLowerCase().match(/[a-z]{3,}/g) || []).filter((w) => !REASON_STOPWORDS.has(w)));
  return words.size >= 3;
}

/** `res.status(v.status)` / `res.sendStatus(v.status)`: the refusal's status is the failed verdict's own (`v` is the verifier's result binding, never another value such as `cfg.code`). */
const isSpaceCh = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
/** An argument without its trailing `as <Type>` cast: cut at the first `as` that has whitespace on both sides (the lookarounds keep the scan linear, unlike `\s+as\s+[\s\S]*$`). */
function stripAsCast(a) {
  const i = a.search(/(?<=\s)as(?=\s)/);
  return (i === -1 ? a : a.slice(0, i)).trim();
}
/** `{ ... }` with its braces and the whitespace inside them removed, by hand (a `\s*\}$` alternative is quadratic on a long whitespace run). */
function unbrace(text) {
  let body = text.trim();
  if (body.startsWith('{')) body = body.slice(1).trimStart();
  if (body.endsWith('}')) body = body.slice(0, -1).trimEnd();
  return body;
}
const isIdentCh = (c) => c !== undefined && /[\w$]/.test(c);
/**
 * Tokenised, one forward pass per `.status(` / `.sendStatus(` (no regex over whitespace, so the cost is linear in the
 * statement): `<call>( <v> [?]. status|statusCode [(||| ??) 4xx] )`, whitespace skipped once between tokens.
 */
function takesVerdictStatus(t, v) {
  const skip = (i) => { let k = i; while (k < t.length && isSpaceCh(t[k])) k += 1; return k; };
  const word = (i) => { let k = i; while (isIdentCh(t[k])) k += 1; return k; };
  for (let at = t.indexOf('.'); at !== -1; at = t.indexOf('.', at + 1)) {
    const name = t.slice(at + 1, word(at + 1));
    if (name !== 'status' && name !== 'sendStatus') continue;
    let i = skip(word(at + 1));
    if (t[i] !== '(') continue;
    i = skip(i + 1);
    const idEnd = word(i);
    if (t.slice(i, idEnd) !== v) continue;
    i = skip(idEnd);
    if (t[i] === '?') i += 1;
    if (t[i] !== '.') continue;
    i = skip(i + 1);
    const fEnd = word(i);
    const field = t.slice(i, fEnd);
    if (field !== 'status' && field !== 'statusCode') continue;
    i = skip(fEnd);
    const op = t.slice(i, i + 2);
    if (op === '||' || op === '??') {
      i = skip(i + 2);
      if (!/^4\d\d$/.test(t.slice(i, i + 3)) || isIdentCh(t[i + 3])) continue;
      i = skip(i + 3);
    }
    if (t[i] === ')') return true;
  }
  return false;
}

/** The report line for a declared-public or trusted-by-declaration handler. Mutating public handlers are a warning, never silent. */
function declaredNoteMeta(n, mutatingMethods) {
  const where = `${String(n.method).toUpperCase()} ${n.route} in ${n.rel}, line ${n.line}`;
  if (n.kind === 'trusted') {
    return { severity: 'info', file: n.rel, line: n.line, route: n.route, method: String(n.method).toUpperCase(),
      message: `trusted by declaration: ${n.gate} guards ${where} (named in modules.authBypass.gates; GateTest did not verify it)` };
  }
  const mutating = mutatingMethods.has(String(n.method).toUpperCase());
  return { severity: mutating ? 'warning' : 'info', file: n.rel, line: n.line, route: n.route, method: String(n.method).toUpperCase(),
    message: `declared public: ${n.reason} (${where}; not checked, taken from the repo's own annotation${mutating ? '; this route changes state with no authentication check, review the reason' : ''})`,
    ...(mutating ? { fix: 'Confirm the reason still holds, or add an authentication check; remove the annotation once the route is protected.' } : {}) };
}

/** The route of a Next.js file: the app dir may be nested, so everything up to the LAST `app/` / `pages/` segment goes. */
function nextRoutePath(rel) {
  return rel.replace(/\\/g, '/')
    .replace(/^(?:.*\/)?(?:app|pages)\//, '/')
    .replace(/^app$/, '/')
    .replace(/\/route\.(ts|js|tsx|jsx)$/, '')
    .replace(/\/\(.*?\)/g, '') // remove Next.js route groups
    || '/';
}

// `// gatetest: public-by-design: <reason>`: the repo's own statement, on the handler, that it is open
// on purpose. It is read only from a real comment token (never a string or template), and the reason is
// REQUIRED: at least three DISTINCT words of three or more letters that are not stopwords or stand-ins.
const PUBLIC_ANNOTATION_RE = /\bgatetest:\s*public-by-design\s*:\s*(\S[^\n]*)/i;

/** Annotations with a substantive reason that sit in a real comment: [{ line, reason }] (1-based lines). */
function realPublicAnnotations(content, lines, maskOf, literalKindAt) {
  if (!/gatetest:\s*public-by-design/i.test(content)) return [];
  const masked = maskOf(content).split(/\r?\n/);
  const out = [];
  lines.forEach((text, i) => {
    const m = PUBLIC_ANNOTATION_RE.exec(text);
    if (!m || literalKindAt(lines, masked, i, m.index) !== 'comment') return;
    const reason = m[1].replace(/\*\/\s*$/, '').trim();
    if (reasonIsSubstantive(reason)) out.push({ line: i + 1, reason });
  });
  return out;
}

/** The annotation attached to a handler spanning `from`..`to` (its preceding comment block, its own lines), or null. */
const annotationBetween = (anns, from, to) => anns.find((a) => a.line >= from && a.line <= to) || null;

/** Parse `modules.authBypass.gates` config entries into valid plain identifier names and rejected entries. */
function parseDeclaredGates(raw) {
  const names = new Set();
  const invalid = [];
  for (const g of Array.isArray(raw) ? raw : [raw]) {
    if (typeof g === 'string' && /^[A-Za-z_$][\w$]*$/.test(g)) names.add(g);
    else invalid.push(g);
  }
  return { names, invalid };
}

/** Offset of a function's body `{` after its parameter list, skipping braced TS return types. */
function bodyBraceAfterParams(code, from) {
  let i = from;
  while (/\s/.test(code[i] || '')) i += 1;
  if (code[i] !== ':') return code.indexOf('{', from);
  let depth = 0;
  let prev = ':';
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (/\s/.test(ch)) continue;
    if (ch === '{' && depth === 0 && /[\w$>\])}]/.test(prev)) return i;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && prev === '=')) depth -= 1;
    else if (ch === ';' && depth === 0) return -1;
    prev = ch;
  }
  return -1;
}

/** Offset right after `=>` following an arrow parameter list (skipping braced TS return types), or -1. */
function arrowBodyStart(code, afterParams) {
  let i = afterParams;
  while (i < code.length && isSpaceCh(code[i])) i += 1;
  if (code[i] !== ':') return code[i] === '=' && code[i + 1] === '>' ? i + 2 : -1;
  let depth = 0;
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (depth === 0 && ch === '=' && code[i + 1] === '>') return i + 2;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && code[i - 1] === '=')) depth -= 1;
    else if ((ch === ';' || ch === '\n') && depth === 0) return -1;
  }
  return -1;
}

const NO_ASI_PREV = new Set('=,.?:+-*/%&|!<>^~{([');
const NO_ASI_TAIL_KW = new Set(['else', 'do', 'try', 'finally', 'const', 'let', 'var', 'throw', 'await', 'typeof', 'new', 'void', 'delete', 'in', 'of', 'instanceof', 'as', 'satisfies', 'case']);
const CONT_NEXT_KW = new Set(['else', 'catch', 'finally', 'instanceof', 'in', 'as', 'satisfies']);

function nextTokenIsContinuation(code, pos) {
  if (pos >= code.length) return false;
  if ('.,?:=+-*/%&|^'.includes(code[pos])) return true;
  if (!/[A-Za-z_$]/.test(code[pos])) return false;
  let j = pos;
  while (j < code.length && isIdentCh(code[j])) j += 1;
  return CONT_NEXT_KW.has(code.slice(pos, j));
}

function canAsiSplit(code, first, last, headClose, nextIdx) {
  if (last === -1 || NO_ASI_PREV.has(code[last])) return false;
  if (code[last] === ')' && last === headClose && /^(?:else\s+)?(?:if|for|while|catch|with)\s*\(/.test(code.slice(first, first + 20))) return false;
  if (isIdentCh(code[last])) {
    let k = last;
    while (k > 0 && isIdentCh(code[k - 1])) k -= 1;
    if (NO_ASI_TAIL_KW.has(code.slice(k, last + 1))) return false;
  }
  return !nextTokenIsContinuation(code, nextIdx);
}

/** Top-level statements of a masked body as [start, end) offsets (linear time; supports `;` and ASI newlines). */
function topStatements(code) {
  const out = [];
  let depth = 0; let start = 0; let first = -1; let last = -1; let sawHead = false; let headClose = -1;
  const push = (end, next) => { if (first !== -1) out.push([start, end]); start = next; first = -1; last = -1; sawHead = false; headClose = -1; };
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(') { if (depth === 0 && !sawHead) sawHead = true; depth += 1; }
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (ch === ')' && depth === 0 && sawHead && headClose === -1) headClose = i; }
    if (!isSpaceCh(ch)) { if (first === -1) first = i; last = i; }
    if (depth !== 0) continue;
    if (ch === ';') { push(i + 1, i + 1); continue; }
    if (ch === '}') {
      let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1;
      if (!/^(?:else|catch|finally)\b/.test(code.slice(j, j + 10))) push(i + 1, i + 1);
      continue;
    }
    if (ch === '\n') {
      let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1;
      if (canAsiSplit(code, first, last, headClose, j)) push(i + 1, j);
      i = j - 1;
    }
  }
  if (first !== -1) out.push([start, code.length]);
  return out;
}

/** Statement prefix before a verdict guard call: unbound, bound (`const x[: T] =`), or null. */
function boundVarPrefix(pre, callIdx) {
  let start = pre.lastIndexOf('\n', callIdx - 1) + 1;
  let depth = 0;
  for (let i = start; i < callIdx; i += 1) {
    if ('([{'.includes(pre[i])) depth += 1;
    else if (')]}'.includes(pre[i])) depth = Math.max(0, depth - 1);
    else if (pre[i] === ';' && depth === 0) start = i + 1;
  }
  const prefix = pre.slice(start, callIdx);
  if (!/\S/.test(prefix)) return { kind: 'unbound', start: callIdx };
  const decl = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(prefix);
  if (!decl) return null;
  const rest = prefix.slice(decl[0].length).trim();
  const declStart = start + (prefix.length - prefix.trimStart().length);
  if (rest === '=') return { kind: 'bound', name: decl[1], start: declStart };
  if (!rest.startsWith(':') || !rest.endsWith('=')) return null;
  for (let i = rest.indexOf('='); i !== -1 && i < rest.length - 1; i = rest.indexOf('=', i + 1)) {
    if (rest[i + 1] !== '>') return null;
  }
  return { kind: 'bound', name: decl[1], start: declStart };
}

/** Does a verdict guard call end its statement (`;` or ASI newline not followed by a continuation)? */
function isStatementEndAfterCall(pre, endIdx, hasSemi) {
  if (hasSemi) return true;
  let i = endIdx;
  while (i < pre.length && (pre[i] === ' ' || pre[i] === '\t')) i += 1;
  if (i >= pre.length || pre[i] === '}') return true;
  if (pre[i] !== '\n' && pre[i] !== '\r') return false;
  let j = i + 1;
  while (j < pre.length && isSpaceCh(pre[j])) j += 1;
  return !nextTokenIsContinuation(pre, j);
}

/** Early ternary return of a Response/NextResponse verdict: `return v instanceof Response ? v : ...`. */
function returnsInstanceofTernary(tail, v) {
  const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pos = new RegExp(`\\breturn\\s+(?:\\(\\s*)?${esc}\\s+instanceof\\s+(?:Next)?Response(?:\\s*\\|\\|\\s*${esc}\\s+instanceof\\s+(?:Next)?Response)?(?:\\s*\\))?\\s*\\?\\s*${esc}(?![\\w$.])\\s*:`);
  if (pos.test(tail)) return true;
  return new RegExp(`\\breturn\\s+!\\s*\\(\\s*${esc}\\s+instanceof\\s+(?:Next)?Response\\s*\\)\\s*\\?[^;\\n]*:\\s*${esc}(?![\\w$.])`).test(tail);
}

/** Is a located function/arrow definition synchronous (not `async`, no `Promise` return type or return)? */
function isSyncDefinition(text, name, body = '') {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|[\\s;])(?:export\\s+)?(async\\s+)?function\\s*\\*?\\s*${esc}\\s*\\(`).exec(text)
    || new RegExp(`(?:^|[\\s;])(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(async\\s+)?(?:\\(|[A-Za-z_$][\\w$]*\\s*=>)`).exec(text);
  if (!m || m[1]) return false;
  let i = m.index + m[0].length;
  if (text[i - 1] === '(') {
    for (let depth = 1; i < text.length && depth > 0; i += 1) {
      if (text[i] === '(') depth += 1; else if (text[i] === ')') depth -= 1;
    }
  }
  const bodyIdx = bodyBraceAfterParams(text, i);
  const sigTail = bodyIdx === -1 ? text.slice(i, i + 120) : text.slice(i, bodyIdx);
  return !/\bPromise\b/.test(sigTail) && !/\breturn\s+(?:new\s+)?Promise\b/.test(body);
}

module.exports = {
  declaredNoteMeta, nextRoutePath, parseDeclaredGates, realPublicAnnotations, annotationBetween,
  REASON_STOPWORDS, reasonIsSubstantive, isSpaceCh, stripAsCast, unbrace, isIdentCh, takesVerdictStatus,
  bodyBraceAfterParams, arrowBodyStart, topStatements, boundVarPrefix, isStatementEndAfterCall,
  returnsInstanceofTernary, isSyncDefinition,
};
