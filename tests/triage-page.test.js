"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "website/app/admin/triage");
const PAGE_PATH = path.join(DIR, "page.tsx");
// The page is split by job (admin screens A): the form and the data flow stay
// in page.tsx, the result view is VerdictCard.tsx and LayerCards.tsx, the
// plain-text export is triage-copy.ts and the payload shapes triage-types.ts.
const FILES = ["page.tsx", "VerdictCard.tsx", "LayerCards.tsx", "FleetIntelligencePanel.tsx", "triage-copy.ts", "triage-types.ts"].map((f) => path.join(DIR, f));
const read = (f) => fs.readFileSync(path.join(DIR, f), "utf8");
const ALL = FILES.map((f) => fs.readFileSync(f, "utf8")).join("\n");

// Static-source assertions only — same approach as
// tests/hn-launch-dashboard-api.test.js. We can't execute the .tsx
// in node:test, so we lock the file's shape.

test("triage page: file exists", () => {
  assert.ok(fs.existsSync(PAGE_PATH), `expected page at ${PAGE_PATH}`);
});

test('triage page: starts with "use client"', () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  // First non-empty line should be the "use client" directive
  // (split on \r?\n — git checks out CRLF on Windows and \r broke the $ anchor)
  const firstLine = src.split(/\r?\n/).find((l) => l.trim().length > 0);
  assert.match(String(firstLine), /^"use client";?$/);
});

test("triage page: imports useState from react", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /import\s*\{[^}]*\buseState\b[^}]*\}\s*from\s*["']react["']/);
});

test("triage page: POSTs to /api/admin/triage", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /["']\/api\/admin\/triage["']/);
  assert.match(src, /method:\s*["']POST["']/);
});

test("triage page: renders all three layer sections (source, server, browser)", () => {
  // The layer grid iterates SCANNED_LAYERS, the one list of the three
  const types = read("triage-types.ts");
  assert.match(types, /SCANNED_LAYERS\s*=\s*\["source", "server", "browser"\]/);
  assert.match(read("LayerCards.tsx"), /SCANNED_LAYERS\.map/);
  // And the typed shape declares all three under layers.{source,server,browser}
  assert.match(types, /layers:\s*\{[\s\S]*source:[\s\S]*server:[\s\S]*browser:/);
});

test("triage page: renders verdict headline, rationale, and recommendedNext", () => {
  const src = read("VerdictCard.tsx");
  assert.match(src, /verdict\.headline/);
  assert.match(src, /verdict\.rationale/);
  assert.match(src, /verdict\.recommendedNext/);
});

test("triage page: has a Copy markdown button using the clipboard API", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(read("VerdictCard.tsx"), /Copy markdown/);
  // One copy definition (website/app/lib/clipboard.ts), which reports a refused copy.
  assert.match(src, /await copyText\(/);
  // Has a copy handler
  assert.match(src, /handleCopy/);
});

test("triage page: mobile-responsive — uses sm: / md: Tailwind breakpoints", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /\bsm:/);
  // Specifically: the layer grid stacks on mobile, three-col on md
  assert.match(read("LayerCards.tsx"), /grid-cols-1[^"']*md:grid-cols-3/);
  assert.match(read("triage.css"), /@media \(max-width: 900px\)/);
});

test("triage page: NO eslint-disable directives in the file", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.doesNotMatch(src, /eslint-disable/);
});

test("triage page: handles the 401 case explicitly with an auth message", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /status\s*===\s*401/);
  assert.match(src, /Not authenticated/i);
  assert.match(src, /\/admin/);
});

test("triage page: disables the submit button while loading", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  // disabled={loading || ...} on the submit button
  assert.match(src, /disabled=\{loading/);
  // And the in-flight label
  assert.match(src, /Triaging/);
});

test("triage page: posts repoUrl + liveUrl in JSON body, serverUrl optional", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(src, /repoUrl/);
  assert.match(src, /liveUrl/);
  assert.match(src, /serverUrl/);
  assert.match(src, /JSON\.stringify\(/);
  // Content-Type header
  assert.match(src, /["']Content-Type["']\s*:\s*["']application\/json["']/);
});

test("triage page: the six layers are lit pills, state is a mark and a word, no hue utility names a layer", () => {
  // Replaces the light-theme layer badges (blue/red/amber/purple 100/800). The
  // admin is one dark palette (DESIGN.md): the layer a verdict names is the lit pill,
  // a layer or finding that failed is the found mark with its word.
  const card = read("VerdictCard.tsx");
  assert.match(card, /LAYERS\.map/);
  assert.match(card, /data-on=\{verdict\?\.layer === layer/);
  assert.match(card, /aria-current/);
  const layers = read("LayerCards.tsx");
  assert.match(layers, /StatusLabel kind=\{layer\.ok \? "pass" : "failed"\}/);
  assert.match(layers, /"Failed to run"/);
  assert.match(layers, /error: "blocker"/);
  assert.match(read("triage-types.ts"), /LAYERS: readonly Layer\[\] = \["source", "server", "browser", "build", "mixed", "unknown"\]/);
  assert.doesNotMatch(ALL, /\b(?:bg|text|border|ring)-(?:red|amber|orange|yellow|rose|pink|green|emerald|blue|purple|indigo|violet)-\d/);
});

test("triage page: every file stays under 300 lines", () => {
  for (const f of FILES) {
    const lineCount = fs.readFileSync(f, "utf8").split("\n").length;
    assert.ok(lineCount < 300, `${path.basename(f)}: expected <300 lines, got ${lineCount}`);
  }
});

// ---------- per-module breakdown + show-all toggle (added 2026-06-01) ----------

test("triage page: renders modulesBrief — the per-module breakdown", () => {
  const src = read("LayerCards.tsx");
  assert.match(src, /modulesBrief/);
  assert.match(src, /Module breakdown/);
  // Each row shows the issue count
  assert.match(src, /m\.issues/);
});

test("triage page: has a Show-all-findings expander when topFindings.length > 5", () => {
  const src = read("LayerCards.tsx");
  // expanded state map keyed by layer
  assert.match(src, /expanded/);
  assert.match(src, /setExpanded/);
  // The visible button label
  assert.match(src, /Show all/);
  assert.match(src, /Show top 5/);
  // The slice respects the open flag the layer's expanded entry feeds
  assert.match(src, /open=\{Boolean\(expanded\[key\]\)\}/);
  assert.match(src, /slice\(0, open \? layer\.topFindings\.length : 5\)/);
});

test("triage page: has Copy-all-findings button + handler", () => {
  const page = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(page, /handleCopyAll/);
  assert.match(read("VerdictCard.tsx"), /Copy all findings/);
  // It copies plain text (not the markdown) so verdict + every layer is captured
  assert.match(page, /copy\(triageCopyText\(result\), "all"\)/);
  assert.match(page, /await copyText\(/);
  const copy = read("triage-copy.ts");
  assert.match(copy, /topFindings/);
  assert.match(copy, /modulesBrief/);
});

const TRIAGE = {
  ok: true,
  triagedAt: "2026-11-17T01:00:00.000Z",
  durationMs: 42500,
  inputs: { repoUrl: "r", liveUrl: "l", serverUrl: "s" },
  verdict: { layer: "server", confidence: "high", headline: "It is the server", rationale: "5xx on every probe", recommendedNext: "Restart the unit" },
  layers: {
    source: { ok: true, totalIssues: 3, failedModules: 1, topFindings: [{ module: "errorSwallow", severity: "warning", detail: "empty catch" }], modulesBrief: [{ name: "errorSwallow", status: "failed", issues: 1 }] },
    server: { ok: false, totalIssues: 0, failedModules: 0, topFindings: [], error: "timeout" },
    browser: { ok: true, totalIssues: 1, failedModules: 0, topFindings: [] },
  },
  markdown: "# md",
};

test("triage copy: the plain-text export names the verdict, every layer, every module and every finding (control pair)", () => {
  const { triageCopyText } = require(path.join(DIR, "triage-copy.ts"));
  const text = triageCopyText(TRIAGE);
  // The lines that must be there
  assert.match(text, /^Triage verdict: SERVER \(high confidence\)$/m);
  assert.match(text, /\[SOURCE\] ran successfully/);
  assert.match(text, /\[SERVER\] failed: timeout/);
  assert.match(text, /- errorSwallow \(failed\): 1 issue$/m);
  assert.match(text, /\[warning\] errorSwallow: empty catch/);
  assert.match(text, /Triaged at 2026-11-17T01:00:00.000Z \(42.5s\)/);
  // The idiom beside it that must stay quiet: a layer with no findings lists none, and no markdown leaks in
  const browser = text.slice(text.indexOf("[BROWSER]"));
  assert.doesNotMatch(browser, /Findings:/);
  assert.doesNotMatch(browser, /Module breakdown:/);
  assert.doesNotMatch(text, /^#/m);
});

test("triage page: a layer that failed to run shows no counts (control pair)", () => {
  const src = read("LayerCards.tsx");
  // The line that must be there: a layer that ran prints its counts.
  assert.match(src, /\{layer\.ok && \(\s*<p className="gt-tr-counts">[\s\S]*?issues[\s\S]*?failed modules/);
  // The idiom beside it that must stay quiet: no unguarded counts line, and no "No findings returned" for a failed layer.
  assert.equal((src.match(/gt-tr-counts/g) || []).length, 1, "one counts line, and it is guarded");
  assert.match(src, /noDetail && layer\.ok/);
});

test("triage page: dark glass, not the retired light slab: one glass card per part, no light utilities", () => {
  // Replaces the light-theme assertions (bg-gray-50, bg-white shadow-sm): the admin is dark only.
  const page = fs.readFileSync(PAGE_PATH, "utf8");
  assert.match(page, /className="gt-panel"/);
  assert.match(read("VerdictCard.tsx"), /className="gt-panel gt-tr-verdict"/);
  assert.match(read("FleetIntelligencePanel.tsx"), /className="gt-panel gt-tr-fleet"/);
  assert.doesNotMatch(ALL, /\bbg-(?:white|black|gray-\d+|slate-\d+)\b|\btext-gray-\d+|\bborder-gray-\d+|\bshadow-sm\b/);
  assert.doesNotMatch(page, /<nav[\s>]/, "the shell owns navigation; the page draws none");
});

test("triage page: a source that was not read says so; the fleet panel has loading, failed, not-checked, empty and found states", () => {
  const src = read("FleetIntelligencePanel.tsx");
  assert.match(src, /Reading the fleet signatures/);
  assert.match(src, /No number is shown because none was read/);
  assert.match(src, /Not checked — \{data\.note\}/);
  assert.match(src, /No fleet data yet/);
  assert.match(src, /data\.signatures\.map/);
  assert.doesNotMatch(src, /style=\{\{ width/, "no bar chart: a count is a figure");
});
