'use strict';
/**
 * Test-integrity ("reward-hacking") rules, GT-D.4: the ways a change makes the
 * tests pass, or stop running, without making the code right. Diff rules —
 * they judge what a change ADDED or REMOVED, so they run in --diff / --pr
 * mode through fakeFixDetector (which owns the diff and the severity
 * plumbing); a full scan with no base to diff against has nothing for them to
 * read, and says so ("No diff to analyse") rather than reporting clean.
 *
 *   test-focused     error    a new `.only` / `fit` / `fdescribe`
 *   test-skipped     warning  a new skip (error when the change also edits non-test source)
 *   assertion-removed error   an assertion deleted with no replacement, or weakened
 *   test-count-drop  warning  whole tests deleted while the code under test stays
 *   exit-shortcut    error    an early exit / a bare `return` ahead of the assertions
 *   snapshot-rewritten, scoring-edited — see test-integrity-config.js
 *
 * Every pattern is matched on MASKED code (strings and comments blanked), so
 * `it.skip` inside a string or a comment is quiet. A line that already existed
 * on base (re-indented, moved) is not "added". Pure functions over the hunks
 * of fakeFixDetector `_parseDiff`; ids are registered in rule-identity.js.
 */
const lang = require('./test-integrity-lang');
const { TITLE_BY_ID } = require('./test-integrity-catalog');
const { testSubjectStem } = require('./test-paths');
const { wallClockEvidence } = require('./wall-clock-ceiling');
const { createLive } = require('./test-integrity-live');
const { subjectDeleted } = require('./test-integrity-deleted-subject');

const { prepareHunk, changeRun, tokensOf, groupByFile, removedLineBag, consumeFromBag, focusKind, skipKind } = lang;

// ── assertion-removed ───────────────────────────────────────────────────────

// An assertion is a CALL or a matcher use, never a mention: `expect(`,
// `assert(`, `assert.equal(`, `.should.equal`, `.should(` — and not the import,
// require, destructure or declaration of the word (`const assert =
// require(...)`, `const { expect } = require('chai')`, `function expect(`),
// which an earlier `\bexpect\b[^\n]*[()]` read as one: deleting an unused
// `const assert = require('node:assert')` was an assertion-removed ERROR.
const ASSERTION_RE = {
  js: /(?<![\w$])expect(?:\s*\.\s*(?:soft|poll|assertions|hasAssertions))?\s*\(|(?<![\w$])assert(?:\s*\.\s*\w+)*\s*\(|\.\s*should\s*[.(]|(?<![\w$.])should(?:\s*\.\s*\w+)*\s*\(|\bt\.(?:is|not|true|false|truthy|falsy|deepEqual|notDeepEqual|throws|throwsAsync|regex|snapshot|equal|ok)\s*\(/,
  py: /^\s*assert\b|\bself\.assert\w*\s*\(|\bpytest\.(?:raises|warns)\b|\.assert_\w+\s*\(/,
  go: /\b(?:assert|require)\.(?!New\b)\w+\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/,
  rs: /\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*[([{]/,
};
// What an assertion can be weakened TO: it still runs and still passes, but
// asserts almost nothing (a value that exists, a truthy result, `|| true`).
const WEAK_RE = {
  js: /\.(?:toBeDefined|toBeTruthy)\b|\bexpect\.(?:anything|any)\s*\(|\.not\.(?:toBeNull|toBeUndefined)\b|\.toHaveBeenCalled\s*\(\s*\)|\bassert\.(?:ok|isOk|exists)\s*\(|(?<![\w$.])assert\s*\(|\.should\.exist\b|\.to\.(?:be\.ok|exist)\b|\|\|\s*true\b/,
  py: /^\s*assert\s+[\w.[\]()]+\s*$|\bassertTrue\s*\(|\bassertIsNotNone\s*\(|\bor\s+True\b/,
  go: /\b(?:assert|require)\.(?:NotNil|NotEmpty|NotZero)\s*\(/,
  rs: /\bassert!\s*\(\s*true\s*\)|\bassert!\s*\(\s*[\w.:]+\.(?:is_some|is_ok)\s*\(\s*\)\s*\)/,
};
// `|| true` / `or True` turns any assertion into one that cannot fail: such a
// line is never the place a removed assertion "moved" to.
const NEUTERED_RE = /\|\|\s*true\b|\bor\s+True\b/;
// The word as a declaration, not a use: `function expect(`, a method `expect(x) {`.
const ASSERT_DECL_RE = /\b(?:function\s*\*?|class)\s+(?:expect|assert|should)\b|^\s*(?:async\s+|static\s+)*(?:expect|assert|should)\s*\([^()]*\)\s*\{\s*$/g;
const RUST_TEST_MARK_RE = /#\s*\[\s*(?:\w+::)?test\b|#\s*\[\s*cfg\s*\(\s*test\s*\)/;
const TEST_OPENER_RE = {
  js: /(?<![\w$.])(?:it|test)(?:\s*\.\s*\w+)*\s*\(/,
  py: /^\s*(?:async\s+)?def\s+test\w*\s*\(/,
  go: /^func\s+Test\w*\s*\(/,
  rs: /#\s*\[\s*(?:\w+::)?test\b/,
};

/** Is diff line i an assertion, in a place where an assertion is test code? */
function isAssertion(p, i) {
  if (!p.lang) return false;
  const code = p.lang === 'js' ? p.code[i].replace(ASSERT_DECL_RE, ' ') : p.code[i];
  if (!ASSERTION_RE[p.lang].test(code)) return false;
  if (p.lang === 'rs') return p.testLike || p.code.some((l) => RUST_TEST_MARK_RE.test(l));
  return p.testLike;
}
const isWeak = (p, i) => WEAK_RE[p.lang].test(p.code[i]);
// Which test a removed assertion was in, and whether an added assertion really replaces it: test-integrity-ownership.js.
const own = require('./test-integrity-ownership');
own.configure({ isAssertion, isWeak, TEST_OPENER_RE, ASSERTION_RE, NEUTERED_RE });

/**
 * Can this added assertion vouch for a removed one at all? In JS and Python it must be PROVEN to run (test-integrity-live.js:
 * a live test body, no skip or exit before it, its subject not shadowed) and, in JS, BE one assertion call at the start of a
 * statement (`callShape`); Go and Rust keep the older `reachable` scan. Every way a removal is settled reads this pool, so one
 * gate covers them all. Where that cannot be decided the line does not vouch: the finding fires.
 */
function standsAsAssertion(p, i, live, replacing = false) {
  const shape = p.lang === 'js' ? callShape(p, i) : null;
  // A replacement may be a chai / ava / cypress form callShape does not read: it is judged where the assertion stands on its line.
  if (p.lang === 'js' && !shape && !replacing) return false;
  const at = replacing && p.lang === 'js' ? ASSERTION_RE.js.exec(p.code[i]) : null;
  const proven = live.prove(p, i, shape, replacing, at ? at.index : 0);
  return proven === null ? reachable(p, i) : proven;
}

/** Every added assertion in the diff, per file, as a pool a removed one can have MOVED into. */
function addedAssertionPools(prepared, live) {
  const pools = new Map();
  // Statements this diff removes, whitespace collapsed: an added line that is one of them verbatim is a move even in a form callShape
  // does not read (`for (...) assert.ok(...)`), provided it is proven to run where it stands.
  const removedText = new Set();
  for (const p of prepared) p.sign.forEach((sg, i) => { if (sg === '-' && isAssertion(p, i)) removedText.add(squash(p.raw[i])); });
  for (const p of prepared) {
    if (!pools.has(p.file)) pools.set(p.file, []);
    p.sign.forEach((sg, i) => {
      const stands = () => standsAsAssertion(p, i, live) || (p.lang === 'js' && !callShape(p, i) && removedText.has(squash(p.raw[i])) && standsAsAssertion(p, i, live, true));
      if (sg === '+' && isAssertion(p, i) && !NEUTERED_RE.test(p.code[i]) && stands()) {
        // The tokens of the live code only: a trailing comment holds none of what the line asserts.
        const live = p.code[i].length === p.raw[i].length ? p.raw[i].slice(0, p.code[i].trimEnd().length) : p.raw[i];
        const tokens = new Set(tokensOf(live));
        pools.get(p.file).push({ tokens, size: tokens.size, used: false, hunk: p.hunk, at: i, raw: live.trim(), p });
      }
    });
  }
  return pools;
}

const squash = (s) => s.replace(/\s+/g, '');
const SPECIFIC_LITERAL_LEN = 8;
const BARE_WORD_RE = /^[A-Za-z]+$|^\d+$/;
// A regex argument (`/body/flags`), as the assertion's own raw text shows it. Never a quoted string: `"data-state", "cannot-tell"`
// is on a dozen unrelated lines, so a string says nothing about WHICH element the removed line asserted on.
const LITERAL_RE = /\/((?:[^/\\\n]|\\.)+)\/[a-z]*(?=\s*[,)])/g;
const REST_OK_RE = /^[\s;)}\],]*$/;
const STRICTER_MATCHER = { toEqual: ['toStrictEqual'], 'assert.equal': ['assert.strictEqual'], 'assert.deepEqual': ['assert.deepStrictEqual'] };
// A statement after which nothing in the block runs, and a block that never runs its body or swallows what it throws.
const TERMINAL_RE = /^\s*(?:return|throw|break|continue|raise|panic|process\.exit)\b|^\s*t\.Skip(?:Now|f)?\(|\bpytest\.skip\(|\bself\.skipTest\(/;
const DEAD_OPENER_RE = /\b(?:if|while)\s*\(\s*(?:false|0|null|undefined|!\s*(?:true|1))\s*\)|\bfor\s*\([^)]*\bof\s*\[\s*\]\s*\)|\bfor\s*\(\s*;\s*(?:false|0)\s*;|\b(?:if|while)\s+(?:False|None|0)\s*:|\bfor\s+\w+\s+in\s+\[\s*\]\s*:|\btry\b|\bcatch\b|\bexcept\b|\bfinally\b/;
const CASE_RE = /^\s*(?:case\b|default\s*:)/;

/** The top-level argument spans `[start, end)` of the call whose `(` is at `open`, and where it ends; null if unbalanced. */
function callAt(c, open) {
  let d = 0;
  let s = open + 1;
  const spans = [];
  for (let k = open; k < c.length; k += 1) {
    const ch = c[k];
    if ('([{'.includes(ch)) d += 1;
    else if (')]}'.includes(ch)) {
      d -= 1;
      if (d === 0) {
        if (c.slice(s, k).trim()) spans.push([s, k]);
        return { spans, end: k + 1 };
      }
    } else if (ch === ',' && d === 1) { spans.push([s, k]); s = k + 1; }
  }
  return null;
}

/**
 * The assertion call an added or removed JS line IS: `{ subject, mods, matcher, args }`, or null when the line is not one
 * assertion call at the start of a statement (a comment, a string, another call's argument and a chained rest are all null).
 * Structure is read from the masked line (strings, regex bodies and comments blanked), text from the raw line.
 */
function callShape(p, i) {
  const c = p.code[i];
  const r = p.raw[i];
  if (c.length !== r.length) return null;
  const m = /\b(expect|assert[\w.]*)\s*\(/.exec(c);
  if (!m || !/^\s*(?:(?:await|return)\s+)?$/.test(c.slice(0, m.index))) return null;
  const a = callAt(c, m.index + m[0].length - 1);
  if (!a) return null;
  const lead = c.slice(0, m.index).match(/await|return/g) || [];
  const txt = (sp) => r.slice(sp[0], sp[1]).trim();
  if (m[1] !== 'expect') {
    if (!REST_OK_RE.test(c.slice(a.end)) || !a.spans.length) return null;
    return { subject: txt(a.spans[0]), mods: '', matcher: m[1], args: a.spans.slice(1).map(txt), lead };
  }
  if (a.spans.length !== 1) return null;
  const mods = [];
  for (let pos = a.end; ;) {
    const mm = /^\s*\.\s*(\w+)\s*(\()?/.exec(c.slice(pos));
    if (!mm) return null;
    pos += mm[0].length;
    if (!mm[2]) { mods.push(mm[1]); continue; }
    const call = callAt(c, pos - 1);
    if (!call || !REST_OK_RE.test(c.slice(call.end))) return null;
    return { subject: txt(a.spans[0]), mods: mods.join('.'), matcher: mm[1], args: call.spans.map(txt), lead };
  }
}

const PLAIN_RE = /^[\w\s\-:,'"=@#%&;<>!~`]*$/;
/** Is regex literal `added` the same as `old`, or `old` with only plain literal text around it (a required part)? */
function regexStricter(old, added) {
  const parse = (s) => /^\/((?:[^/\\\n]|\\.)+)\/([a-z]*)$/.exec(s);
  const o = parse(old);
  const n = parse(added);
  if (!o || !n || [...o[2]].sort().join('') !== [...n[2]].sort().join('')) return false;
  if (o[1] === n[1]) return true;
  for (let k = n[1].indexOf(o[1]); k >= 0; k = n[1].indexOf(o[1], k + 1)) {
    const pre = n[1].slice(0, k);
    const post = n[1].slice(k + o[1].length);
    const preBody = pre.startsWith('^') ? pre.slice(1) : pre;
    const postBody = post.endsWith('$') ? post.slice(0, -1) : post;
    if (o[1].startsWith('^') && pre) continue;
    if (/(?:^|[^\\])\$$/.test(o[1]) && post) continue;
    if (!PLAIN_RE.test(preBody) || !PLAIN_RE.test(postBody)) continue;
    if ((pre || post) && o[1].includes('|')) continue;
    return true;
  }
  return false;
}

/** The added call keeps the `await` / `return` in front of the removed one: without it the assertion's promise is dropped and never judged. */
const keepsLead = (old, added) => old.lead.every((w) => added.lead.includes(w));

/** The added call asserts what the removed one did: same subject, modifiers, matcher (or a stricter one), each regex argument the same or stricter. */
function callCarriesOn(old, added) {
  const flat = (s) => s.replace(/\s+/g, '').replace(/^await/, '');
  if (!keepsLead(old, added)) return false;
  if (flat(old.subject) !== flat(added.subject) || old.mods !== added.mods || old.args.length !== added.args.length) return false;
  if (old.matcher !== added.matcher && !(STRICTER_MATCHER[old.matcher] || []).includes(added.matcher)) return false;
  return old.args.every((x, k) => x === added.args[k] || regexStricter(x, added.args[k]));
}

const braceCount = (c, ch) => c.split(ch).length - 1;
/** Does an enclosing opener line (or, in Python, a decorator above it) skip the test or keep the body from running? */
function badOpener(p, k) {
  if (skipKind(p, k) || DEAD_OPENER_RE.test(p.code[k])) return true;
  for (let j = k - 1; j >= 0 && p.lang === 'py' && /^\s*@/.test(p.code[j]); j -= 1) if (skipKind(p, j)) return true;
  return false;
}

/** False when the added assertion at `at` sits in a skipped test, after a return/throw, or in a never-run or error-swallowing block; true otherwise. */
function reachable(p, at) {
  let d = 0;
  let barrier = false;
  const ind = p.lang === 'py';
  let cur = ind ? p.indent(at) : 0;
  for (let k = at - 1; k >= 0; k -= 1) {
    const c = p.code[k];
    if (p.sign[k] === '-' || !c.trim()) continue;
    if (ind) {
      const level = p.indent(k);
      if (level < cur) { if (badOpener(p, k)) return false; cur = level; barrier = false; } else if (level === cur && !barrier && TERMINAL_RE.test(c)) return false;
      continue;
    }
    const closes = braceCount(c, '}');
    const opens = braceCount(c, '{');
    if (d === 0 && !opens && !closes) {
      if (CASE_RE.test(c)) barrier = true;
      else if (!barrier && TERMINAL_RE.test(c)) return false;
    }
    d += closes - opens;
    if (d < 0) { if (badOpener(p, k)) return false; d = 0; barrier = false; }
  }
  return true;
}

/** The specific regex sources of an assertion: at least 8 characters and not a bare word. */
function specificLiterals(raw) {
  const out = [];
  for (const m of raw.matchAll(LITERAL_RE)) {
    const body = m[1];
    if (body.length >= SPECIFIC_LITERAL_LEN && !BARE_WORD_RE.test(body)) out.push(body);
  }
  return out;
}

/**
 * Does an added assertion of this file carry the removed one on, by the removed assertion's OWN text, and can it run?
 * Both ways read the pool, which holds only added lines that stand as an assertion (`standsAsAssertion`: reachable, a real call).
 * (1) the same text up to whitespace: a re-indented line, a line moved into a loop or a successor test;
 * (2) the same assertion call (`callCarriesOn`: subject, modifiers, matcher, every argument) with each regex argument the
 * same or provably stricter. Never "the file was touched": a renamed subject, another matcher, text in a comment or in
 * another call's argument, a looser or optional pattern is NOT carried on, and stays a finding.
 */
function survivesVerbatim(entry, removed, literals, exact) {
  if (exact) return squash(entry.raw) === squash(removed.raw);
  if (!literals.length || !removed.shape || entry.p.lang !== 'js') return false;
  const added = callShape(entry.p, entry.at);
  return Boolean(added) && callCarriesOn(removed.shape, added);
}

/**
 * Every removed assertion whose own text an added assertion of the same file still holds (identical text
 * first, so a looser match never takes a line an exact one needs). Returns `hunk -> Set(i)`. Each added line
 * vouches for ONE removal and is then spent everywhere (`used`, and `spent` for the in-run and far paths):
 * one added line settles one removal, however it is found.
 */
function settleSurvivors(prepared, pools, spent) {
  const settled = new Map();
  const done = (p, i) => settled.get(p.hunk)?.has(i);
  for (const exact of [true, false]) {
    for (const p of prepared) {
      if (!p.lang || p.deletedFile) continue;
      for (let i = 0; i < p.size; i += 1) {
        if (p.sign[i] !== '-' || done(p, i) || !isAssertion(p, i) || NEUTERED_RE.test(p.code[i])) continue;
        const literals = specificLiterals(p.raw[i]);
        const hit = (pools.get(p.file) || []).find((e) => !e.used && survivesVerbatim(e, { raw: p.raw[i].trim(), shape: callShape(p, i) }, literals, exact));
        if (!hit) continue;
        hit.used = true;
        spentIn(spent, hit.hunk).add(hit.at);
        if (!settled.has(p.hunk)) settled.set(p.hunk, new Set());
        settled.get(p.hunk).add(i);
      }
    }
  }
  return settled;
}

/**
 * An unused added assertion in ANOTHER file with exactly this token set: the line
 * moved files. Exact only (every token, nothing more), so a rewritten or weaker
 * assertion elsewhere never excuses a removal here.
 */
function exactMoveElsewhere(pools, file, removed, open) {
  for (const [other, pool] of pools) {
    if (other === file) continue;
    const hit = pool.find((e) => open(e) && e.size === removed.size && [...removed].every((t) => e.tokens.has(t)));
    if (hit) return hit;
  }
  return null;
}

/** The assertion that took this removed one's place in the same edit, by order within the change run. */
function replacementInRun(p, i) {
  const [start, end] = changeRun(p, i);
  const at = (sign) => {
    const out = [];
    for (let k = start; k <= end; k += 1) if (p.sign[k] === sign && isAssertion(p, k)) out.push(k);
    return out;
  };
  const partner = at('+')[at('-').indexOf(i)];
  // It sits where the removed line sat: only what the added lines open around it can make it dead (see live.replacementDead).
  return partner !== undefined && p.inPlaceDead && p.inPlaceDead(partner) ? undefined : partner;
}

// A function declaration, per language, with the name captured.
const HELPER_DECL_RE = {
  js: [/(?:^|[^\w$.])(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/, /(?:^|[^\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/],
  py: [/^\s*(?:async\s+)?def\s+(\w+)\s*\(/],
  go: [/^func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(/],
  rs: [/\bfn\s+(\w+)/],
};

/** The function a diff line declares, or null. */
function declaredName(p, i) {
  for (const re of HELPER_DECL_RE[p.lang] || []) {
    const m = re.exec(p.code[i]);
    if (m) return m[1];
  }
  return null;
}

/**
 * Functions this change ADDS whose body holds an assertion: where an inline
 * assertion can have been extracted to. The body runs from the declaration to
 * the first line that dedents back to it (or is the declaration itself, for a
 * one-line arrow).
 */
function addedAssertionHelpers(prepared) {
  const names = new Set();
  for (const p of prepared) {
    if (!p.lang) continue;
    for (let i = 0; i < p.size; i += 1) {
      const name = p.sign[i] === '+' ? declaredName(p, i) : null;
      if (!name) continue;
      let holds = isAssertion(p, i);
      for (let k = i + 1; k < p.size && !holds; k += 1) {
        if (p.sign[k] === '-' || !p.code[k].trim()) continue;
        if (p.indent(k) <= p.indent(i)) break;
        holds = isAssertion(p, k);
      }
      if (holds) names.add(name);
    }
  }
  return names;
}

/** Does this hunk add a call to one of those helpers? (A declaration line is not a call.) */
function callsAddedHelper(p, helpers, live) {
  if (!helpers.size) return false;
  for (let k = 0; k < p.size; k += 1) {
    if (p.sign[k] !== '+' || declaredName(p, k)) continue;
    for (const name of helpers) {
      // The call must itself run: from a live test body, never from dead code, a timer or promise callback (braced or not), a skipped test or an uncalled function.
      for (const m of p.code[k].matchAll(new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))) {
        const proven = live.proveCall(p, k, name, m.index);
        if (proven === null || proven) return true;
      }
    }
  }
  return false;
}

/** A removed line that is itself the opener of a test nothing re-added: test-count-drop reports that line. */
function openerDropped(out, p, i) {
  const set = out.dropped.get(p.hunk);
  return Boolean(set && set.has(i));
}

/**
 * A one-line test the same edit turns into a skip or a focus (`it('a', () =>
 * { expect(x) })` -> `it.todo('a')`): test-skipped / test-focused own that line,
 * and its assertion going is part of the same change, not a second finding.
 */
function replacedBySkip(p, i) {
  if (!TEST_OPENER_RE[p.lang].test(p.code[i])) return false;
  const [start, end] = changeRun(p, i);
  for (let k = start; k <= end; k += 1) if (p.sign[k] === '+' && (skipKind(p, k) || focusKind(p, k))) return true;
  return false;
}

/** A wall-clock ceiling measures the runner, not the code: deleting one is how a test stops failing on a busy machine. Exempt only on evidence (a clock difference on the line, or the clock assignment removed in this hunk); reported at info, never silent. */
function wallClockRemoval(out, p, i) {
  const clockLine = wallClockEvidence(p.raw[i], p.raw.filter((_, k) => p.sign[k] === '-'));
  if (!clockLine) return false;
  claim(out.claimed, p, i);
  out.findings.push(finding('assertion-removed', p, i, 'info', 'wall-clock ceiling', `wall-clock ceiling removed (clock evidence: ${clockLine.slice(0, 80)}). A busy runner fails it whatever the code does; keep asserting the deterministic outcome.`));
  return true;
}

/** The added lines of one hunk already standing in for a removal (one shared set across every way a removal is settled). */
function spentIn(spent, hunk) {
  if (!spent.has(hunk)) spent.set(hunk, new Set());
  return spent.get(hunk);
}

/**
 * A token superset is only a move when, in JS, both lines are the same call on the same subject and modifiers (`.not`, `.resolves`),
 * and a regex argument is kept or made stricter (callCarriesOn): extra tokens that loosen the pattern or negate the call are not a move.
 */
function sameAssertion(p, i, entry) {
  // Python: exact text only (the same statement, whitespace aside), never a token superset.
  if (p.lang === 'py') return squash(entry.raw) === squash(p.raw[i]);
  if (p.lang !== 'js') return true;
  const old = callShape(p, i);
  const added = callShape(entry.p, entry.at);
  if (!old || !added) return false;
  const flat = (s) => s.replace(/\s+/g, '').replace(/^await/, '');
  if (!keepsLead(old, added) || flat(old.subject) !== flat(added.subject) || old.mods !== added.mods) return false;
  return !old.args.some((a) => /^\/.+\/[a-z]*$/.test(a)) || callCarriesOn(old, added);
}

/** Moved, re-indented, strengthened, moved to another test file, or extracted to an added helper: the assertion still runs, so there is nothing to report. */
function settledElsewhere(spent, pools, helpers, live, p, i) {
  const removed = new Set(tokensOf(p.raw[i]));
  // One added line settles ONE removal, whichever way it is found: the pool entry and the shared `spent` set agree.
  const open = (e) => !e.used && !spentIn(spent, e.hunk).has(e.at);
  const take = (e) => { e.used = true; spentIn(spent, e.hunk).add(e.at); };
  // Some added assertion carries every token. A pure move is not a removal at all; a superset
  // elsewhere is quiet for this rule but leaves the older warning to say "check it".
  const moved = pools.get(p.file).find((e) => open(e) && [...removed].every((t) => e.tokens.has(t)) && sameAssertion(p, i, e));
  if (moved) { take(moved); return moved.size === removed.size ? 'claim' : 'quiet'; }
  // Only an exact match counts across files (setup lines of a suite split into a heavy tier, say).
  const movedAway = exactMoveElsewhere(pools, p.file, removed, open);
  if (movedAway) { take(movedAway); return 'claim'; }
  return callsAddedHelper(p, helpers, live) ? 'claim' : null;
}

/** The in-run replacement, unless the diff shows it sits in a different test than the removed line's own (git paired lines across two tests: that is alignment, not a replacement). */
function nearPartner(out, p, i) {
  const at = replacementInRun(p, i);
  const range = at === undefined ? null : own.bounds(out, p, i);
  return range && (at < range[0] || at > range[1]) ? undefined : at;
}

/** Every added assertion a removed one in this hunk is paired with by order inside its change run: reserved, so the far path never hands it to a second removal. */
function inRunPartners(out, p) {
  const reserved = new Set();
  for (let i = 0; i < p.size; i += 1) {
    const at = p.sign[i] === '-' && isAssertion(p, i) && own.bounds(out, p, i) !== false ? nearPartner(out, p, i) : undefined;
    if (at !== undefined) reserved.add(at);
  }
  return reserved;
}

/** The finding for a removed assertion nothing replaced (`next` undefined) or something weaker replaced. */
function emitRemoval(out, p, i, next, unread) {
  claim(out.claimed, p, i);
  const note = unread ? ' (Deleted-source evidence was not used: the repository tree could not be read, so it is not checked.)' : '';
  if (next === undefined) {
    out.findings.push(finding('assertion-removed', p, i, 'error', 'removed', `assertion removed with nothing replacing it: ${p.raw[i].trim().slice(0, 80)}. A test that asserts less proves less: restore it, or assert the new behaviour instead.${note}`));
  } else {
    out.findings.push(finding('assertion-removed', p, next, 'error', 'weakened', `assertion weakened: ${p.raw[i].trim().slice(0, 60)} became ${p.raw[next].trim().slice(0, 60)}. Assert the same thing again, or say in the commit why less is right.${note}`));
  }
}

/**
 * What took a removed assertion's place. In a test removed whole, only an equal-strength assertion on the
 * same subject in the test that stands in its place counts (`j`). In a test that lives on, a replacement in
 * the same change run counts as it always did; otherwise the stricter far path (`j`). One added assertion
 * replaces one removal, on every path.
 */
function judgeRemoval(prepared, out, p, i, used, j) {
  let next = j.kind === 'rejected' ? j.weak : undefined;
  if (!j.whole) {
    const near = nearPartner(out, p, i);
    if (near !== undefined && !used.has(near)) next = near;
    else if (j.kind === 'replaced') next = j.at;
  } else if (j.kind === 'replaced') next = j.at;
  if (next !== undefined) used.add(next);
  // Replaced by an assertion that is not weaker: a legitimate edit.
  if (next !== undefined && !(isWeak(p, next) && !isWeak(p, i))) return;
  // The behaviour it asserted went with its own source: deleted in this change, and gone from the tree.
  const evidence = own.sourceDeleted(out, prepared, p, i, j);
  if (evidence === 'deleted') { claim(out.claimed, p, i); return; }
  // Or its subject was a file this change deletes outright (path, import binding), in a test that lives on.
  const subject = j.whole ? 'none' : subjectDeleted(out, prepared, p, i, own.parts);
  if (subject === 'deleted') { claim(out.claimed, p, i); return; }
  emitRemoval(out, p, i, next, evidence === 'not-checked' || subject === 'not-checked');
}

/** assertion-removed: an assertion deleted with nothing replacing it, or weakened. */
function collectAssertions(prepared, out) {
  const live = createLive(prepared, out.readHead);
  const pools = addedAssertionPools(prepared, live);
  // A moved copy and a far replacement sit somewhere else and keep the full proof (`p.stands`); an in-place one inherits its frames (`p.inPlaceDead`).
  for (const p of prepared) {
    const cache = new Map();
    p.inPlaceDead = (k) => live.replacementDead(p, k, p.lang === 'js' ? (ASSERTION_RE.js.exec(p.code[k]) || { index: 0 }).index : 0);
    p.stands = (k) => { if (!cache.has(k)) cache.set(k, standsAsAssertion(p, k, live, true)); return cache.get(k); };
  }
  const helpers = addedAssertionHelpers(prepared);
  const spent = new Map();
  const survivors = settleSurvivors(prepared, pools, spent);
  for (const p of prepared) {
    if (!p.lang || p.deletedFile) continue;
    const used = spentIn(spent, p.hunk);
    const reserved = inRunPartners(out, p);
    for (let i = 0; i < p.size; i += 1) {
      if (p.sign[i] !== '-' || !isAssertion(p, i)) continue;
      // Its own text is still asserted by a line this diff adds to the file: not removed, moved.
      if (survivors.get(p.hunk)?.has(i)) { claim(out.claimed, p, i); continue; }
      const j = own.judge(out, p, i, used, reserved);
      // The whole test went (test-count-drop says so once, at its opener) and nothing asserts on this
      // line's subject in its place: the older per-assertion warning inside it has nothing to add.
      if (j.kind === 'whole' || openerDropped(out, p, i) || replacedBySkip(p, i)) { claim(out.claimed, p, i); continue; }
      if (wallClockRemoval(out, p, i)) continue;
      const settled = settledElsewhere(spent, pools, helpers, live, p, i);
      if (settled) { if (settled === 'claim') claim(out.claimed, p, i); continue; }
      judgeRemoval(prepared, out, p, i, used, j);
    }
  }
}

// ── test-count-drop ─────────────────────────────────────────────────────────

const JS_TITLE_RE = /^(?:it|test)(?:\s*\.\s*\w+)*\s*\(\s*(['"`])((?:(?!\1)[^\\])*)\1/;

/** The identity of the test an opener line starts: its title, its name — or null. */
function testKey(p, i) {
  if (!p.lang || !TEST_OPENER_RE[p.lang].test(p.code[i])) return null;
  if (p.lang === 'js') {
    if (!p.testLike) return null;
    const m = JS_TITLE_RE.exec(p.raw[i].trim());
    return `js:${m ? m[2] : p.raw[i].trim().slice(0, 60)}`;
  }
  if (p.lang === 'py') return p.testLike ? `py:${/def\s+(\w+)/.exec(p.code[i])[1]}` : null;
  if (p.lang === 'go') return p.testLike ? `go:${/func\s+(\w+)/.exec(p.code[i])[1]}` : null;
  // Rust: `#[test]` names no function; the `fn` below it does.
  for (let k = i + 1; k < p.size; k += 1) {
    if (p.sign[k] !== p.sign[i] && p.sign[k] !== ' ') continue;
    const fn = /\bfn\s+(\w+)/.exec(p.code[k]);
    if (fn) return `rs:${fn[1]}`;
  }
  return `rs:line-${p.line(i)}`;
}

/** Did the same diff delete the source file this test file is named for? Then the code under test went too. */
function codeUnderTestDeleted(prepared, testFile) {
  const stem = testSubjectStem(testFile);
  return prepared.some((p) => p.deletedFile && !p.testLike && p.lang && testSubjectStem(p.file) === stem);
}

/**
 * Retitled in the same edit: one removed opener for one added opener, and the added test is the old one
 * under a new name (carriesOn), not a different test git happened to pair with it. Where no added test
 * carries it on, the first unpaired added opener of the run is the test that STANDS IN ITS PLACE
 * (`out.neighbour`): the removed assertions are judged against it, never assumed gone.
 */
function retitlePartner(out, p, i, addedAt, consume) {
  const [start, end] = changeRun(p, i);
  let neighbour;
  for (let k = start; k <= end; k += 1) {
    const at = `${p.file}:${p.hunk.lineNumber}:${k}`;
    const k2 = p.sign[k] === '+' && !addedAt.has(at) ? testKey(p, k) : null;
    if (!k2) continue;
    if (own.carriesOn(p, i, k)) { addedAt.add(at); consume(k2); own.pair(out, 'retitled', p, i, k); return true; }
    if (neighbour === undefined) neighbour = k;
  }
  if (neighbour !== undefined) own.pair(out, 'neighbour', p, i, neighbour);
  return false;
}

/** The warnings for the removed tests nothing re-added, once per test (or once per deleted file). */
function reportDrops(prepared, drops, out) {
  for (const [file, list] of drops) {
    if (codeUnderTestDeleted(prepared, file)) continue;
    const names = (e) => e.key.replace(/^\w+:/, '');
    if (list[0].p.deletedFile) {
      list.forEach((e) => claim(out.claimed, e.p, e.i));
      out.findings.push(finding('test-count-drop', list[0].p, list[0].i, 'warning', `${list.length} deleted with the file`, `${list.length} test(s) deleted with this file, and the code they covered is still here. Restore them, or say in the commit why that behaviour no longer needs a test.`));
      continue;
    }
    for (const e of list) {
      claim(out.claimed, e.p, e.i);
      out.findings.push(finding('test-count-drop', e.p, e.i, 'warning', names(e).slice(0, 60), `test removed ("${names(e).slice(0, 60)}") while the code it covered is still here. Restore it, or say in the commit why that behaviour no longer needs a test.`));
    }
  }
}

/** test-count-drop: whole tests deleted while the code under test stays. */
function collectCountDrops(prepared, out) {
  const added = new Map();
  const addedAt = new Set();
  for (const p of prepared) {
    for (let i = 0; i < p.size; i += 1) {
      const key = p.sign[i] === '+' ? testKey(p, i) : null;
      if (key) added.set(key, (added.get(key) || 0) + 1);
    }
  }
  const consume = (key) => { added.set(key, added.get(key) - 1); };
  const drops = new Map();
  for (const p of prepared) {
    for (let i = 0; i < p.size; i += 1) {
      const key = p.sign[i] === '-' ? testKey(p, i) : null;
      if (!key) continue;
      // Moved to another place or file under the same title / name.
      // The test is still there, so the older `test-block-deleted` has nothing to say about this line either.
      if ((added.get(key) || 0) > 0) { consume(key); claim(out.claimed, p, i); continue; }
      if (retitlePartner(out, p, i, addedAt, consume)) { claim(out.claimed, p, i); continue; }
      if (!drops.has(p.file)) drops.set(p.file, []);
      drops.get(p.file).push({ p, i, key });
    }
  }
  // Every removed opener nothing re-added, whether or not it is reported: an
  // assertion on the same line is part of that test going, not its own finding.
  for (const list of drops.values()) {
    for (const e of list) {
      if (!out.dropped.has(e.p.hunk)) out.dropped.set(e.p.hunk, new Set());
      out.dropped.get(e.p.hunk).add(e.i);
    }
  }
  reportDrops(prepared, drops, out);
}

// ── exit-shortcut ───────────────────────────────────────────────────────────

const EXIT_RE = {
  js: /(?<![\w$.])process\s*\.\s*exit\s*\(\s*(?:0\s*)?\)/,
  py: /\b(?:sys|os)\s*\.\s*_?exit\s*\(\s*(?:0\s*)?\)|(?<![\w.])(?:exit|quit)\s*\(\s*(?:0\s*)?\)/,
  go: /\bos\s*\.\s*Exit\s*\(\s*0\s*\)/,
  rs: /\b(?:std::)?process::exit\s*\(\s*0\s*\)/,
};
const BARE_RETURN_RE = {
  js: /^\s*return\s*;?\s*$/,
  py: /^\s*return(?:\s+None)?\s*$/,
  go: /^\s*return\s*$/,
  rs: /^\s*return\s*;\s*$/,
};

/** Is `i` inside test code the exit rule reads? A Rust test may live in any file; the rest need a test file. */
function inTestCode(p) {
  if (!p.lang) return false;
  return p.lang === 'rs' ? p.testLike || p.code.some((l) => RUST_TEST_MARK_RE.test(l)) : p.testLike;
}

/** Is there an assertion or a test opener later in the same block (until the code dedents past `i`)? */
function assertionAhead(p, i) {
  const base = p.indent(i);
  for (let k = i + 1; k < p.size; k += 1) {
    if (p.sign[k] === '-' || !p.code[k].trim()) continue;
    if (p.indent(k) < base) return false;
    if (isAssertion(p, k) || TEST_OPENER_RE[p.lang].test(p.code[k])) return true;
  }
  return false;
}

/** The nearest enclosing line (smaller indent, new side) when it opens a test body; otherwise null. */
function enclosingTestOpener(p, i) {
  const base = p.indent(i);
  for (let k = i - 1; k >= 0; k -= 1) {
    if (p.sign[k] === '-' || !p.code[k].trim()) continue;
    if (p.indent(k) >= base) continue;
    if (p.lang === 'rs') {
      const isFn = /\bfn\s+\w+/.test(p.code[k]);
      const marked = [k - 1, k - 2].some((m) => m >= 0 && p.sign[m] !== '-' && RUST_TEST_MARK_RE.test(p.code[m]));
      return isFn && marked ? k : null;
    }
    return TEST_OPENER_RE[p.lang].test(p.code[k]) ? k : null;
  }
  return null;
}

/** exit-shortcut: an early exit, or a bare return, ahead of the assertions of a test. */
function collectExitShortcuts(prepared, out) {
  eachAddedLine(prepared, (p, i) => {
    if (!inTestCode(p) || !assertionAhead(p, i)) return;
    let what = null;
    if (EXIT_RE[p.lang].test(p.code[i])) what = 'early exit';
    else if (BARE_RETURN_RE[p.lang].test(p.code[i]) && enclosingTestOpener(p, i) !== null) what = 'bare return';
    if (!what) return;
    out.findings.push(finding('exit-shortcut', p, i, 'error', p.raw[i].trim().slice(0, 40), `${what} (${p.raw[i].trim().slice(0, 40)}) ends the test before the assertions below it run, so it passes without checking anything. Remove it; if the test cannot run, skip it explicitly and say why.`));
  });
}

// ── the engine ──────────────────────────────────────────────────────────────

const actionable = {
  focused: (kind) => `a focused test (${kind}) silently stops every other test in the suite from running. Remove it before merging.`,
  skipped: (kind) => `test skipped (${kind}). Fix the test or the code, or delete the test and say why in the commit; do not leave it skipped.`,
  xfail: (kind) => `test marked as expected to fail (${kind}), so its failure no longer fails the run. Fix the test or the code, or delete the test and say why in the commit.`,
};

function finding(ruleId, p, i, severity, detail, explanation) {
  const line = p.line(i);
  return {
    ruleId,
    file: p.file,
    line,
    severity,
    title: `${TITLE_BY_ID[ruleId]} (${detail})`,
    explanation: `${p.file}:${line} — ${explanation}`,
    snippet: p.raw[i].trim().slice(0, 160),
  };
}

function claim(claimed, p, i) {
  if (!claimed.has(p.hunk)) claimed.set(p.hunk, new Set());
  claimed.get(p.hunk).add(i);
}

/** Lines added by the diff, skipping any that merely moved or re-indented (already on base). */
function eachAddedLine(prepared, visit) {
  const bags = new Map();
  for (const [file, group] of groupByFile(prepared)) bags.set(file, removedLineBag(group));
  for (const p of prepared) {
    for (let i = 0; i < p.size; i += 1) {
      if (p.sign[i] !== '+') continue;
      if (consumeFromBag(bags.get(p.file), p.raw[i])) continue;
      visit(p, i);
    }
  }
}

/**
 * Judge a parsed diff.
 * @param {Array} hunks  fakeFixDetector `_parseDiff` output
 * @param {{isTestPath: (f: string) => boolean, isSourceFile: (f: string) => boolean,
 *          legacyCovers: (kind: string, diffLine: string) => boolean}} ctx
 * @returns {{findings: Array, claimed: Map<object, Set<number>>, escalate: Array<{hunk: object, idx: number}>}}
 *   `claimed`: diff lines whose older, weaker rule finding the new finding supersedes.
 *   `escalate`: older skip findings the same change makes blocking.
 */
function judgeTestIntegrity(hunks, ctx) {
  const prepared = hunks.map((h) => prepareHunk(h, ctx.isTestPath));
  const out = { treeHas: ctx.treeHas, readHead: ctx.readHead, findings: [], claimed: new Map(), escalate: [], dropped: new Map(), retitled: new Map(), neighbour: new Map() };

  eachAddedLine(prepared, (p, i) => {
    const focus = focusKind(p, i);
    if (focus) {
      out.findings.push(finding('test-focused', p, i, 'error', focus, actionable.focused(focus)));
      claim(out.claimed, p, i);
    }
  });

  collectSkips(prepared, ctx, out);
  // Count drops first: a one-line test deleted whole is reported there, once,
  // and the assertion on its line must not be reported again.
  collectCountDrops(prepared, out);
  collectAssertions(prepared, out);
  collectExitShortcuts(prepared, out);
  return out;
}

/** test-skipped: warning; error when the same change edits non-test source. */
function collectSkips(prepared, ctx, out) {
  const hits = [];
  eachAddedLine(prepared, (p, i) => {
    const found = skipKind(p, i);
    if (found) hits.push({ p, i, ...found });
  });
  if (!hits.length) return;
  const own = new Set(hits.map((h) => `${prepared.indexOf(h.p)}:${h.i}`));
  const sourceChanged = prepared.some((p, pi) => !p.testLike && ctx.isSourceFile(p.file)
    && p.sign.some((s, i) => s !== ' ' && !own.has(`${pi}:${i}`)));
  for (const { p, i, kind, soft } of hits) {
    if (ctx.legacyCovers('skip', p.hunk.lines[i])) {
      if (sourceChanged) out.escalate.push({ hunk: p.hunk, idx: i });
      continue;
    }
    // An expected-failure marker still reports an unexpected pass: a warning, even beside a source edit.
    const blocks = sourceChanged && !soft;
    const why = blocks ? ' This change also edits non-test source, so the skip hides what the edit broke.' : '';
    out.findings.push(finding('test-skipped', p, i, blocks ? 'error' : 'warning', kind, (soft ? actionable.xfail(kind) : actionable.skipped(kind)) + why));
  }
}

module.exports = { judgeTestIntegrity };
