// =============================================================================
// ONBOARDING COPY GUARD — the copy rules of docs/onboarding-audit/05-synthesis.md
// §6, held on every page of the onboarding journey (landing, scanner, sign-in,
// dashboard, install pages, site scanner, quickstart, connect).
// =============================================================================
// Five categories, counted per file by tests/helpers/onboarding-copy-scan.js:
//   colour      red / orange / amber / yellow / rose / green utilities and the
//               danger / warning tokens (design law: severity is shape, fill,
//               weight and label; the accent is the only colour)
//   vendor      an AI vendor or model name (one definition with
//               tests/public-copy-vendor-neutral.test.js: tests/helpers/vendor-names.js)
//   percent     a typed percentage ("94.1%") — render it from data
//   repo-count  a typed repository count ("on 5 repos") — render it from data
//   duration    a typed time ("< 60 s", "under 10 seconds") — a page shows the
//               measured admin p50 for that door, or "not measured"
//
// The counts of the day this guard landed are pinned in
// tests/onboarding-copy-baseline.json. A count may only go DOWN: a new
// offender fails with file:line, and a fixed one fails until its pin is
// lowered in the same change, so the slack can never be spent later.
// Regenerate the file only to lower it:
//   node -e "const s=require('./tests/helpers/onboarding-copy-scan');process.stdout.write(JSON.stringify(s.countByFile(s.scanScope()),null,2)+'\n')" > tests/onboarding-copy-baseline.json
// A deliberate exception (a retention policy, not a measurement) carries
// `copy-guard-ok: <reason>` in a comment on that line or the line above.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const scan = require('./helpers/onboarding-copy-scan');

const BASELINE_FILE = path.join(__dirname, 'onboarding-copy-baseline.json');
const BASELINE = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
// The baseline total on 2026-10-07 (origin/main 10bdbc5f). Lower it whenever
// the baseline goes down; raising it is the one edit this guard exists to stop.
const BASELINE_CEILING = 130; // 130 on 2026-11-24: the customer panel (dashboard, usage, account, billing, scan status, the scan terminal) moved onto the panel kit and dropped its 106 colour hits; 236 on 2026-11-17: FindingsPanel dropped its 23 colour hits for the glossy report kit; 259 on 2026-10-25: the support agent's ChatWidget rebuild dropped its 4 colour hits; 321 at landing; 302 after onboarding PR 8 (quickstart, github/setup); 291 after PR 3 (scanner progress and errors); 289 with PR 9 (NotifySignup hues gone); 263 measured 2026-10-23 with PR 12 (severity by shape on /playground and the preview) merged over PR 3/9 — /playground's last 9 colour hits and its typed duration are gone, so its entry is dropped

const CATEGORIES = ['colour', 'duration', 'percent', 'repo-count', 'vendor'];

function describeOffenders(offenders, rel, category) {
  return offenders.filter((o) => o.rel === rel && o.category === category)
    .map((o) => `  ${o.rel}:${o.line} [${o.match}] ${o.text}`).join('\n');
}

describe('onboarding copy guard', () => {
  const files = scan.scopeFiles();
  const offenders = scan.scanScope();
  const counts = scan.countByFile(offenders);

  it('the scope is populated (anti-vacuity)', () => {
    assert.ok(files.length >= 40, `expected at least 40 onboarding files, got ${files.length}`);
    for (const must of ['website/app/page.tsx', 'website/app/playground/page.tsx', 'website/app/login/page.tsx',
      'website/app/dashboard/page.tsx', 'website/app/github/installed/page.tsx', 'website/app/components/Navbar.tsx']) {
      assert.ok(files.includes(must), `${must} must be in the onboarding scope`);
    }
  });

  it('reports the baseline count', (t) => {
    const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, offenders.filter((o) => o.category === c).length]));
    t.diagnostic(`onboarding copy offenders: ${scan.total(counts)} (baseline ${scan.total(BASELINE)}, ceiling ${BASELINE_CEILING}) ${JSON.stringify(byCategory)}`);
    assert.ok(scan.total(BASELINE) <= BASELINE_CEILING,
      `the baseline total ${scan.total(BASELINE)} is above the ceiling ${BASELINE_CEILING}: the baseline only goes down`);
  });

  it('every baseline entry names a file in scope and a known category', () => {
    for (const [rel, byCat] of Object.entries(BASELINE)) {
      assert.ok(files.includes(rel), `baseline names ${rel}, which is not in the onboarding scope (moved or deleted? drop its entry)`);
      for (const c of Object.keys(byCat)) assert.ok(CATEGORIES.includes(c), `unknown category "${c}" for ${rel}`);
    }
  });

  it('no new offender: no file and category above its pinned count', () => {
    const { grew } = scan.compareToBaseline(counts, BASELINE);
    assert.deepEqual(grew.map((g) => `${g.rel} ${g.category}: ${g.now} > ${g.pinned}\n${describeOffenders(offenders, g.rel, g.category)}`), []);
  });

  it('a fixed offender lowers its pin in the same change', () => {
    const { shrank } = scan.compareToBaseline(counts, BASELINE);
    assert.deepEqual(shrank.map((s) => `${s.rel} ${s.category}: now ${s.now}, pinned ${s.pinned} — lower the pin in ${path.basename(BASELINE_FILE)}`), []);
  });
});

// -----------------------------------------------------------------------------
// Controls: each category fires on a real offender added to a fixture copy of
// an in-scope page, and stays quiet on the idiom beside it.
// -----------------------------------------------------------------------------
describe('onboarding copy guard: control pairs', () => {
  const REL = 'website/app/login/page.tsx';
  const original = fs.readFileSync(path.join(scan.ROOT, REL), 'utf8');
  const baseCounts = scan.countByFile(scan.scanSource(REL, original));
  const pinned = { [REL]: baseCounts[REL] || {} };

  function categoriesAdded(lines) {
    const fixture = `${original}\n${lines.join('\n')}\n`;
    const { grew } = scan.compareToBaseline(scan.countByFile(scan.scanSource(REL, fixture)), pinned);
    return grew.map((g) => g.category).sort();
  }

  const FIRE = {
    colour: ['<p className="text-red-600">Failed</p>', '<span className="hover:bg-amber-50/50">!</span>',
      '<div className="border-l-yellow-400" />', '<b className="text-danger">x</b>', '<i style={{ color: "var(--v2-warn)" }} />',
      '<em className="bg-emerald-500">ok</em>'],
    vendor: ['<p>Powered by Claude</p>', '<p>Deep review runs on Sonnet 5</p>', '<p>OpenAI second opinion</p>'],
    percent: ['<p>94.1% precision on the corpus</p>', '<p>99 percent of findings are real</p>'],
    'repo-count': ['<p>0 blocking on 5 repos</p>', '<p>measured on 19 pinned repositories we do not control</p>', '<p>1,200+ repositories protected</p>'],
    duration: ['<p>First result in under 10 seconds</p>', '<p>repo &lt; 60 s, site &lt; 60 s</p>', '<p>Takes 3 min</p>', '<p>done in 3.1s</p>'],
  };
  for (const [category, lines] of Object.entries(FIRE)) {
    for (const line of lines) {
      it(`fires "${category}" on: ${line}`, () => {
        assert.deepEqual(categoriesAdded([line]), [category]);
      });
    }
  }

  const QUIET = [
    '<div className="w-[50%] h-[37%] text-[var(--v2-fg)] bg-accent" />',
    '<div style={{ width: "100%", transition: "opacity 300ms" }} />',
    '<svg><rect width="100%" height="40" /><stop offset="50%" /></svg>',
    '<p>{pct}% of checks passed</p>',
    '<p>{repoCount} repositories, {seconds} s</p>',
    '<p className="text-success">passed</p>',
    'const x = askClaude(anthropicApiUrl);',
    '<p>Set ANTHROPIC_API_KEY to use your own key</p>',
    '// a Claude note in a comment is not rendered',
    '{/* 94.1% on 5 repos in 10 seconds, text-red-500 — a JSX comment */}',
    '<p>This link keeps the result 48 h</p> {/* copy-guard-ok: retention policy, not a measurement */}',
    '<p>Report-only for 14 days</p>',
    '<div className="duration-300 delay-150 h-10 w-24" />',
  ];
  for (const line of QUIET) {
    it(`stays quiet on: ${line}`, () => {
      assert.deepEqual(categoriesAdded([line]), []);
    });
  }

  it('the exception marker needs a reason', () => {
    assert.deepEqual(categoriesAdded(['<p>Takes 3 min</p> {/* copy-guard-ok: */}']), ['duration']);
  });
});
