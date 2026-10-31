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

const FAMILY = Object.freeze({ SECRET: 'secret', SECURITY: 'security', ALL: 'all' });

/**
 * Families. `modules` are registry names; `rules` are tested against the rule
 * identity (the check name without file and line) of the listed `ruleModules`.
 * `secret` and `security` are disjoint: `nosec` does not silence a secret
 * detector, `gitleaks:allow` does not silence an injection rule.
 */
const SECRET_RULE_RE = /^(?:aws access key|github token|slack token|stripe key|private key|jwt token|database connection string|api key|hardcoded secret|high-entropy)/i;
const FAMILIES = Object.freeze({
  [FAMILY.SECRET]: { modules: ['secrets', 'secretRotation'], ruleModules: ['security', 'shell', 'dockerfile'], rules: SECRET_RULE_RE },
  [FAMILY.SECURITY]: {
    modules: ['security', 'python', 'go', 'java', 'ruby', 'php', 'rust', 'csharp', 'kotlin', 'swift', 'dockerfile', 'ciSecurity',
      'shell', 'terraform', 'kubernetes', 'ssrf', 'authBypass', 'cookieSecurity', 'tlsSecurity', 'crossFileTaint', 'redos', 'webHeaders'],
    excludeRules: SECRET_RULE_RE,
  },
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
  'selfcheck-ignore': { re: new RegExp(`${WORD}selfcheck-ignore${END}(?:[ \\t]+([\\w.\\-/:]+))?`, 'i'), families: [FAMILY.SECRET, FAMILY.SECURITY], rules: true },
});

const UNMAPPED_MARKERS = Object.freeze(['host-ambient:', 'verdict-site:']);

const KEYWORDS = ['gitleaks', 'nosec', 'nosonar', 'nosemgrep', 'gluecron:allow', 'selfcheck-ignore'];

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9*]/g, '');

/** Cheap pre-filter: can this file hold a marker at all? */
function mayHoldMarker(text) {
  const low = String(text).toLowerCase();
  return KEYWORDS.some((k) => low.includes(k));
}

/** The comment-only text of line `i`, and whether the line has no code. */
function commentOf(raw, masked, i) {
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
  for (let c = 0; c < r.length; c += 1) {
    if (!inLit[c] || /\s/.test(r[c])) { text += ' '; continue; }
    text += literalKindAt(raw, masked, i, c) === 'comment' ? r[c] : ' ';
  }
  // A line holds code when the masked twin has anything but space left.
  const hasCode = /\S/.test(m.replace(/["'`]/g, ''));
  return { text, commentOnly: !hasCode && /\S/.test(text) };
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
  return { raw, masked: masked.length === raw.length ? masked : masked.map((l) => l.replace(/\r$/, '')) };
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
  let covered = 0;
  for (const ln of lines) {
    const hit = markerFor(ln - 1, check, families, source);
    if (hit) { covered += 1; used.add(hit); }
  }
  if (covered === 0) return { status: 'none' };
  if (covered < lines.length) return { status: 'none', partial: true, covered, total: lines.length, markers: [...used] };
  const markers = [...used];
  if (families.has(FAMILY.SECRET)) {
    const refusal = secretRefusal(check, opts);
    if (refusal) return { status: 'refused', markers, reason: refusal };
  }
  return { status: 'covered', markers, covered, total: lines.length };
}

function markerFor(idx, check, families, source) {
  for (const at of [idx, idx - 1]) {
    if (at < 0 || at >= source.raw.length) continue;
    const { text, commentOnly } = commentOf(source.raw, source.masked, at);
    if (at !== idx && !commentOnly) continue;
    for (const m of markersIn(text)) if (covers(m, check, families)) return m.id;
  }
  return null;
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
    if (verdict.status === 'none') continue;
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
 * The counts `summary.trust.foreignMarkers` carries, from every module's checks.
 * @param {Array<{checks:Array}>} results
 */
function summarize(results) {
  const out = { honoured: 0, notHonoured: 0, refused: 0, byMarker: {}, lineWide: 0 };
  for (const r of results || []) {
    for (const c of (r && r.checks) || []) {
      const fm = c && c.foreignMarker;
      if (!fm) continue;
      if (fm.status === 'refused') { out.refused += 1; continue; }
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
  mayHoldMarker, analyseFile, judge, markersIn, commentOf, familiesOf,
};
