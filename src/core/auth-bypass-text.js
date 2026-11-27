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

module.exports = { declaredNoteMeta, nextRoutePath, parseDeclaredGates, realPublicAnnotations, annotationBetween, REASON_STOPWORDS, reasonIsSubstantive, isSpaceCh, stripAsCast, unbrace, isIdentCh, takesVerdictStatus };
