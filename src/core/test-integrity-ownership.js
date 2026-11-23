'use strict';
/**
 * Test ownership for the test-integrity rules: WHICH test a removed assertion was in, whether that test
 * was removed whole or carried on under a new title, and whether an added assertion really takes the
 * removed one's place. git's alignment of a diff is not evidence of any of this: it pairs a removed
 * test's lines with an unrelated neighbour's and splits one test's edit into several change runs
 * (website/e2e/admin-tokens.spec.ts on design/admin-matte-shell, 2026-11-16: 14 false errors).
 *
 * The evidence used instead, each piece read from the diff itself:
 *   - the test an old-side line belongs to: the nearest shallower opener above it;
 *   - whole removal: test-count-drop's verdict (title gone, no retitle partner); a retitle partner must carry
 *     on at least half of the old body's tokens;
 *   - a replacement: an ADDED assertion in the paired test on the same subject (the first argument), of equal
 *     strength, each used once. A far replacement is stricter than one in the same change run: the same
 *     matcher with a real argument, or an exact-value matcher. Bare `expect(x)`, a self-comparison and a
 *     negated weak form never count;
 *   - a removed test's neighbour (the added test git put in its place) that still asserts on the removed
 *     assertion's subject must do so at equal strength; when it does not mention the subject, the subject
 *     went with the test (test-count-drop reports it);
 *   - the asserted behaviour's own source deleted in the same diff, for a test removed whole only: a specific
 *     string literal of the removed assertion that is in the code of a deleted source file AND gone from the
 *     working tree (never a literal anywhere in the test body, never one still used by other code).
 *
 * It needs the rule file's primitives (its regexes and isAssertion / isWeak); `configure` hands them over once at load, so this module never imports the rule file back.
 */
const { changeRun, tokensOf } = require('./test-integrity-lang');
const { literalKindAt } = require('./source-strip');

const RETITLE_CONTINUITY = 0.5;
const SPECIFIC_LITERAL = 8;
const BARE_WORD_RE = /^[A-Za-z]+$|^\d+$/;
const SUITE_OPENER_RE = /(?<![\w$])(?:describe|suite|context)(?![\w$])/;
// Matchers whose argument IS the strength: a looser number is a weaker claim, so far replacement needs the same one.
const BOUND_MATCHER_RE = /^(?:\.not)?\.(?:toBeGreaterThan(?:OrEqual)?|toBeLessThan(?:OrEqual)?|toBeCloseTo|toHaveLength|toBeInstanceOf|toContain|toHaveProperty)$/;
const EXACT_MATCHER_RE = /^\.(?:toBe|toEqual|toStrictEqual)$|^assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual)$/;
// `not.toBe(undefined)`, `not.toBeFalsy()`, `not.toBeNull()`: a negation that proves almost nothing.
const NEGATED_VALUE_RE = /^\.not\.(?:toBe|toEqual|toStrictEqual)$/;
const NEGATED_WEAK_RE = /^\.not\.(?:toBeUndefined|toBeNull|toBeFalsy|toBeNaN)$/;
const ALWAYS_TRUE_REGEX_RE = /^\/(?:\.|\.\*|\.\+|\^|\$|\[\\s\\S\]\*|\[\^]\*)\/[a-z]*$/;
// A string literal as the masked line shows it: delimiters kept, content blanked (so a quote inside a string never pairs wrong).
const MASKED_LITERAL_RE = /(["'`]) {6,}\1/g;

const K = {};

const squash = (s) => s.replace(/\s+/g, '');

/** Index of the `)` that closes the call whose `(` sits just before `from`, in masked code; -1 if it is not on this line. */
function closeOf(code, from) {
  let depth = 0;
  for (let k = from; k < code.length; k += 1) {
    if ('([{'.includes(code[k])) depth += 1;
    else if (')]}'.includes(code[k])) { if (depth === 0) return k; depth -= 1; }
  }
  return -1;
}

/** Index of the first top-level `,` in code[from, to), or -1. */
function commaOf(code, from, to) {
  let depth = 0;
  for (let k = from; k < to; k += 1) {
    if ('([{'.includes(code[k])) depth += 1;
    else if (')]}'.includes(code[k])) depth -= 1;
    else if (code[k] === ',' && depth === 0) return k;
  }
  return -1;
}

const isSuiteOpener = (p, k) => p.lang === 'js' && SUITE_OPENER_RE.test(p.code[k]);
const isAssertion = (p, i) => K.isAssertion(p, i);
const isWeak = (p, i) => K.isWeak(p, i);

/** What an assertion line asserts: { subject, chain, arg } (first argument, matcher chain, matcher argument), or null (not JS/TS, or not readable on one line). */
function parts(p, i) {
  if (p.lang !== 'js') return null;
  const code = p.code[i];
  const m = K.ASSERTION_RE.js.exec(code);
  if (!m || !/^(?:expect|assert)/.test(m[0])) return null;
  const open = m.index + m[0].length;
  const close = closeOf(code, open);
  if (close < 0) return null;
  const comma = commaOf(code, open, close);
  const raw = (a, b) => squash(p.raw[i].slice(a, b));
  if (m[0].startsWith('expect')) {
    const tail = /^\s*((?:\.\s*\w+)+)\s*\(/.exec(code.slice(close + 1));
    const argFrom = close + 1 + (tail ? tail[0].length : 0);
    const argTo = tail ? closeOf(code, argFrom) : -1;
    return { subject: raw(open, comma < 0 ? close : comma), chain: tail ? squash(tail[1]) : '', arg: argTo < 0 ? '' : raw(argFrom, argTo) };
  }
  return { subject: raw(open, comma < 0 ? close : comma), chain: squash(m[0].replace(/\($/, '')), arg: comma < 0 ? '' : raw(comma + 1, close) };
}

/** The opener of the old-side test line i belongs to: the nearest SHALLOWER opener above it, by indentation. null when the hunk does not show it, a suite comes first, or the language marks a test off its own line. */
function enclosingOldTest(p, i) {
  let depth = p.indent(i);
  for (let k = i - 1; k >= 0; k -= 1) {
    if (p.sign[k] === '+' || !p.code[k].trim() || p.indent(k) >= depth) continue;
    depth = p.indent(k);
    if (K.TEST_OPENER_RE[p.lang].test(p.code[k])) return isSuiteOpener(p, k) ? null : k;
  }
  return null;
}

/** Fallback when no shallower opener is shown: the last removed opener earlier in the same change run. */
function openerInRun(p, i) {
  let opener = null;
  const [start] = changeRun(p, i);
  for (let k = start; k < i; k += 1) if (p.sign[k] === '-' && K.TEST_OPENER_RE[p.lang].test(p.code[k])) opener = k;
  return opener;
}

/** The new side's last line of the test whose opener is `from`. */
function newTestEnd(p, from) {
  const base = p.indent(from);
  let end = from;
  for (let k = from + 1; k < p.size; k += 1) {
    if (p.sign[k] === '-' || !p.code[k].trim()) continue;
    if (p.indent(k) <= base) break;
    end = k;
  }
  return end;
}

/** The old side's last line of the test whose opener is `from` (removed and context lines; added lines are not there). */
function oldTestEnd(p, from) {
  const base = p.indent(from);
  let end = from;
  for (let k = from + 1; k < p.size; k += 1) {
    if (p.sign[k] === '+' || !p.code[k].trim()) continue;
    if (p.indent(k) <= base) break;
    end = k;
  }
  return end;
}

const bodyTokens = (p, from, skip) => {
  const out = [];
  const base = p.indent(from);
  for (let k = from; k < p.size; k += 1) {
    if (p.sign[k] === skip) continue;
    if (k > from && p.code[k].trim() && p.indent(k) <= base) break;
    out.push(...tokensOf(p.raw[k]));
  }
  return out;
};

/** Does the added test at `added` carry on the removed test at `removed`: at least half of its tokens, counted with multiplicity, survive? Suites and Rust keep the adjacency rule. */
function carriesOn(p, removed, added) {
  if (p.lang === 'rs' || isSuiteOpener(p, removed)) return true;
  const before = bodyTokens(p, removed, '+');
  const left = new Map();
  for (const t of bodyTokens(p, added, '-')) left.set(t, (left.get(t) || 0) + 1);
  let kept = 0;
  for (const t of before) if ((left.get(t) || 0) > 0) { left.set(t, left.get(t) - 1); kept += 1; }
  return kept >= before.length * RETITLE_CONTINUITY;
}

const slot = (map, hunk) => { if (!map.has(hunk)) map.set(hunk, new Map()); return map.get(hunk); };
/** Remember the added opener paired with a removed one: `retitled` carries it on, `neighbour` merely stands in its place. */
const pair = (out, kind, p, removed, added) => slot(out[kind], p.hunk).set(removed, added);

/** Is `k` an unused ADDED assertion a removed one may be replaced by? */
const free = (p, k, used, reserved) => p.sign[k] === '+' && !used.has(k) && !reserved.has(k) && isAssertion(p, k) && !K.NEUTERED_RE.test(p.code[k]) && (!p.stands || p.stands(k));

/** A negation that proves almost nothing: `not.toBe(undefined)`, `not.toBeFalsy()`. */
const negatedWeak = (c) => NEGATED_WEAK_RE.test(c.chain) || (NEGATED_VALUE_RE.test(c.chain) && /^(?:undefined|null)?$/.test(c.arg));

/** Does the replacement at k assert at least as much as the removed line i? Evidence of equal strength, never of "something is still asserted". */
function equalStrength(p, i, k) {
  const r = parts(p, i);
  const c = parts(p, k);
  if (!r || !c || c.chain === '' || (isWeak(p, k) && !isWeak(p, i)) || negatedWeak(c)) return false;
  if (c.arg !== '' && (c.arg === c.subject || ALWAYS_TRUE_REGEX_RE.test(c.arg))) return false;
  if (c.chain === r.chain) return !BOUND_MATCHER_RE.test(c.chain) || c.arg === r.arg;
  return EXACT_MATCHER_RE.test(c.chain) && c.arg !== '';
}

/** The equal-strength replacement for removed line i inside the test opened at `opener` (not yet claimed: the caller records it), and whether that test asserts on the subject at all. */
function inScope(p, i, opener, used, reserved) {
  const me = parts(p, i);
  let present = false;
  const fits = [];
  for (let k = opener + 1; k <= newTestEnd(p, opener); k += 1) {
    if (p.sign[k] === '-' || !isAssertion(p, k) || parts(p, k)?.subject !== me.subject) continue;
    present = true;
    if (free(p, k, used, reserved)) fits.push(k);
  }
  const sameMatcher = (k) => Number(parts(p, k).chain === me.chain);
  const best = fits.filter((k) => equalStrength(p, i, k)).sort((a, b) => sameMatcher(b) - sameMatcher(a))[0];
  return { present, best, weak: best === undefined ? fits.find((k) => isWeak(p, k) && !isWeak(p, i)) : undefined };
}

/** The test removed line i was in, and what became of it: { opener, whole } with the new-side opener to look in (undefined: nothing stands in its place), or null. */
function scopeOf(out, p, i) {
  const old = enclosingOldTest(p, i) ?? openerInRun(p, i);
  if (old === null || p.sign[old] === '+') return null;
  if (p.sign[old] === ' ') return { opener: old, whole: false, old };
  const dropped = out.dropped.get(p.hunk);
  if (dropped && dropped.has(old)) return { opener: out.neighbour.get(p.hunk)?.get(old), whole: true, old };
  const partner = out.retitled.get(p.hunk)?.get(old);
  return partner === undefined ? null : { opener: partner, whole: false, old };
}

/** The new-side line range [from, to] of the test a removed assertion lives on in (same or retitled test): null when unknown, false when its test was removed whole. */
function bounds(out, p, i) {
  const scope = scopeOf(out, p, i);
  if (!scope) return null;
  if (scope.whole) return false;
  return [scope.opener, newTestEnd(p, scope.opener)];
}

/** Does the test standing in a removed test's place assert on any subject the removed test asserted on? If not, it is an unrelated test and the removal is test-count-drop's alone. */
function sharesSubject(p, scope) {
  const mine = new Set();
  for (let k = scope.old; k <= oldTestEnd(p, scope.old); k += 1) if (p.sign[k] !== '+' && isAssertion(p, k)) mine.add(parts(p, k)?.subject);
  for (let k = scope.opener + 1; k <= newTestEnd(p, scope.opener); k += 1) if (p.sign[k] !== '-' && isAssertion(p, k) && mine.has(parts(p, k)?.subject)) return true;
  return false;
}

/**
 * Judge removed assertion i against the test it was in; claims nothing. kind: 'none' (no test to judge
 * in), 'whole' (the test was removed and what stands in its place asserts on none of its subjects:
 * test-count-drop's finding), 'replaced' (`at`), 'rejected' (`weak`: a weaker assertion that stood in,
 * if any). `whole` says the test was removed rather than carried on; `old` is its old-side opener.
 */
function judge(out, p, i, used, reserved) {
  const scope = scopeOf(out, p, i);
  if (!scope) return { kind: 'none', whole: false };
  const base = { whole: scope.whole, old: scope.old };
  if (scope.opener === undefined || !parts(p, i)) return { ...base, kind: scope.whole ? 'whole' : 'none' };
  if (scope.whole && !sharesSubject(p, scope)) return { ...base, kind: 'whole' };
  const got = inScope(p, i, scope.opener, used, reserved);
  if (got.best !== undefined) return { ...base, kind: 'replaced', at: got.best };
  return { ...base, kind: 'rejected', weak: got.weak };
}

/** The string literals a line holds, as the masked line shows them (delimiters kept, content blanked, so a quote inside a string never pairs wrong). */
const literalsOf = (p, k) => [...p.code[k].matchAll(MASKED_LITERAL_RE)].map((m) => p.raw[k].slice(m.index + 1, m.index + m[0].length - 1));

/** Is `lit` in the CODE of a source file this diff deletes (a string or code, never a comment)? */
const inDeletedCode = (prepared, lit) => prepared.some((q) => !q.testLike && q.lang && q.deletedFile && q.raw.some((line, k) => {
  for (let col = line.indexOf(lit); col >= 0; col = line.indexOf(lit, col + 1)) if (literalKindAt(q.raw, q.code, k, col) !== 'comment') return true;
  return false;
}));

/**
 * Did what this removed assertion asserted go with its own source? Only for a test REMOVED WHOLE, and only
 * on a specific string literal of the assertion's own line (at least 8 characters, not a bare word) that
 * (1) is in the code of a source file the same diff deletes and (2) is gone from the repository: no
 * non-test source file in the working tree contains it (`out.treeHas`, the module's one file walker).
 * 'deleted' | 'none' | 'not-checked' (the tree could not be read: the exemption does not apply, and the
 * finding says so).
 */
function sourceDeleted(out, prepared, p, i, j) {
  if (!j.whole) return 'none';
  const specific = literalsOf(p, i).filter((l) => l.length >= SPECIFIC_LITERAL && !BARE_WORD_RE.test(l));
  const cited = specific.filter((l) => inDeletedCode(prepared, l));
  if (!cited.length) return 'none';
  const states = cited.map((l) => (out.treeHas ? out.treeHas(l) : null));
  if (states.includes(false)) return 'deleted';
  return states.includes(null) ? 'not-checked' : 'none';
}

module.exports = { configure: (kit) => Object.assign(K, kit), carriesOn, pair, judge, bounds, sourceDeleted, parts };
