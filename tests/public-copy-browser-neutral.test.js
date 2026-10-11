// =============================================================================
// WEBSITE COPY IS BROWSER-TOOLING-NEUTRAL — the site sells capability, not
// plumbing (Craig 2026-10-11: internal tooling names in product copy "doesn't
// make us look good").
// =============================================================================
// Rule: the WEBSITE never leans on the name of the browser-automation library
// the engine drives ("Playwright", "Puppeteer"). The site says what the
// product does — "drives a real browser", "clicks every button", "captured by
// a real Chromium" — never which library does the driving. This is the same
// posture as tests/public-copy-vendor-neutral.test.js takes for AI vendors,
// scoped to the browser layer.
//
// What this rule is NOT:
//   - It is NOT a ban on browser ENGINE names. Chromium / Firefox / WebKit are
//     capability facts a customer needs ("diffs rendering across Chromium,
//     Firefox, and WebKit"; "console output captured by a real Chromium").
//     An engine name says what we test; a library name says how we built it.
//   - It does NOT cover the CLI, the MCP server, the READMEs or the Action.
//     There the customer must install the dependency on their own machine, so
//     requirement statements and install commands ("npm install playwright",
//     "npx playwright install chromium", "Playwright storage-state JSON")
//     are instructions, not positioning — exactly like ANTHROPIC_API_KEY in
//     the vendor-neutral guard's allowlist.
//   - It does NOT rename rule/check identities (`runtime-errors:
//     playwright-missing`, `chaos:playwright-unavailable`). Those are finding
//     ids; renaming them breaks customers' baselines and .gatetestignore
//     lines (src/core/rule-identity.js).
//
// Deliberate allowlist (every entry has a reason; add only with one):
//   - The customer's OWN tooling named as something we ingest or replace
//     ("Runs your existing Cypress/Playwright suites inside the gate") —
//     that is their stack, not our plumbing.
//   - Package-name DATA (the supply-chain watchlist, dependency fingerprint
//     matchers, the triage correlator's message regex) — identifiers, not
//     prose.
//   - Check-id references in code comments (`runtime-errors:
//     playwright-missing`) — identity, see above.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The strict surface: what a visitor reads on gatetest.io.
const SCOPE_DIRS = ['website/app', 'website/public'];
// Internal libs are excluded like the vendor guard does, except the ones a
// customer actually reads through the product; e2e specs and configs are dev
// tooling, never served.
const EXCLUDE = [
  /^website\/app\/lib\//,
  /^website\/app\/api\//,
  /^website\/app\/admin\//,
  /^website\/app\/legal\//,
  /^website\/app\/trust\//,
  /^website\/e2e\//,
  /^website\/app\/data\/changelog\.json$/,
  /\.(png|jpg|jpeg|ico|svg|woff2?|lock)$/,
];
// Customer-readable lib files added back, same set the vendor guard names.
const SCOPE_FILES = [
  'website/app/lib/chat-system-prompt.js', // the chat widget's self-description
];
const SCAN_EXT = /\.(tsx?|jsx?|mjs|cjs|md|txt|json|yml|yaml|html|xml)$/;

const FORBIDDEN = /\b(playwright|puppeteer)\b/i;

// Exact substrings removed before the forbidden regex runs.
const GLOBAL_ALLOW = [
  // Package-name data: the supply-chain watchlist names npm packages.
  '"puppeteer", "playwright", "cypress"',
];
const PER_FILE_ALLOW = {
  // The customer's own e2e stack, named as what we ingest — not our plumbing.
  'website/app/components/HomeKills.tsx': ['Cypress/Playwright suites'],
  // The chat FAQ quotes the EXACT report string a customer pastes when asking
  // for help ("Playwright not available" is what the engine's runtime-errors
  // module prints when no browser is installed). Support content must
  // recognise the message verbatim; rewording the quote here would break the
  // match while the engine still prints it.
  'website/app/lib/chat-system-prompt.js': ['"Playwright not available"'],
  // A dated measurement record: the comment documents HOW the 44-dropped-
  // frames number was measured (iPad Pro 11 emulation, 2.5s scroll). Naming
  // the instrument is part of the record; rewriting it falsifies evidence
  // (same principle as the Sync Rule's "never rewrite dated evidence").
  'website/app/preview/_components/LiveRun.tsx': ['an iPad Pro 11 (WebKit) with Playwright'],
};

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const rel = path.relative(ROOT, p).split(path.sep).join('/');
    if (EXCLUDE.some((re) => re.test(rel))) continue;
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (SCAN_EXT.test(name)) out.push(rel);
  }
  return out;
}

describe('website copy is browser-tooling-neutral', () => {
  it('no website surface names the browser-automation library', () => {
    const files = [
      ...SCOPE_DIRS.flatMap((d) => walk(path.join(ROOT, d))),
      ...SCOPE_FILES,
    ];
    const offenders = [];
    for (const rel of files) {
      let src;
      try { src = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { continue; }
      for (const allow of GLOBAL_ALLOW) src = src.split(allow).join(' ');
      for (const allow of PER_FILE_ALLOW[rel] || []) src = src.split(allow).join(' ');
      src.split('\n').forEach((line, i) => {
        if (FORBIDDEN.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    assert.deepStrictEqual(
      offenders,
      [],
      `\nwebsite copy names the browser-automation library (say what it does, not what drives it):\n${offenders.join('\n')}`,
    );
  });

  it('control: the guard actually fires on a library name in prose', () => {
    // A positive control so a future refactor of the walker cannot make this
    // guard silently scan nothing (Doctrine #3).
    assert.match('clicks every button via Playwright', FORBIDDEN);
    assert.match('Puppeteer under the hood', FORBIDDEN);
    // And the engine-name policy: these must stay legal.
    assert.doesNotMatch('captured by a real Chromium', FORBIDDEN);
    assert.doesNotMatch('across Chromium, Firefox, and WebKit', FORBIDDEN);
  });
});
