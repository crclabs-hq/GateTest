'use strict';

// A customer page or component never prints a raw engine module id where a customer label exists
// (website/app/lib/module-label.js is the one home). Two checks, both parsed with the TypeScript compiler:
//   1. JSX text/attributes and template text that print `.module`, `.moduleId` or `moduleName` without moduleLabel().
//   2. Prose strings (with spaces), JSX text, and customer-visible JSX attributes in pages and catalogues that
//      contain a raw registry module id in camelCase (`authBypass`), kebab-case (`auth-bypass`), or
//      snake_case (`auth_bypass`), all derived directly from `src/core/registry.js` (`BUILT_IN_MODULES`).
// CLI output samples and ignore-file syntax legitimately show the id (it is what a customer types in
// .gatetestignore); those files/matches are listed with the reason, and an entry that matches nothing fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  WEB,
  OPERATOR,
  CODE_SAMPLES,
  ALLOWED_MATCHES,
  walk,
  printedIds,
  proseIds,
} = require('./helpers/module-id-printing');

const files = walk(path.join(WEB, 'app'))
  .map((f) => ({ f, rel: path.relative(WEB, f) }))
  .filter(({ rel }) => !OPERATOR.test(rel));

test('positive controls: the checks flag a printed .module and raw ids in camelCase, kebab-case, and snake_case, and pass routed/ordinary forms', () => {
  assert.equal(printedIds('export const A = ({ f }) => <span>{f.module}</span>;', 'x.tsx').length, 1);
  assert.equal(printedIds('export const A = ({ f }) => <span>{`${f.module} · ${f.rule}`}</span>;', 'x.tsx').length, 1);
  assert.equal(printedIds('export const A = ({ f }) => <span>{moduleLabel(f.module)}</span>;', 'x.tsx').length, 0);
  assert.equal(printedIds('export const A = ({ f }) => <li key={f.module}>x</li>;', 'x.tsx').length, 0, 'a key is not printed');
  assert.equal(printedIds('export const A = ({ f }) => <span>{f.module ?? "x"}</span>;', 'x.tsx').length, 1, 'a ?? fallback');
  assert.equal(printedIds('export const A = ({ f }) => <span>{f.module.toUpperCase()}</span>;', 'x.tsx').length, 1, 'a method call on it');
  assert.equal(printedIds('export const A = ({ f }) => <span>{[f.module].join(", ")}</span>;', 'x.tsx').length, 1, 'an array join');
  assert.equal(printedIds('export const A = ({ f }) => <span>{f.module === "x" ? "a" : "b"}</span>;', 'x.tsx').length, 0, 'a comparison is not printed');

  // Positive controls: camelCase ids fail
  assert.equal(proseIds('export const A = () => <code>nPlusOne</code>;', 'x.tsx').length, 1, 'JSX text that is a bare camelCase id');
  assert.equal(proseIds('export const A = () => <p>The authBypass check ran.</p>;', 'x.tsx').length, 1, 'camelCase authBypass in JSX prose');
  assert.equal(proseIds('export const L = { "syntax, lint, codeQuality": "x" };', 'x.ts').length, 0, 'an object key is not printed');
  assert.equal(proseIds('export const L = { k: "syntax, lint, codeQuality" };', 'x.ts').length, 1, 'the same text as a value is');
  assert.equal(proseIds('export const t = "Yes. The nPlusOne module covers Prisma.";', 'x.ts').length, 1);
  assert.equal(proseIds('export const t = "nPlusOne";', 'x.ts').length, 0, 'a bare id with no prose is data');

  // Positive controls: kebab-case ids fail
  assert.equal(proseIds('export const A = () => <p>The auth-bypass check ran.</p>;', 'x.tsx').length, 1, 'kebab-case auth-bypass in JSX prose');
  assert.equal(proseIds('export const A = () => <code>cve-feed</code>;', 'x.tsx').length, 1, 'kebab-case cve-feed in JSX text');
  assert.equal(proseIds('export const t = "The cve-feed check flags known CVEs.";', 'x.ts').length, 1, 'kebab-case cve-feed in prose string');
  assert.equal(proseIds('export const t = "The code-quality module checks complexity.";', 'x.ts').length, 1, 'compound naming a module still fails');
  assert.equal(proseIds('export const A = () => <code>code-quality</code>;', 'x.tsx').length, 1, 'bare JSX compound id still fails');
  assert.equal(proseIds('export const A = () => <button aria-label="Run auth-bypass now">Go</button>;', 'x.tsx').length, 1, 'visible JSX attribute fails');
  assert.equal(proseIds('export const t = "Run gatetest --suite no-slop to enable auth-bypass.";', 'x.ts').length, 1, 'a CLI flag earlier in a string never masks a leak later in it');

  // Positive controls: snake_case ids fail
  assert.equal(proseIds('export const A = () => <p>The auth_bypass check ran.</p>;', 'x.tsx').length, 1, 'snake_case auth_bypass in JSX prose');
  assert.equal(proseIds('export const A = () => <code>cve_feed</code>;', 'x.tsx').length, 1, 'snake_case cve_feed in JSX text');
  assert.equal(proseIds('export const t = "The code_quality check ran.";', 'x.ts').length, 1, 'snake_case code_quality fails unconditionally');

  // Negative controls: ordinary English phrasing, routes, CSS classes, and CLI flags stay quiet
  assert.equal(proseIds('export const A = () => <p>Checks authentication bypass, CVE feed, and real-time check results.</p>;', 'x.tsx').length, 0, 'ordinary English phrasing stays quiet');
  assert.equal(proseIds('export const A = () => <a href="/no-slop">Details</a>;', 'x.tsx').length, 0, 'a route URL href="/no-slop" stays quiet');
  assert.equal(proseIds('export const A = () => <p>Visit /no-slop or /modules/auth-bypass for details.</p>;', 'x.tsx').length, 0, 'route paths inside prose stay quiet');
  assert.equal(proseIds('export const A = () => <div className="flex auth-bypass-card no-slop">ok</div>;', 'x.tsx').length, 0, 'CSS class names stay quiet');
  assert.equal(proseIds('export const t = "Pre-merge gate in CI: gatetest --suite no-slop --diff";', 'x.ts').length, 0, 'CLI --suite flag stays quiet');
  assert.equal(proseIds('export const t = "Run gatetest --module auth-bypass on your repo.";', 'x.ts').length, 0, 'CLI --module flag stays quiet');
  assert.equal(proseIds('export const A = () => <p>GateTest is a code-quality and security scanner with cross-browser diffs.</p>;', 'x.tsx').length, 0, 'ordinary English compounds stay quiet');
});

test('no page or component prints a raw module id (.module / .moduleId / moduleName) without moduleLabel', () => {
  const bad = [];
  for (const { f, rel } of files) for (const hit of printedIds(fs.readFileSync(f, 'utf8'), f)) bad.push(`${rel}:${hit}`);
  assert.deepEqual(bad, []);
});

test('no page copy names a module by its camelCase, kebab-case, or snake_case id (code samples excepted, with reasons)', () => {
  const allowed = new Set(CODE_SAMPLES.map((c) => c.file));
  const matchedAllowed = new Set();
  const bad = [];
  for (const { f, rel } of files) {
    if (allowed.has(rel)) continue;
    for (const hit of proseIds(fs.readFileSync(f, 'utf8'), f, { rel, matchedAllowed })) bad.push(`${rel}:${hit}`);
  }
  assert.deepEqual(bad, []);
  for (const c of CODE_SAMPLES) {
    assert.ok(proseIds(fs.readFileSync(path.join(WEB, c.file), 'utf8'), c.file).length > 0, `${c.file} no longer shows an id: remove it from the list`);
  }
  for (const a of ALLOWED_MATCHES) {
    assert.ok(matchedAllowed.has(a), `${a.file} (${a.token}) no longer matches: remove it from ALLOWED_MATCHES`);
  }
});
