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
const path = require('path');
const lang = require('./test-integrity-lang');
const { TITLE_BY_ID } = require('./test-integrity-catalog');

const { prepareHunk, changeRun, matchWithRaw, tokensOf, removedLineBag, consumeFromBag } = lang;

// ── test-focused ────────────────────────────────────────────────────────────

const FOCUS_CALL_RE = /\b(?:it|test|describe|suite|context|specify)\s*\.\s*only\b/;
const FOCUS_F_RE = /(?<![\w$.])(?:fit|fdescribe|fcontext)\s*\(/;
const FOCUS_F_RAW_RE = /^(?:fit|fdescribe|fcontext)\s*\(\s*['"`]/;
const FOCUS_OPTION_RE = /\bonly\s*:\s*true\b/;

/** What focused this line (JS/TS tests), or null. */
function focusKind(p, i) {
  if (p.lang !== 'js' || !p.testLike) return null;
  const call = FOCUS_CALL_RE.exec(p.code[i]);
  if (call) return call[0].replace(/\s+/g, '');
  const f = matchWithRaw(p, i, FOCUS_F_RE, FOCUS_F_RAW_RE);
  if (f) return f[0].replace(/\s*\($/, '');
  return FOCUS_OPTION_RE.test(p.code[i]) ? '{ only: true }' : null;
}

// ── test-skipped ────────────────────────────────────────────────────────────

const SKIP_PATTERNS = {
  js: [
    /\b(?:it|test|describe|suite|context|specify)\s*\.\s*(?:skip|todo)\b/,
    /(?<![\w$.])(?:xit|xtest|xdescribe|xcontext|xspecify)\s*\(/,
    /\bskip\s*:\s*true\b/,
  ],
  py: [/@\s*pytest\s*\.\s*mark\s*\.\s*skip\b/, /@\s*unittest\s*\.\s*skip\b/],
  go: [/\b(?:t|b|tb)\s*\.\s*Skip(?:f|Now)?\s*\(/],
  rs: [/#\s*\[\s*ignore\b/],
};
// node:test passes the reason as a string — masked to spaces, so confirm the
// option from the raw text: `{ skip: 'flaky' }`.
const SKIP_REASON_RE = /\bskip\s*:/;
const SKIP_REASON_RAW_RE = /^skip\s*:\s*['"`]/;

/** What skipped the test on this line, or null. Language-aware: a Python decorator is no JS call. */
function skipKind(p, i) {
  if (!p.lang) return null;
  if (p.lang === 'js' && !p.testLike) return null;
  if (p.lang === 'go' && !p.testLike) return null;
  for (const re of SKIP_PATTERNS[p.lang]) {
    const m = re.exec(p.code[i]);
    if (m) return m[0].replace(/\s+/g, '').replace(/\($/, '');
  }
  if (p.lang === 'js' && matchWithRaw(p, i, SKIP_REASON_RE, SKIP_REASON_RAW_RE)) return '{ skip: "..." }';
  return null;
}

// ── assertion-removed ───────────────────────────────────────────────────────

const ASSERTION_RE = {
  js: /\b(?:expect|assert|should)\b[^\n]*[()]|\bt\.(?:is|not|true|false|truthy|falsy|deepEqual|notDeepEqual|throws|throwsAsync|regex|snapshot|equal|ok)\s*\(/,
  py: /^\s*assert\b|\bself\.assert\w*\s*\(|\bpytest\.(?:raises|warns)\b|\.assert_\w+\s*\(/,
  go: /\b(?:assert|require)\.\w+\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/,
  rs: /\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*[(\[{]/,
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
const RUST_TEST_MARK_RE = /#\s*\[\s*(?:\w+::)?test\b|#\s*\[\s*cfg\s*\(\s*test\s*\)/;
const TEST_OPENER_RE = {
  js: /(?<![\w$.])(?:it|test)(?:\s*\.\s*\w+)*\s*\(/,
  py: /^\s*(?:async\s+)?def\s+test\w*\s*\(/,
  go: /^func\s+Test\w*\s*\(/,
  rs: /#\s*\[\s*(?:\w+::)?test\b/,
};

/** Is diff line i an assertion, in a place where an assertion is test code? */
function isAssertion(p, i) {
  if (!p.lang || !ASSERTION_RE[p.lang].test(p.code[i])) return false;
  if (p.lang === 'rs') return p.testLike || p.code.some((l) => RUST_TEST_MARK_RE.test(l));
  return p.testLike;
}
const isWeak = (p, i) => WEAK_RE[p.lang].test(p.code[i]);

/** Every added assertion in the diff, per file, as a pool a removed one can have MOVED into. */
function addedAssertionPools(prepared) {
  const pools = new Map();
  for (const p of prepared) {
    if (!pools.has(p.file)) pools.set(p.file, []);
    p.sign.forEach((sg, i) => {
      if (sg === '+' && isAssertion(p, i) && !NEUTERED_RE.test(p.code[i])) {
        const tokens = new Set(tokensOf(p.raw[i]));
        pools.get(p.file).push({ tokens, size: tokens.size, used: false });
      }
    });
  }
  return pools;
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

/** Does the same change run delete the test's opener ahead of this line? Then the whole test went: test-count-drop's finding, not this one. */
function insideRemovedTest(p, i) {
  const [start] = changeRun(p, i);
  for (let k = start; k < i; k += 1) if (p.sign[k] === '-' && TEST_OPENER_RE[p.lang].test(p.code[k])) return true;
  return false;
}

/** assertion-removed: an assertion deleted with nothing replacing it, or weakened. */
function collectAssertions(prepared, out) {
  const pools = addedAssertionPools(prepared);
  for (const p of prepared) {
    if (!p.lang || p.deletedFile) continue;
    for (let i = 0; i < p.size; i += 1) {
      if (p.sign[i] !== '-' || !isAssertion(p, i) || insideRemovedTest(p, i)) continue;
      const removed = new Set(tokensOf(p.raw[i]));
      // Moved, re-indented or strengthened: some added assertion carries every token.
      const moved = pools.get(p.file).find((e) => !e.used && [...removed].every((t) => e.tokens.has(t)));
      // A pure move is not a removal at all; a superset elsewhere is quiet for this
      // rule but leaves the older warning to say "check it".
      if (moved) {
        moved.used = true;
        if (moved.size === removed.size) claim(out.claimed, p, i);
        continue;
      }
      const next = replacementInRun(p, i);
      // Replaced by an assertion that is not weaker: a legitimate edit.
      if (next !== undefined && !(isWeak(p, next) && !isWeak(p, i))) continue;
      claim(out.claimed, p, i);
      if (next === undefined) {
        out.findings.push(finding('assertion-removed', p, i, 'error', 'removed', `assertion removed with nothing replacing it: ${p.raw[i].trim().slice(0, 80)}. A test that asserts less proves less: restore it, or assert the new behaviour instead.`));
      } else {
        out.findings.push(finding('assertion-removed', p, next, 'error', 'weakened', `assertion weakened: ${p.raw[i].trim().slice(0, 60)} became ${p.raw[next].trim().slice(0, 60)}. Assert the same thing again, or say in the commit why less is right.`));
      }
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

/** `add.test.js`, `add_test.go`, `test_add.py`, `add_spec.rb` -> `add`: the code a test file is named for. */
function stemOf(file) {
  return path.basename(String(file)).replace(/\.[^.]+$/, '').replace(/\.(?:test|spec|e2e)$/, '').replace(/_(?:test|spec)$/, '').replace(/^test_/, '');
}

/** Did the same diff delete the source file this test file is named for? Then the code under test went too. */
function codeUnderTestDeleted(prepared, testFile) {
  const stem = stemOf(testFile);
  return prepared.some((p) => p.deletedFile && !p.testLike && p.lang && stemOf(p.file) === stem);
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
      if ((added.get(key) || 0) > 0) { consume(key); continue; }
      // Retitled in the same edit: one removed opener for one added opener.
      const [start, end] = changeRun(p, i);
      let retitled = false;
      for (let k = start; k <= end && !retitled; k += 1) {
        const k2 = p.sign[k] === '+' && !addedAt.has(`${p.file}:${p.hunk.lineNumber}:${k}`) ? testKey(p, k) : null;
        if (k2) { addedAt.add(`${p.file}:${p.hunk.lineNumber}:${k}`); consume(k2); retitled = true; }
      }
      if (retitled) continue;
      if (!drops.has(p.file)) drops.set(p.file, []);
      drops.get(p.file).push({ p, i, key });
    }
  }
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
  for (const p of prepared) {
    if (!bags.has(p.file)) bags.set(p.file, removedLineBag(prepared.filter((q) => q.file === p.file)));
  }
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
  const out = { findings: [], claimed: new Map(), escalate: [] };

  eachAddedLine(prepared, (p, i) => {
    const focus = focusKind(p, i);
    if (focus) {
      out.findings.push(finding('test-focused', p, i, 'error', focus, actionable.focused(focus)));
      claim(out.claimed, p, i);
    }
  });

  collectSkips(prepared, ctx, out);
  collectAssertions(prepared, out);
  collectCountDrops(prepared, out);
  collectExitShortcuts(prepared, out);
  return out;
}

/** test-skipped: warning; error when the same change edits non-test source. */
function collectSkips(prepared, ctx, out) {
  const hits = [];
  eachAddedLine(prepared, (p, i) => {
    const kind = skipKind(p, i);
    if (kind) hits.push({ p, i, kind });
  });
  if (!hits.length) return;
  const own = new Set(hits.map((h) => `${prepared.indexOf(h.p)}:${h.i}`));
  const sourceChanged = prepared.some((p, pi) => !p.testLike && ctx.isSourceFile(p.file)
    && p.sign.some((s, i) => s !== ' ' && !own.has(`${pi}:${i}`)));
  for (const { p, i, kind } of hits) {
    if (ctx.legacyCovers('skip', p.hunk.lines[i])) {
      if (sourceChanged) out.escalate.push({ hunk: p.hunk, idx: i });
      continue;
    }
    const why = sourceChanged ? ' This change also edits non-test source, so the skip hides what the edit broke.' : '';
    out.findings.push(finding('test-skipped', p, i, sourceChanged ? 'error' : 'warning', kind, actionable.skipped(kind) + why));
  }
}

module.exports = { judgeTestIntegrity };
