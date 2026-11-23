'use strict';
/**
 * FOREIGN SUPPRESSION MARKERS: the inline "this line is reviewed" comments
 * teams already have from other tools, honoured as a second spelling of the
 * ignore line (src/core/ignore-file.js re-exports this table; Doctrine #4).
 *
 * A line marker is reviewed on the line it exempts and moves with it. A path
 * glob exempts whatever lands there, real keys included. That is why these are
 * honoured line-locally and never as a glob.
 *
 * THE ONE TABLE: MARKERS maps a marker to a rule FAMILY (or, for the markers
 * that name a rule, to that rule). FAMILIES maps a family to the modules and
 * rule shapes it contains. Nothing else in the codebase knows either.
 *
 * Rules of the road:
 *   - A marker counts only in COMMENT text. The comment text of a line is read
 *     with the shared masker (source-strip `maskSource`, `literalKindAt`), so a
 *     marker inside a string literal, a regex or a key's own value is nothing
 *     (Doctrine #5: tokens, not substrings).
 *   - It applies to the finding's own line, or to the line directly above when
 *     that line is a comment and nothing else.
 *   - Only a TRUSTED scan honours it (trust-context). An untrusted scan counts
 *     what it did not honour and says so.
 *   - A secret finding whose value is a high-confidence provider token is never
 *     suppressed by a marker. The classification is the secrets module's own
 *     VENDOR_SHAPED_TYPES; when it cannot be read, a secret is NOT suppressed
 *     (fail closed, said out loud), never guessed at.
 *   - `NOSONAR` is line-wide: Sonar's semantics, every family, disclosed as so.
 *
 * UNMAPPED (recognised nowhere, honoured nowhere): `host-ambient:` and
 * `verdict-site:` name estate-selfcheck concepts with no GateTest rule family.
 *
 * Pure: no I/O. The runner supplies source text.
 */

const { ruleIdentity } = require('./rule-identity');
const { maskSource, literalKindAt } = require('./source-strip');

const FAMILY = Object.freeze({ SECRET: 'secret', SECURITY: 'security', REDOS: 'redos', ALL: 'all' });

/**
 * Families. `modules` are registry names; `rules` are tested against the rule
 * identity (the check name without file and line) of the listed `ruleModules`.
 * `secret` and `security` are disjoint: `nosec` does not silence a secret
 * detector, `gitleaks:allow` does not silence an injection rule.
 */
const SECRET_RULE_RE = /^(?:aws access key|github token|slack token|stripe key|private key|jwt token|database connection string|api key|hardcoded secret|high-entropy|secrets?(?![a-z]))/i;
const FAMILIES = Object.freeze({
  [FAMILY.SECRET]: { modules: ['secrets', 'secretRotation'], ruleModules: ['security', 'shell', 'dockerfile'], rules: SECRET_RULE_RE },
  [FAMILY.SECURITY]: {
    modules: ['security', 'python', 'go', 'java', 'ruby', 'php', 'rust', 'csharp', 'kotlin', 'swift', 'dockerfile', 'ciSecurity',
      'shell', 'terraform', 'kubernetes', 'ssrf', 'authBypass', 'cookieSecurity', 'tlsSecurity', 'crossFileTaint', 'redos', 'webHeaders'],
    excludeRules: SECRET_RULE_RE,
  },
  // `redos-ok` is this tool's own marker for the one module whose findings are about a regex's cost.
  [FAMILY.REDOS]: { modules: ['redos'] },
});

const WORD = '(?<![\\w-])';
const END = '(?![\\w-])';
const RULE_LIST = '(?::\\s*([\\w.\\-/:]+(?:\\s*,\\s*[\\w.\\-/:]+)*))?';

/**
 * marker id -> { re, families, rules }. `families` is what a bare marker
 * covers; a marker that captures a rule id (`rules: true`) covers exactly that
 * rule (and, for nosemgrep and selfcheck-ignore, nothing else) when one is
 * named. `selfcheck-ignore` bare covers the two families the estate selfcheck
 * judges, secret and security.
 */
const MARKERS = Object.freeze({
  'gitleaks:allow': { re: new RegExp(`${WORD}gitleaks:allow${END}`, 'i'), families: [FAMILY.SECRET] },
  'nosec': { re: new RegExp(`${WORD}nosec${END}`, 'i'), families: [FAMILY.SECURITY] },
  'NOSONAR': { re: new RegExp(`${WORD}NOSONAR${END}`), families: [FAMILY.ALL], lineWide: true },
  'nosemgrep': { re: new RegExp(`${WORD}nosemgrep${END}${RULE_LIST}`, 'i'), families: [FAMILY.SECURITY], rules: true },
  'gluecron:allow-secret': { re: new RegExp(`${WORD}gluecron:allow-secret${END}`, 'i'), families: [FAMILY.SECRET] },
  'gluecron:allow-static-scan': { re: new RegExp(`${WORD}gluecron:allow-static-scan${END}`, 'i'), families: [FAMILY.SECURITY] },
  'redos-ok': { re: new RegExp(`${WORD}redos-ok${END}`), families: [FAMILY.REDOS] },
  'selfcheck-ignore': { re: new RegExp(`${WORD}selfcheck-ignore${END}(?:[ \\t]+([\\w.\\-/:]+))?`, 'i'), families: [FAMILY.SECRET, FAMILY.SECURITY], rules: true },
});

const UNMAPPED_MARKERS = Object.freeze(['host-ambient:', 'verdict-site:']);

const KEYWORDS = ['gitleaks', 'nosec', 'nosonar', 'nosemgrep', 'gluecron:allow', 'selfcheck-ignore', 'redos-ok'];

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9*]/g, '');

/** Cheap pre-filter: can this file hold a marker at all? */
function mayHoldMarker(text) {
  const low = String(text).toLowerCase();
  return KEYWORDS.some((k) => low.includes(k));
}

const JSX_EXT_RE = /\.(?:jsx|tsx|js|mjs|cjs)$/i;
// What may precede the `<` that opens a JSX element (never an identifier or a
// closing bracket: that `<` is a comparison or a generic).
const JSX_START_PREV = new Set(['', '(', '=', ',', '?', ':', '&', '|', '{', '}', ';', '>', '[']);

/**
 * Advance a JSX state over `s[0..stop)` of one masked line. `st` is
 * `{depth, open, prev}`: element depth, whether inside an opening or closing
 * tag, and the last non-space character seen. Strings and comments are already
 * blank in the masked text. Approximate by design: when unsure it reports
 * "inside JSX", and a marker there is not honoured (fail closed).
 */
function scanJsx(s, st, stop) {
  for (let i = 0; i < stop; i += 1) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '<' && !st.open) {
      if (next === '/' && st.depth > 0) { st.depth -= 1; st.open = 'close'; i += 1; st.prev = '/'; continue; }
      const startsJsx = JSX_START_PREV.has(st.prev) || /(?:^|[^\w$])return\s*$/.test(s.slice(0, i));
      if (startsJsx && next === '>') { st.depth += 1; i += 1; st.prev = '>'; continue; }
      if (startsJsx && /[A-Za-z]/.test(next || '')) { st.open = 'open'; st.prev = '<'; continue; }
    } else if (st.open && c === '/' && next === '>') {
      st.open = null; i += 1; st.prev = '>'; continue;
    } else if (st.open && c === '>' && s[i - 1] !== '=') {
      if (st.open === 'open') st.depth += 1;
      st.open = null;
    }
    if (!/\s/.test(c)) st.prev = c;
  }
  return st;
}

/** JSX state at the start of every line of a masked file. */
function jsxLineStates(masked) {
  const st = { depth: 0, open: null, prev: '' };
  return masked.map((line) => { const at = { ...st }; scanJsx(line, st, line.length); return at; });
}

/** Is column `col` of line `i` inside a JSX element (or its tag)? */
function inJsx(source, i, col) {
  if (!source.jsx) return false;
  const st = scanJsx((source.masked[i] || ''), { ...source.jsx[i] }, col);
  return st.depth > 0 || Boolean(st.open);
}

/**
 * The comment-only text of line `i`, whether the line has no code, and the text
 * of any `//` or block comment that sits in JSX text (not a comment there).
 * Only a block comment written as a JSX expression (braces around a slash-star
 * comment) counts as a comment inside a JSX element.
 */
function commentOf(source, i) {
  const { raw, masked } = source;
  const r = raw[i] || '';
  const m = masked[i] || '';
  const inLit = [];
  for (let c = 0; c < r.length; c += 1) inLit.push(m[c] !== r[c]);
  // Whitespace between two literal characters belongs to the literal.
  for (let c = 1; c < r.length - 1; c += 1) {
    if (!inLit[c] && /\s/.test(r[c]) && inLit[c - 1]) {
      let k = c; while (k < r.length && !inLit[k] && /\s/.test(r[k])) k += 1;
      if (k < r.length && inLit[k]) for (let j = c; j < k; j += 1) inLit[j] = true;
    }
  }
  let text = '';
  let jsxText = '';
  let c = 0;
  while (c < r.length) {
    if (!inLit[c]) { text += ' '; jsxText += ' '; c += 1; continue; }
    let e = c; while (e < r.length && inLit[e]) e += 1;
    const isComment = literalKindAt(raw, masked, i, c) === 'comment';
    const run = r.slice(c, e);
    const realInJsx = /^\/\*/.test(run) && /\{\s*$/.test(m.slice(0, c)) && /^\s*\}/.test(m.slice(e));
    const jsx = isComment && inJsx(source, i, c) && !realInJsx;
    text += isComment && !jsx ? run : ' '.repeat(run.length);
    jsxText += jsx ? run : ' '.repeat(run.length);
    c = e;
  }
  // A line holds code when the masked twin has anything but space left.
  // A line that is only a JSX expression comment (braces around a comment) holds none.
  const hasCode = !/^\s*\{\s*\}\s*$/.test(m) && /\S/.test(m.replace(/["'`]/g, ''));
  return { text, jsxText, commentOnly: !hasCode && /\S/.test(text) };
}

/** Markers found in a comment text: [{id, ruleIds[]}]. */
function markersIn(commentText) {
  const found = [];
  for (const [id, def] of Object.entries(MARKERS)) {
    const m = def.re.exec(commentText);
    if (!m) continue;
    const named = def.rules && m[1] ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    found.push({ id, ruleIds: named });
  }
  return found;
}

/** Which families does this finding belong to? (module, name, file) -> Set */
function familiesOf(check) {
  const out = new Set();
  const mod = check.module;
  const rule = ruleIdentity(check).replace(/^[^:]*:/, '');
  const sec = FAMILIES[FAMILY.SECRET];
  if (sec.modules.includes(mod) || (sec.ruleModules.includes(mod) && sec.rules.test(rule))) out.add(FAMILY.SECRET);
  const st = FAMILIES[FAMILY.SECURITY];
  if (st.modules.includes(mod) && !(sec.ruleModules.includes(mod) && st.excludeRules.test(rule))) out.add(FAMILY.SECURITY);
  if (FAMILIES[FAMILY.REDOS].modules.includes(mod)) out.add(FAMILY.REDOS);
  return out;
}

/** Does marker `m` cover this check? */
function covers(m, check, families) {
  const def = MARKERS[m.id];
  const identity = ruleIdentity(check);
  if (m.ruleIds.length > 0) {
    const mine = new Set([norm(identity), norm(identity.replace(/^[^:]*:/, '')), norm(identity.split(':')[1])]);
    return m.ruleIds.some((id) => {
      const last = id.split(/[./]/).pop();
      return mine.has(norm(id)) || mine.has(norm(last));
    });
  }
  if (def.families.includes(FAMILY.ALL)) return true;
  return def.families.some((f) => families.has(f));
}

/**
 * The lines a check speaks about: per-line `details`, else its own `line`.
 * @returns {number[]}
 */
function linesOf(check) {
  const set = new Set();
  if (Array.isArray(check.details)) {
    for (const d of check.details) if (d && Number.isInteger(d.line) && d.line > 0) set.add(d.line);
  }
  if (set.size === 0 && Number.isInteger(check.line) && check.line > 0) set.add(check.line);
  return [...set];
}

/**
 * A reader of one file, built once: raw lines, masked lines.
 * @param {string} text @param {string} file
 */
function analyseFile(text, file) {
  const raw = String(text).split(/\r?\n/);
  const masked = maskSource(String(text), file).split('\n');
  const lines = masked.length === raw.length ? masked : masked.map((l) => l.replace(/\r$/, ''));
  return { raw, masked: lines, jsx: JSX_EXT_RE.test(String(file)) ? jsxLineStates(lines) : null };
}

/** Default classifier: the secrets module's own vendor-shaped list, or null. */
function defaultLiveClassifier() {
  try {
    const set = require('../modules/secrets').VENDOR_SHAPED_TYPES;
    return set instanceof Set ? (type) => set.has(type) : null;
  } catch { return null; } // error-ok: an unreadable classifier is reported by the caller as "not checked", never as "none are live"
}

/**
 * Judge one failed check.
 *
 * @param {{module:string, name:string, file?:string, line?:number, details?:Array}} check
 * @param {{raw:string[], masked:string[]}|null} source  analyseFile result, null when unreadable
 * @param {{classifier?: ((type:string)=>boolean)|null}} [opts]
 * @returns {{status:'none'|'covered'|'refused', markers?:string[], reason?:string, covered?:number, total?:number}}
 */
function judge(check, source, opts) {
  const lines = linesOf(check);
  if (!source || lines.length === 0) return { status: 'none' };
  const families = familiesOf(check);
  const used = new Set();
  const misses = [];
  let covered = 0;
  for (const ln of lines) {
    const r = markerFor(ln - 1, check, families, source);
    if (r.hit) { covered += 1; used.add(r.hit); } else if (r.miss) misses.push(r.miss);
  }
  const markers = [...used];
  if (covered === 0) {
    return misses.length ? { status: 'none', ineffective: misses[0].reason, markers: [misses[0].id] } : { status: 'none' };
  }
  if (covered < lines.length) {
    return { status: 'none', ineffective: `the marker covers ${covered} of ${lines.length} lines this finding names`, markers };
  }
  if (families.has(FAMILY.SECRET)) {
    const refusal = secretRefusal(check, opts);
    if (refusal) return { status: 'refused', markers, reason: refusal };
  }
  return { status: 'covered', markers, covered, total: lines.length };
}

/** {hit: markerId} when a marker covers the line, {miss: {id, reason}} when one is present but does not, else {}. */
function markerFor(idx, check, families, source) {
  let miss = null;
  for (const at of [idx, idx - 1]) {
    if (at < 0 || at >= source.raw.length) continue;
    const { text, jsxText, commentOnly } = commentOf(source, at);
    if (at !== idx && !commentOnly) continue;
    for (const m of markersIn(text)) {
      if (covers(m, check, families)) return { hit: m.id };
      if (!miss) miss = { id: m.id, reason: m.ruleIds.length ? `${m.id} names a different rule` : `${m.id} does not cover this rule family` };
    }
    const j = markersIn(jsxText)[0];
    if (j && !miss) miss = { id: j.id, reason: `${j.id} sits in JSX text, which is not a comment` };
  }
  return miss ? { miss } : {};
}

const REFUSED_LIVE = 'suppression refused: high-confidence live credential';
const REFUSED_UNCLASSIFIED = 'suppression refused: credential type not classified, so it cannot be ruled out as a live credential (not checked)';

function secretRefusal(check, opts) {
  const classify = opts && 'classifier' in opts ? opts.classifier : defaultLiveClassifier();
  if (typeof classify !== 'function') return REFUSED_UNCLASSIFIED;
  const types = (Array.isArray(check.details) ? check.details : []).map((d) => d && d.type).filter((t) => typeof t === 'string');
  if (types.length === 0) return REFUSED_UNCLASSIFIED;
  return types.some((t) => classify(t)) ? REFUSED_LIVE : null;
}

const REASON = 'foreign-marker';

/**
 * Apply the markers to one module's result, in place.
 *   trusted    a covered check is suppressed (`suppressReason: 'foreign-marker'`);
 *   untrusted  nothing is suppressed; a would-be-covered check says so on
 *              `check.foreignMarker`;
 *   either     a refusal (live credential) leaves the check blocking and says why.
 * @param {{module:string, checks:Array}} result
 * @param {{read:(file:string)=>string|null, trusted:boolean, classifier?:Function|null}} ctx
 */
function applyToResult(result, ctx) {
  if (!result || !Array.isArray(result.checks)) return;
  const files = new Map();
  const sourceOf = (file) => {
    if (!files.has(file)) {
      const text = ctx.read(file);
      files.set(file, typeof text === 'string' && mayHoldMarker(text) ? analyseFile(text, file) : null);
    }
    return files.get(file);
  };
  for (const check of result.checks) {
    if (check.passed || check.suppressed) continue;
    const file = check.file || check.filePath;
    if (!file) continue;
    const verdict = judge({ ...check, module: result.module }, sourceOf(file), ctx.classifier === undefined ? undefined : { classifier: ctx.classifier });
    if (verdict.status === 'none') {
      if (verdict.ineffective) check.foreignMarker = { status: 'ineffective', markers: verdict.markers, reason: `not suppressed: ${verdict.ineffective}` };
      continue;
    }
    if (verdict.status === 'refused') {
      check.foreignMarker = { status: 'refused', markers: verdict.markers, reason: verdict.reason };
    } else if (ctx.trusted) {
      check.foreignMarker = { status: 'honoured', markers: verdict.markers };
      check.suppressed = true;
      check.suppressReason = REASON;
      check.suppressKind = 'foreignMarker';
    } else {
      check.foreignMarker = { status: 'not-honoured', markers: verdict.markers };
    }
  }
}

/**
 * Which finding a refused suppression was about: identity and place, never the value
 * (the check's `evidence` and `details[].match` are not read; only the credential TYPE is named).
 */
function refusedEntry(result, check, fm) {
  const lines = linesOf(check);
  const types = [...new Set((Array.isArray(check.details) ? check.details : []).map((d) => d && d.type).filter((t) => typeof t === 'string'))];
  return {
    ruleId: ruleIdentity({ ...check, module: result.module }),
    module: result.module,
    file: check.file || check.filePath || null,
    line: lines.length ? Math.min(...lines) : null,
    findingId: `${result.module}:${check.name}`,
    suppressedBy: Array.isArray(fm.markers) ? [...fm.markers] : [],
    reason: fm.reason || null,
    credentialTypes: types,
    severity: check.severity || null,
  };
}

/**
 * The counts `summary.trust.foreignMarkers` carries, from every module's checks.
 * @param {Array<{checks:Array}>} results
 */
function summarize(results) {
  const out = { honoured: 0, notHonoured: 0, refused: 0, ineffective: 0, byMarker: {}, lineWide: 0, refusedSuppressions: [] };
  for (const r of results || []) {
    for (const c of (r && r.checks) || []) {
      const fm = c && c.foreignMarker;
      if (!fm) continue;
      if (fm.status === 'refused') { out.refused += 1; out.refusedSuppressions.push(refusedEntry(r, c, fm)); continue; }
      if (fm.status === 'ineffective') { out.ineffective += 1; continue; }
      if (fm.status === 'not-honoured') { out.notHonoured += 1; continue; }
      out.honoured += 1;
      for (const m of fm.markers) out.byMarker[m] = (out.byMarker[m] || 0) + 1;
      if (fm.markers.some((m) => MARKERS[m] && MARKERS[m].lineWide)) out.lineWide += 1;
    }
  }
  return out;
}

module.exports = {
  REASON, applyToResult, summarize,
  FAMILY, FAMILIES, MARKERS, UNMAPPED_MARKERS, REFUSED_LIVE, REFUSED_UNCLASSIFIED,
  mayHoldMarker, analyseFile, judge, markersIn, commentOf, familiesOf, defaultLiveClassifier,
};
