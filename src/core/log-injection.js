'use strict';
/**
 * Log injection (CWE-117): a value the client sent, written to a plain-text
 * log unencoded. `console.log("bad login:", userName)` with `userName` from
 * `req.body` lets the client put a CR/LF in its name and forge whole log
 * lines ("…\nINFO admin logged in") — the forged lines are what an incident
 * responder reads.
 *
 * EVIDENCE, NOT KEYWORDS. Both ends must be in one function:
 *
 *   source  a name bound straight from the request — destructured from
 *           `req.body|query|params|headers|cookies` or assigned
 *           `= req.body.<field>` (also `request.`) — or that expression
 *           itself in the call;
 *   sink    a `console.log|info|warn|error|debug|trace(...)` argument that IS
 *           that value: a bare argument, a `+` operand, or a `${…}` hole.
 *
 * Not reported:
 *   - the value wrapped in any call (`JSON.stringify(name)` escapes CR/LF;
 *     `encode(name)`, `name.replace(...)` are the author's sanitising);
 *   - structured loggers (pino, winston JSON, bunyan): their fields are
 *     JSON-encoded, so a newline cannot start a new record. Only `console`
 *     writes the raw string;
 *   - a value the function validated first: `<RE>.test(name)`, or a
 *     validator CALL on it (`mongoose.isValidObjectId(id)`, `validator.isEmail(x)`,
 *     `Number(x)`, `parseInt(x)`, `ObjectId.isValid(x)`);
 *   - a name re-bound before the call.
 *
 * WHERE THE VALUE CAME FROM sets how hard the caller should block on it
 * (each finding carries `part`): `req.body` is a free-form client payload,
 * a username typed into a form — the NodeGoat case, an error. `query`,
 * `params`, `headers` and `cookies` are routing / paging / identification
 * values (`page`, `limit`, `:id`) that apps log for tracing all the time;
 * the same CWE, but a warning, not a failed build.
 *
 * Pure: text in, findings out. The caller (src/modules/log-pii.js) decides
 * scope — test, example and operator-CLI files are not application logs.
 */

const { maskSource } = require('./source-strip');
const { findFunctions } = require('./js-functions');
const { enclosingFn, lineOf } = require('./password-rules');

const REQ = '(?:req|request)';
const PART = '(?:body|query|params|headers|cookies)';
const DESTRUCTURE_RE = new RegExp(`\\b(?:const|let|var)\\s*\\{([^{}]*)\\}\\s*=\\s*${REQ}\\.(${PART})\\b(?!\\s*\\.)`, 'g');
const ASSIGN_RE = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${REQ}\\.(${PART})\\.([A-Za-z_$][\\w$]*)\\s*(?=[;,\\n)]|\\|\\||\\?\\?)`, 'g');
const CONSOLE_RE = /\bconsole\s*\.\s*(?:log|info|warn|error|debug|trace)\s*\(/g;
const DIRECT_RE = new RegExp(`(?:^|[+\\s(,]|\\$\\{\\s*)${REQ}\\.(${PART})\\.[A-Za-z_$][\\w$]*\\b(?!\\s*[.(\\[])`);

// A validator CALL on the name: `isValidObjectId(id)`, `mongoose.isValidObjectId(id)`,
// `validator.isEmail(x)`, `ObjectId.isValid(x)`, `Number(x)`, `parseInt(x)`.
const VALIDATOR_CALL = '(?:\\bis[A-Z]\\w*|\\bvalidator\\s*\\.\\s*\\w+|\\bObjectId\\s*\\.\\s*isValid|\\b(?:Number|parseInt|parseFloat|isNaN|isFinite))';

function esc(s) { return s.replace(/\$/g, '\\$'); }

/** Top-level comma split of a masked argument list starting after `(`. */
function argsAt(masked, open) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = open; i < masked.length; i += 1) {
    const c = masked[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) { out.push(cur); return out; }
      depth -= 1;
    } else if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  return null;
}

/** Does masked argument `arg` carry `name` raw (bare, `+` operand, `${}` hole)? */
function carriesRaw(arg, name) {
  const n = esc(name);
  // Any wrapping call: `f(name)` — the name sits inside parentheses that
  // follow an identifier. Remove such call spans before testing.
  let flat = arg;
  for (let k = 0; k < 5; k += 1) {
    const next = flat.replace(/[\w$.]+\s*\([^()]*\)/g, ' CALL ');
    if (next === flat) break;
    flat = next;
  }
  const bare = new RegExp(`^\\s*${n}\\s*$`);
  const plus = new RegExp(`(?:\\+\\s*${n}\\b(?!\\s*[.(\\[])|(?:^|[^.\\w$])${n}\\s*\\+)`);
  const hole = new RegExp(`\\$\\{\\s*${n}\\s*\\}`);
  return bare.test(flat) || plus.test(flat) || hole.test(flat);
}

/**
 * The request-derived names in `masked`: destructured from, or assigned out of,
 * `req.body|query|params|headers|cookies`, each with its enclosing function.
 * The one source definition for log-injection and delimiter-injection (Doctrine 4).
 * @returns {Array<{name: string, at: number, fn: object, part: string}>}
 */
function requestSources(masked, fns) {
  const sources = [];
  let m;
  DESTRUCTURE_RE.lastIndex = 0;
  while ((m = DESTRUCTURE_RE.exec(masked)) !== null) {
    const fn = enclosingFn(fns, m.index);
    if (!fn) continue;
    for (const part of m[1].split(',')) {
      // `{ a }`, `{ a: b }` (b is the local), `{ a = 1 }`
      const p = part.replace(/=.*$/s, '').trim();
      const local = (p.includes(':') ? p.split(':')[1] : p).trim();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) sources.push({ name: local, at: m.index + m[0].length, fn, part: m[2] });
    }
  }
  ASSIGN_RE.lastIndex = 0;
  while ((m = ASSIGN_RE.exec(masked)) !== null) {
    const fn = enclosingFn(fns, m.index);
    if (fn) sources.push({ name: m[1], at: m.index + m[0].length, fn, part: m[2] });
  }
  return sources;
}

/** Was source `s` re-bound or validated in `between` (the text from the source to the sink)? */
function neutralisedBetween(between, name) {
  const n = esc(name);
  return new RegExp(`(?:^|[^.\\w$])${n}\\s*=(?!=)`).test(between) // re-bound
    || new RegExp(`\\.\\s*test\\s*\\(\\s*${n}\\s*\\)`).test(between) // validated
    || new RegExp(`${VALIDATOR_CALL}\\s*\\(\\s*${n}\\s*[,)]`).test(between); // validated by a call
}

/**
 * Every console call in `raw` that logs a request value unencoded.
 * @param {string} raw
 * @returns {Array<{line: number, name: string, part: string, message: string, fix: string}>}
 */
function findLogInjection(raw) {
  const text = String(raw);
  if (!/\bconsole\b/.test(text) || !new RegExp(`\\b${REQ}\\.${PART}\\b`).test(text)) return [];
  const masked = maskSource(text);
  const fns = findFunctions(masked);
  const sources = requestSources(masked, fns);
  let m;

  const out = [];
  const seen = new Set();
  CONSOLE_RE.lastIndex = 0;
  while ((m = CONSOLE_RE.exec(masked)) !== null) {
    const args = argsAt(masked, m.index + m[0].length);
    if (!args) continue;
    const line = lineOf(text, m.index);
    if (seen.has(line)) continue;
    let hit = null;
    let part = null;
    for (const a of args) {
      const d = DIRECT_RE.exec(a.replace(/[\w$.]+\s*\([^()]*\)/g, ' CALL '));
      if (d) { hit = 'the request field'; part = d[1]; break; }
    }
    for (const s of sources) {
      if (hit) break;
      if (m.index < s.at || m.index > s.fn.bodyEnd) continue;
      if (neutralisedBetween(masked.slice(s.at, m.index), s.name)) continue;
      if (args.some((a) => carriesRaw(a, s.name))) { hit = `\`${s.name}\``; part = s.part; }
    }
    if (!hit) continue;
    seen.add(line);
    out.push({
      line,
      name: hit,
      part,
      message: `${hit} comes from the request and is written to the log unencoded — a CR/LF in it forges log lines (CWE-117 log injection)`,
      fix: 'Encode before logging: strip or escape CR/LF (`String(v).replace(/[\\r\\n]/g, " ")`), or log it as a JSON field (`JSON.stringify(v)`, or a structured logger such as pino).',
    });
  }
  return out;
}

module.exports = { findLogInjection, carriesRaw, requestSources, neutralisedBetween, argsAt, DIRECT_RE };
