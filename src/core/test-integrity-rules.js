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

/** Every added assertion in the diff, per file, as a pool a removed one can have MOVED into. */
function addedAssertionPools(prepared) {
  const pools = new Map();
  for (const p of prepared) {
    if (!pools.has(p.file)) pools.set(p.file, []);
    p.sign.forEach((sg, i) => {
      if (sg === '+' && isAssertion(p, i) && !NEUTERED_RE.test(p.code[i])) {
        const tokens = new Set(tokensOf(p.raw[i]));
        pools.get(p.file).push({ tokens, size: tokens.size, used: false, hunk: p.hunk, at: i, raw: p.raw[i].trim() });
      }
    });
  }
  return pools;
}

const SPECIFIC_LITERAL_LEN = 8;
const BARE_WORD_RE = /^[A-Za-z]+$|^\d+$/;
// A regex argument (`/body/flags`), as the assertion's own raw text shows it. Never a quoted string: `"data-state", "cannot-tell"`
// is on a dozen unrelated lines, so a string says nothing about WHICH element the removed line asserted on.
const LITERAL_RE = /\/((?:[^/\\\n]|\\.)+)\/[a-z]*(?=\s*[,)])/g;
const NEGATED_CALL_RE = /doesNot|\.not\b|\bnot(?:Equal|Strict|Deep|Match|Ok|Includes)|\bisNot/;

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
 * Does an added assertion of this file carry the removed one on, by the removed assertion's OWN text?
 * (1) the same text up to whitespace: a re-indented line, a line moved into a loop or a successor test;
 * (2) every specific regex source of the removed line sits inside the added line, same polarity: the same
 * pattern kept or made stricter, against a renamed subject. Never "the file was touched" or "tests were
 * added": the evidence is a line this diff adds that holds what the removed line asserted. A literal that
 * got shorter or a different attribute is NOT carried on, and stays a finding.
 */
function survivesVerbatim(entry, removedRaw, literals, exact) {
  const squash = (s) => s.replace(/\s+/g, '');
  if (exact) return squash(entry.raw) === squash(removedRaw);
  if (!literals.length || NEGATED_CALL_RE.test(entry.raw) !== NEGATED_CALL_RE.test(removedRaw)) return false;
  return literals.every((l) => entry.raw.includes(l));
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
        const hit = (pools.get(p.file) || []).find((e) => !e.used && survivesVerbatim(e, p.raw[i].trim(), literals, exact));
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
  return at('+')[at('-').indexOf(i)];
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
function callsAddedHelper(p, helpers) {
  if (!helpers.size) return false;
  for (let k = 0; k < p.size; k += 1) {
    if (p.sign[k] !== '+' || declaredName(p, k)) continue;
    for (const name of helpers) {
      if (new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`).test(p.code[k])) return true;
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

/** Moved, re-indented, strengthened, moved to another test file, or extracted to an added helper: the assertion still runs, so there is nothing to report. */
function settledElsewhere(spent, pools, helpers, p, i) {
  const removed = new Set(tokensOf(p.raw[i]));
  // One added line settles ONE removal, whichever way it is found: the pool entry and the shared `spent` set agree.
  const open = (e) => !e.used && !spentIn(spent, e.hunk).has(e.at);
  const take = (e) => { e.used = true; spentIn(spent, e.hunk).add(e.at); };
  // Some added assertion carries every token. A pure move is not a removal at all; a superset
  // elsewhere is quiet for this rule but leaves the older warning to say "check it".
  const moved = pools.get(p.file).find((e) => open(e) && [...removed].every((t) => e.tokens.has(t)));
  if (moved) { take(moved); return moved.size === removed.size ? 'claim' : 'quiet'; }
  // Only an exact match counts across files (setup lines of a suite split into a heavy tier, say).
  const movedAway = exactMoveElsewhere(pools, p.file, removed, open);
  if (movedAway) { take(movedAway); return 'claim'; }
  return callsAddedHelper(p, helpers) ? 'claim' : null;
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
  emitRemoval(out, p, i, next, evidence === 'not-checked');
}

/** assertion-removed: an assertion deleted with nothing replacing it, or weakened. */
function collectAssertions(prepared, out) {
  const pools = addedAssertionPools(prepared);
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
      const settled = settledElsewhere(spent, pools, helpers, p, i);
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
  const out = { treeHas: ctx.treeHas, findings: [], claimed: new Map(), escalate: [], dropped: new Map(), retitled: new Map(), neighbour: new Map() };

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
