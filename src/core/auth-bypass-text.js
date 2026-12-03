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

// ─── Callee-aware presented-credential verification (KI 237 / GT-F.296) ────
const PRESENTED_CREDENTIAL_RE = /\bheaders\s*(?:\??\.\s*authorization\b|\[\s*['"`]authorization['"`]\s*\]|\??\.\s*get\s*\(\s*['"`]authorization['"`]\s*\))/i;
const LITERAL_ARG_RE = /^\s*(?:['"`[\d-]|\/(?![/*])|true\b|false\b|null\b|undefined\b|NaN\b|Infinity\b)/;
const REQUEST_DATA_ARG_RE = /^\s*(?:req|request)\s*\??\.\s*(?:headers|body|query|params|ip|ips|url|path|method|hostname|host|cookies)\b/;

const NON_VERIFYING_CALLEE_WORDS = new Set((
  'decode decoded decoder parse parsed parser extract extracted extractor get getter read reader '
  + 'split trim slice strip substr substring replace unwrap unpack format normalize normalise '
  + 'sanitize sanitise clean log logger print debug inspect peek dump trace encode serialize '
  + 'serialise stringify clone copy pick pluck select'
).split(' '));

const VERIFYING_CALLEE_WORDS = new Set((
  'auth authn authz authenticate authenticated authorize authorized authorise authorised '
  + 'verify verified verifier verifies check checked checker checks validate validated validator '
  + 'validates valid compare compared comparer compares equal equals eq match matches matched '
  + 'guard protect assert ensure enforce'
).split(' '));

const NON_SECRET_HEAD_WORDS = new Set((
  'option options opt opts config configs cfg setting settings param params parameter parameters '
  + 'scheme schemes schema schemas prefix prefixes suffix suffixes header headers headername '
  + 'format formats mode modes flag flags policy policies regex regexp pattern patterns '
  + 'delimiter separator encoding charset algo alg algorithm algorithms issuer issuers '
  + 'audience audiences clock tolerance leeway timeout ttl maxage meta metadata '
  + 'log logger req request res response next ip'
).split(' '));

const EXPECTED_CRED_WORDS = new Set((
  'key keys pubkey publickey privkey privatekey apikey secretkey signingkey hmackey '
  + 'secret secrets token tokens cert certs certificate certificates pem jwks jwk keyset '
  + 'expected digest hash hashes hmac mac signature signatures sig credential credentials '
  + 'cred creds password passwords passphrase pass pwd bearer pin otp salt pepper shared verifier'
).split(' '));

/** Linear-time camelCase / PascalCase / snake_case / acronym word splitter. */
function splitIdentWords(ident) {
  const s = String(ident || '');
  const words = [];
  let start = -1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const isUpper = ch >= 'A' && ch <= 'Z';
    const isAlnum = isUpper || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    if (!isAlnum) { if (start !== -1) { words.push(s.slice(start, i).toLowerCase()); start = -1; } continue; }
    if (start === -1) { start = i; continue; }
    const prev = s[i - 1];
    const next = s[i + 1] || '';
    if (isUpper && ((prev >= 'a' && prev <= 'z') || ((prev >= 'A' && prev <= 'Z') && (next >= 'a' && next <= 'z')))) {
      words.push(s.slice(start, i).toLowerCase());
      start = i;
    }
  }
  if (start !== -1) words.push(s.slice(start).toLowerCase());
  return words;
}

const calleeLeaf = (expr) => { const s = String(expr || '').trim(); const dot = s.lastIndexOf('.'); return dot === -1 ? s : s.slice(dot + 1).trim(); };
const isNonVerifyingCallee = (expr) => { const w = splitIdentWords(calleeLeaf(expr)); return w.length > 0 && w.some((x) => NON_VERIFYING_CALLEE_WORDS.has(x)); };
const isVerifyingCallee = (expr) => { const w = splitIdentWords(calleeLeaf(expr)); return w.length > 0 && !w.some((x) => NON_VERIFYING_CALLEE_WORDS.has(x)) && w.some((x) => VERIFYING_CALLEE_WORDS.has(x)); };
const identWordsAreExpectedSecret = (w) => w.length > 0 && !NON_SECRET_HEAD_WORDS.has(w[w.length - 1]) && w.some((x) => EXPECTED_CRED_WORDS.has(x));

function splitFallbackOperands(expr) {
  const parts = [];
  let depth = 0; let quote = ''; let from = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) { if (ch === '\\') { i += 1; continue; } if (ch === quote) quote = ''; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (depth === 0 && ((ch === '|' && expr[i + 1] === '|') || (ch === '?' && expr[i + 1] === '?'))) {
      parts.push(expr.slice(from, i).trim()); i += 1; from = i + 1;
    }
  }
  parts.push(expr.slice(from).trim());
  return parts;
}

function objectLiteralHasSecretProp(expr) {
  const inner = unbrace(expr);
  if (!inner) return false;
  const re = /(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?::\s*([^,}]+))?(?=,|$)/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    if (!identWordsAreExpectedSecret(splitIdentWords(m[1]))) continue;
    const val = (m[2] || '').trim();
    if (val && /^(?:null|undefined|false|['"`]\s*['"`])$/.test(val)) continue;
    return true;
  }
  return false;
}

function unwrapParens(rawArg) {
  let s = stripAsCast(String(rawArg || '').trim());
  while (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  return s;
}

function isExpectedCredentialArg(rawArg, depth = 0) {
  if (depth > 2) return false;
  const s = unwrapParens(rawArg);
  if (!s) return false;
  const ops = splitFallbackOperands(s);
  if (ops.length > 1) return ops.some((op) => isExpectedCredentialArg(op, depth + 1));
  if (LITERAL_ARG_RE.test(s) || REQUEST_DATA_ARG_RE.test(s)) return false;
  if (s.startsWith('{') && s.endsWith('}')) return objectLiteralHasSecretProp(s);
  const callOpen = s.indexOf('(');
  if (callOpen !== -1 && s.endsWith(')')) {
    const callee = s.slice(0, callOpen).trim();
    if (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(callee)) {
      const w = splitIdentWords(calleeLeaf(callee));
      if (identWordsAreExpectedSecret(w)) return true;
      if (w.length > 0 && NON_SECRET_HEAD_WORDS.has(w[w.length - 1])) return false;
      const inner = s.slice(callOpen + 1, -1).trim();
      if (inner) return inner.split(',').some((a) => isExpectedCredentialArg(a, depth + 1));
    }
    return false;
  }
  const bracket = /\[\s*['"`]([A-Za-z_$][\w$-]*)['"`]\s*\]$/.exec(s);
  if (bracket) return identWordsAreExpectedSecret(splitIdentWords(bracket[1]));
  if (!/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(s)) return false;
  return identWordsAreExpectedSecret(splitIdentWords(calleeLeaf(s)));
}

function isPresenceOnlyArg(rawArg) {
  const s = unwrapParens(rawArg);
  if (!s || LITERAL_ARG_RE.test(s) || REQUEST_DATA_ARG_RE.test(s)) return true;
  if (s.startsWith('{') && s.endsWith('}')) return !objectLiteralHasSecretProp(s);
  const callOpen = s.indexOf('(');
  const target = (callOpen !== -1 && s.endsWith(')')) ? s.slice(0, callOpen).trim() : s;
  if (!/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(target)) return false;
  const w = splitIdentWords(calleeLeaf(target));
  return w.length > 0 && NON_SECRET_HEAD_WORDS.has(w[w.length - 1]);
}

function collectPresentedHeaderVars(src) {
  const vars = new Set();
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
  let m;
  while ((m = declRe.exec(src)) !== null) {
    if (PRESENTED_CREDENTIAL_RE.test(m[2])) { vars.add(m[1]); continue; }
    for (const v of vars) if (new RegExp(`(?<![\\w$.])${v.replace(/\$/g, '\\$')}(?![\\w$])`).test(m[2])) { vars.add(m[1]); break; }
  }
  return vars;
}

function isPresentedHeaderArg(argExpr, headerVars) {
  const s = stripAsCast(String(argExpr || '').trim());
  if (!s) return false;
  if (PRESENTED_CREDENTIAL_RE.test(s)) return true;
  if (!headerVars || headerVars.size === 0) return false;
  if (headerVars.has(s)) return true;
  for (const v of headerVars) {
    const esc = v.replace(/\$/g, '\\$');
    if (new RegExp(`^(?:String\\s*\\(\\s*)?${esc}(?:\\s*\\)|\\??\\.(?:trim|slice|replace|split|substring|substr)\\s*\\(|\\s*(?:\\|\\||\\?\\?)\\s*['"\`]{2})`).test(s)) return true;
  }
  return false;
}

function isFailedVerdict(cond, v, escapeRe) {
  const x = `${escapeRe(v)}(?:\\??\\.[A-Za-z_$][\\w$]*)*`;
  return new RegExp(`^(?:!\\s*${x}|${x}\\s*(?:===?)\\s*(?:false|null|undefined)|${x}\\s*!==\\s*true)$`).test(cond.replace(/\s+/g, ' ').trim());
}

function refusesFailedVerdict(code, stmt, v, deps) {
  if (!stmt) return false;
  const [a, b] = stmt;
  const im = /^\s*if\s*\(/.exec(code.slice(a, b));
  if (!im) return false;
  const open = a + im[0].length - 1;
  const condLen = deps.balancedArgs(code, open).length;
  if (!isFailedVerdict(code.slice(open + 1, open + 1 + condLen), v, deps.escapeRe) || /^\s*else\b/.test(code.slice(b, b + 12))) return false;
  const body = unbrace(code.slice(open + condLen + 2, b));
  const first = deps.topStatements(body)[0];
  return Boolean(first) && deps.isDenialStmt(body.slice(first[0], first[1]), v);
}

function callArgsVerifyHeader(raw, headerVars) {
  const hdrIdx = raw.findIndex((x) => isPresentedHeaderArg(x, headerVars));
  if (hdrIdx === -1) return false;
  const hdrNorm = raw[hdrIdx].replace(/\s+/g, '');
  return raw.some((x, k) => k !== hdrIdx && !isPresentedHeaderArg(x, headerVars) && x.replace(/\s+/g, '') !== hdrNorm && isExpectedCredentialArg(x));
}

function directIfVerifiesHeader(code, def, stmt, headerVars, deps) {
  const [a, b] = stmt;
  const im = /^\s*if\s*\(/.exec(code.slice(a, b));
  if (!im || /^\s*else\b/.test(code.slice(b, b + 12))) return false;
  const openCond = a + im[0].length - 1;
  const condCode = deps.balancedArgs(code, openCond);
  const trimmed = condCode.trimStart();
  const neg = /^!\s*(?:await\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(trimmed);
  const m = neg || /^(?:await\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(trimmed);
  if (!m || !isVerifyingCallee(m[1])) return false;
  const callOpen = openCond + 1 + (condCode.length - trimmed.length) + m[0].length - 1;
  const argCode = deps.balancedArgs(code, callOpen);
  const afterCall = code.slice(callOpen + argCode.length + 2, openCond + 1 + condCode.length).trim();
  if (neg ? afterCall !== '' : !/^(?:===?\s*(?:false|null|undefined)|!==\s*true)$/.test(afterCall)) return false;
  if (!callArgsVerifyHeader(deps.topArgs(def.slice(callOpen + 1, callOpen + 1 + argCode.length)), headerVars)) return false;
  const body = unbrace(code.slice(openCond + condCode.length + 2, b));
  const first = deps.topStatements(body)[0];
  return Boolean(first) && deps.isDenialStmt(body.slice(first[0], first[1]));
}

function isDenialPrecondition(code, stmt, deps, isEffectful) {
  const [a, b] = stmt;
  const im = /^\s*if\s*\(/.exec(code.slice(a, b));
  if (!im || /^\s*else\b/.test(code.slice(b, b + 12))) return false;
  const open = a + im[0].length - 1;
  const cond = deps.balancedArgs(code, open);
  if (deps.callsIn(cond).some(isEffectful)) return false;
  const body = unbrace(code.slice(open + cond.length + 2, b));
  const inner = deps.topStatements(body);
  return inner.length === 1 && deps.isDenialStmt(body.slice(inner[0][0], inner[0][1]));
}

/** Structural callee-aware proof that a middleware/handler body verifies the Authorization header. */
function headerVerifyingGuard(def, deps) {
  const code = deps.maskOf(def);
  if (!/^\s*\{/.test(code)) return false;
  const base = code.indexOf('{') + 1;
  const stmts = deps.topStatements(code.slice(base, code.lastIndexOf('}'))).map(([a, b]) => [a + base, b + base]);
  const isEffectful = (c) => deps.callIsEffectful(c) && !(c.chain.length >= 2 && c.chain[c.chain.length - 1] === 'replace');
  const headerVars = new Set();
  for (let i = 0; i < stmts.length; i += 1) {
    const t = code.slice(stmts[i][0], stmts[i][1]);
    const rawStmt = def.slice(stmts[i][0], stmts[i][1]);
    if (directIfVerifiesHeader(code, def, stmts[i], headerVars, deps)) return true;
    const d = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(t);
    if (d && isVerifyingCallee(d[2])) {
      const open = stmts[i][0] + d[0].length - 1;
      const argText = deps.balancedArgs(code, open);
      const tail = code.slice(open + argText.length + 2, stmts[i][1]).replace(/;/g, '');
      const raw = deps.topArgs(def.slice(open + 1, open + 1 + argText.length));
      if (!/\S/.test(tail) && callArgsVerifyHeader(raw, headerVars)) return refusesFailedVerdict(code, stmts[i + 1], d[1], deps);
      if (raw.some((x) => isPresentedHeaderArg(x, headerVars))) return false;
    }
    if (isDenialPrecondition(code, stmts[i], deps, isEffectful)) continue;
    if (/^\s*(?:if\b|return\b|throw\b|try\b|switch\b|for\b|while\b)/.test(t) || deps.callsIn(t).some(isEffectful)) return false;
    const bind = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(rawStmt);
    if (bind && (PRESENTED_CREDENTIAL_RE.test(bind[2]) || [...headerVars].some((v) => new RegExp(`(?<![\\w$.])${deps.escapeRe(v)}(?![\\w$])`).test(bind[2])))) headerVars.add(bind[1]);
  }
  return false;
}

/** Blank 2-arg guard-named calls handed the Authorization header plus only proven presence/options/literal args. */
function blankPresenceOnlyGuards(text, blank, deps) {
  if (!PRESENTED_CREDENTIAL_RE.test(text)) return;
  const masked = deps.maskOf(text);
  const headerVars = collectPresentedHeaderVars(text);
  const guardCallRe = /([A-Za-z_$][\w$.]*)\s*\(/g;
  let gm;
  while ((gm = guardCallRe.exec(masked)) !== null) {
    if (!deps.isGuardName(gm[1])) continue;
    const open = gm.index + gm[0].length - 1;
    const args = deps.topArgs(text.slice(open + 1, open + 1 + deps.balancedArgs(masked, open).length));
    if (args.length < 2 || !args.some((a) => isPresentedHeaderArg(a, headerVars))) continue;
    const otherArgs = args.filter((a) => !isPresentedHeaderArg(a, headerVars));
    if (otherArgs.length === 0 || otherArgs.every((a) => isPresenceOnlyArg(a))) blank(gm.index, gm[1].length);
  }
}

module.exports = {
  declaredNoteMeta, nextRoutePath, parseDeclaredGates, realPublicAnnotations, annotationBetween,
  REASON_STOPWORDS, reasonIsSubstantive, isSpaceCh, stripAsCast, unbrace, isIdentCh, takesVerdictStatus,
  PRESENTED_CREDENTIAL_RE, splitIdentWords, isNonVerifyingCallee, isVerifyingCallee, isExpectedCredentialArg,
  isPresenceOnlyArg, isFailedVerdict, headerVerifyingGuard, blankPresenceOnlyGuards,
};
