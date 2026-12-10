// =============================================================================
// Issue #651 (N2 partial, Tallrig re-walk 2 on #647) — the badge's "no scan
// on record" copy
// =============================================================================
// /badge/:owner/:repo answered "not scanned yet" for a repo the free scan at
// /playground had just graded. That happened because playground scans have
// nowhere server-side to persist to: the `?s=` permalink in
// website/app/playground/page.tsx encodes the whole result CLIENT-SIDE
// (base64 JSON — see encodeShareData there) and neither
// website/app/api/playground/scan/route.ts nor its /stream sibling writes a
// row anywhere. There is no free-scan store the badge route could read even
// if it wanted to — this test pins that fact so a future session does not
// "fix" the badge by inventing a read path to a store that doesn't exist.
//
// The chosen fix is the honest copy change: the badge no longer claims the
// repo was "not scanned yet" (false for a repo the customer just watched get
// graded) — it says a free scan doesn't produce a badge and names what does.
//
// Two things are pinned:
//   1. The route source truly has no read path into a free-scan store (the
//      premise for the copy-only fix — if this ever changes, this test's
//      first assertion should be revisited, not silently left green).
//   2. The rendered "no scan on record" badge's own text/tooltip.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BADGE_ROUTE = 'website/app/badge/[owner]/[repo]/route.ts';
const PLAYGROUND_SCAN_ROUTE = 'website/app/api/playground/scan/route.ts';
const PLAYGROUND_STREAM_ROUTE = 'website/app/api/playground/scan/stream/route.ts';

describe('premise: playground/free scans have no server-side store', () => {
  it('neither playground scan route writes to the DB', () => {
    for (const rel of [PLAYGROUND_SCAN_ROUTE, PLAYGROUND_STREAM_ROUTE]) {
      const src = read(rel);
      assert.doesNotMatch(src, /getDb\(/, `${rel} must not persist a free scan (no store for the badge to read)`);
    }
  });

  it('the share/permalink carries the result in the URL (signed since 2026-10-04), not in a store', () => {
    // Still no server-side store: the link IS the result, now signed by the
    // server that ran the scan (lib/share-token.js) so it cannot be forged.
    const src = read('website/app/playground/page.tsx');
    assert.match(src, /\/playground\?s=\$\{result\.shareToken\}/, 'the permalink carries the signed token');
    assert.doesNotMatch(read(PLAYGROUND_STREAM_ROUTE), /getDb\(/);
  });
});

describe('/playground page — ONE badge statement (issue #651; onboarding PR 3)', () => {
  // Until onboarding PR 3 (docs/onboarding-audit/05-synthesis.md §7) the page
  // said two contradicting things: a note by the share link ("this free scan
  // doesn't update a badge") and the badge card ("Shows your live GateTest
  // grade — updates after every scan"). It now says one, the badge's own.
  const src = read('website/app/playground/page.tsx');
  const m = src.match(/const BADGE_STATEMENT = "([^"]+)";/);

  it("defines the statement once, and it is the badge route's own truth: account scans only", () => {
    assert.ok(m, 'BADGE_STATEMENT is gone');
    assert.match(m[1], /account scan/);
    assert.match(m[1], /free scan does not update it/);
  });

  it('renders it exactly once, inside the badge card', () => {
    assert.strictEqual((src.match(/\{BADGE_STATEMENT\}/g) || []).length, 1);
    const idx = src.indexOf('Add a badge to your README');
    assert.ok(idx > 0, 'badge card heading not found');
    assert.ok(src.slice(idx, idx + 300).includes('{BADGE_STATEMENT}'), 'the statement is not in the badge card');
  });

  it('control: the contradicting copy is gone, and no second badge statement sits by the share link', () => {
    assert.doesNotMatch(src, /updates after every scan/);
    assert.doesNotMatch(src, /Add a live badge/);
    assert.doesNotMatch(src, /doesn&apos;t update a badge/);
  });

  it('stays vendor-neutral (no AI vendor or model name)', () => {
    assert.doesNotMatch(m[1], /claude|anthropic|gpt|openai/i);
  });
});

describe('/badge/:owner/:repo — honest copy when there is no account scan on record', () => {
  const src = read(BADGE_ROUTE);

  it('no longer claims the repo was "not scanned yet"', () => {
    assert.doesNotMatch(src, /not scanned yet/i, 'that phrasing reads as false for a repo the free scan just graded');
  });

  it('names the free-scan gap and points at an account scan', () => {
    assert.match(src, /free scan[\s\S]*?does not appear on a badge/i);
    assert.match(src, /account scan/i);
    assert.match(src, /siteUrl\('\/playground'\)/);
  });

  it('the no-scan badge helper is used for every "nothing to show" path', () => {
    // GT-C.26: missing params, non-public repository and empty result collapse into one gate
    // (loadPublicScanRow returns no row for all three), so: the definition, the no-row return, the DB-error catch.
    const calls = src.match(/needsAccountScanBadge\(/g) || [];
    assert.strictEqual(calls.length, 3, `expected the definition plus 2 call sites, got ${calls.length} occurrences`);
    assert.match(src, /if \(verdict\.state === "not_public" \|\| !scan\) return new NextResponse\(needsAccountScanBadge\(/, 'the no-row path must draw the neutral badge');
    assert.match(src, /catch \{[\s\S]*?needsAccountScanBadge\(/, 'the DB-error path must draw the neutral badge');
  });
});

const TS_COMPILER_PATH = path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js');

/**
 * The badge helper itself is TypeScript inside a Next route (same situation
 * as tests/score-badge-semantics.test.js). Rather than hand-strip TS syntax
 * (parameter types, `as` casts) with regexes — fragile the moment the
 * signature grows — this transpiles the two small source files with the
 * `typescript` package already vendored under website/node_modules (same
 * technique as tests/gluecron-client-resolve-sha.test.js), then extracts the
 * plain-JS functions by brace-balancing and evaluates them with their one
 * real dependency (renderBadge, which needsAccountScanBadge calls) and
 * siteUrl stubbed — so this proves the actual shipped string, not a
 * reimplementation of it.
 */
function loadNeedsAccountScanBadge() {
  assert.ok(fs.existsSync(TS_COMPILER_PATH), `typescript compiler not found at ${TS_COMPILER_PATH} — recreate the website/node_modules junction first`);
  const ts = require(TS_COMPILER_PATH);
  const toJs = (tsSrc) =>
    ts.transpileModule(tsSrc, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;

  const badgeSvgJs = toJs(read('website/app/lib/badge-svg.ts'));
  const escapeXmlSrc = extractFunction(badgeSvgJs, 'function escapeXml');
  const renderBadgeSrc = extractFunction(badgeSvgJs, 'function renderBadge');

  const routeJs = toJs(read(BADGE_ROUTE));
  const helperSrc = extractFunction(routeJs, 'function needsAccountScanBadge');
  const greySrc = extractFunction(routeJs, 'function greyBadge');
  // needsAccountScanBadge calls greyBadge, which is a second route function: without it the describe
  // below threw `greyBadge is not defined` while collecting (found 2026-11-14 by the stricter runner verdict).
  // The helper reads the route's own colour constant (GREY). Until 2026-10-15
  // it was missing here, the describe below threw while collecting, and its
  // four checks never ran while the file still reported 0 failures.
  const greyDecl = routeJs.match(/^const GREY = [^;]+;$/m);
  assert.ok(greyDecl, 'the route no longer declares GREY — update this wiring');

  // The transpiled route calls its imports as `(0, badge_svg_1.renderBadge)(...)`
  // / `(0, site_url_1.siteUrl)(...)` (TS's commonjs emit for named imports) —
  // those exact aliases are what needs to be in scope, wrapping the real
  // renderBadge/escapeXml so this proves the actual rendered string.
  const wiring = `
    ${greyDecl[0]}
    ${escapeXmlSrc}
    ${renderBadgeSrc}
    ${greySrc}
    const badge_svg_1 = { renderBadge: renderBadge };
    const site_url_1 = { siteUrl: function (p) { return 'https://gatetest.io' + (p || ''); } };
  `;

  // eslint-disable-next-line no-new-func
  return new Function(`${wiring}\n${helperSrc}\nreturn needsAccountScanBadge;`)();
}

/** Extract one top-level function's full text by brace-balancing from its `function` keyword. Expects plain JS (post-TS-transpile) input. */
function extractFunction(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start !== -1, `${marker} not found — was it renamed?`);
  const open = src.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.ok(end !== -1, `could not find the end of ${marker}`);
  return src.slice(start, end);
}

describe('needsAccountScanBadge() — rendered output', () => {
  const needsAccountScanBadge = loadNeedsAccountScanBadge();
  const svg = needsAccountScanBadge('someowner', 'somerepo');

  it('renders an SVG badge, not an error', () => {
    assert.match(svg, /^<svg /);
  });

  it('never says the repo was not scanned', () => {
    assert.doesNotMatch(svg, /not scanned yet/i);
  });

  it('names the free-scan gap and the account-scan path, with the playground link', () => {
    assert.match(svg, /free scan/i);
    assert.match(svg, /account scan/i);
    assert.match(svg, /https:\/\/gatetest\.io\/playground/);
  });

  it('mentions the actual owner/repo', () => {
    assert.match(svg, /someowner\/somerepo/);
  });
});
