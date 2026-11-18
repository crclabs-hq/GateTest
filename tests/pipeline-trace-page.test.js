"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const DIR = path.join(ROOT, "website/app/admin/pipeline-trace");
const PAGE_PATH = path.join(DIR, "page.tsx");
// The admin shell (issue #691) is the one place naming every section.
const ADMIN_SHELL_PATH = path.join(ROOT, "website/app/admin/AdminShell.tsx");
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");
const own = () => fs.readdirSync(DIR).filter((f) => /\.(tsx?|css)$/.test(f));

// The page was one 570-line file in a light theme. It is now a page plus
// panels in the glossy admin (DESIGN.md, 2026-11-16). Static-source assertions
// for what is stated in source, and the pure formatters and the copy builder
// run for real.

// ── harness: .ts through the vendored TypeScript, so nothing skips ──────────
const ts = require(path.join(ROOT, "website/node_modules/typescript/lib/typescript.js"));
function loadTs(file) {
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (id.startsWith(".") ? loadTs(path.resolve(path.dirname(file), id.endsWith(".ts") ? id : `${id}.ts`)) : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}
const fmt = loadTs(path.join(DIR, "formatters.ts"));
const copy = loadTs(path.join(DIR, "trace-copy.ts"));
const types = loadTs(path.join(DIR, "types.ts"));

const SAMPLE = {
  ok: true,
  tracedAt: "2026-11-17T01:00:00.000Z",
  durationMs: 2400,
  inputs: { repoUrl: "https://github.com/o/r", liveUrl: "https://example.com" },
  verdict: { layer: "deploy", confidence: "high", headline: "Deploy is behind CI", rationale: "CI built abc1234 but deploy runs 9f9f9f9.", recommendedNext: "Redeploy the CI build.", divergencePoint: "deploy-behind" },
  stages: [
    { name: "source", status: "in-sync", state: { ok: true, sha: "abc1234abc", shortSha: "abc1234", timestamp: "2026-11-17T00:00:00Z", ageMinutes: 30 } },
    { name: "ci", status: "in-sync", comparedTo: "source", state: { ok: true, sha: "abc1234abc", shortSha: "abc1234", timestamp: null, ageMinutes: 20, conclusion: "success", url: "https://ci.example/run/1" } },
    { name: "deploy", status: "behind", comparedTo: "ci", state: { ok: false, sha: "9f9f9f9", shortSha: "9f9f9f9", timestamp: null, ageMinutes: 1500, state: "failure", error: "deployment failed", details: ["env: production"] } },
    { name: "live", status: "unknown", comparedTo: "deploy", state: { ok: true, sha: null, shortSha: null, timestamp: null, ageMinutes: null } },
  ],
  commitDelta: { behind: 1, commits: [{ sha: "abc1234", message: "fix: thing", author: "dev" }] },
  markdown: "## Pipeline trace",
};

test("pipeline-trace page: file exists", () => {
  assert.ok(fs.existsSync(PAGE_PATH), `expected page at ${PAGE_PATH}`);
});

test('pipeline-trace page: starts with "use client"', () => {
  const src = read(PAGE_PATH);
  // split on \r?\n — git checks out CRLF on Windows and a trailing \r broke the $ anchor
  const firstLine = src.split(/\r?\n/).find((l) => l.trim().length > 0);
  assert.match(String(firstLine), /^"use client";?$/);
});

test("pipeline-trace page: imports useState from react", () => {
  assert.match(read(PAGE_PATH), /import\s*\{[^}]*\buseState\b[^}]*\}\s*from\s*["']react["']/);
});

test("pipeline-trace page: POSTs to /api/admin/triage/pipeline", () => {
  const src = read(PAGE_PATH);
  assert.match(src, /["']\/api\/admin\/triage\/pipeline["']/);
  assert.match(src, /method:\s*["']POST["']/);
});

test("pipeline-trace: all four stages (source, ci, deploy, live) in order, in the type, the order list and the drawn chain", () => {
  const typesSrc = read(DIR, "types.ts");
  assert.match(typesSrc, /StageName\s*=\s*["']source["']\s*\|\s*["']ci["']\s*\|\s*["']deploy["']\s*\|\s*["']live["']/);
  assert.deepEqual(types.STAGE_ORDER, ["source", "ci", "deploy", "live"]);
  const flow = read(DIR, "StageFlow.tsx");
  assert.match(flow, /source: "Source", ci: "CI", deploy: "Deploy", live: "Live"/);
  // The result draws them in canonical order even when the orchestrator's list is not.
  assert.match(read(DIR, "TraceResult.tsx"), /stageSlots\(result\.stages\)/);
  assert.match(typesSrc, /STAGE_ORDER\.map\(\(name\) => \(\{ name, stage: stages\.find/);
  const shuffled = [{ name: "live" }, { name: "source" }];
  assert.deepEqual(types.stageSlots(shuffled).map((s) => [s.name, Boolean(s.stage)]), [["source", true], ["ci", false], ["deploy", false], ["live", true]], "absent stages keep their place, unfilled");
});

test("pipeline-trace: renders verdict headline, rationale, recommendedNext, divergencePoint", () => {
  const src = read(DIR, "TraceResult.tsx");
  assert.match(src, /verdict\.headline/);
  assert.match(src, /verdict\.rationale/);
  assert.match(src, /verdict\.recommendedNext/);
  assert.match(src, /verdict\.divergencePoint/);
});

test("pipeline-trace: Copy all and Copy markdown are the shared CopyButton, which says 'Copy failed' when the clipboard refuses", () => {
  const src = read(DIR, "TraceResult.tsx");
  assert.match(src, /<CopyButton[^>]*label="Copy all"/);
  assert.match(src, /<CopyButton[^>]*label="Copy markdown"/);
  assert.match(src, /text=\{traceCopyAll\(result\)\}/);
  assert.match(src, /text=\{result\.markdown\}/);
  // One copy definition (lib/clipboard.ts) behind the shared button: a refused copy reports itself.
  assert.match(read(ROOT, "website/app/admin/_ui/CopyId.tsx"), /await copyText\(text\)[\s\S]{0,200}"failed"/);
  assert.doesNotMatch(src, /navigator\.clipboard/);
});

test("pipeline-trace: 'Copy all' flattens the verdict, every stage and every stage's details (run for real)", () => {
  const text = copy.traceCopyAll(SAMPLE);
  assert.match(text, /^Pipeline trace verdict: DEPLOY \(high confidence\)/);
  assert.match(text, /Divergence: Deploy behind/);
  assert.match(text, /Recommended next: Redeploy the CI build\./);
  for (const name of ["SOURCE", "CI", "DEPLOY", "LIVE"]) assert.match(text, new RegExp(`\\[${name}\\] status=`));
  assert.match(text, /\[DEPLOY\] status=behind \(vs ci\)/);
  assert.match(text, /error: deployment failed/);
  assert.match(text, /details:\n {4}- env: production/);
  assert.match(text, /COMMIT DELTA: 1 commit\(s\) stuck in pipeline\n {2}\[abc1234\] fix: thing — dev/);
  assert.match(text, /Traced at 2026-11-17T01:00:00.000Z \(2\.4s\)$/);
  // Control: a trace with nothing stuck prints no commit-delta block.
  assert.doesNotMatch(copy.traceCopyAll({ ...SAMPLE, commitDelta: null }), /COMMIT DELTA/);
});

test("pipeline-trace page: humanAge helper exists (extracted to ./formatters) and says the right word for each range", () => {
  const src = read(DIR, "formatters.ts");
  assert.match(src, /export\s+function\s+humanAge\s*\(/);
  assert.equal(fmt.humanAge(null), "—");
  assert.equal(fmt.humanAge(Number.NaN), "—");
  assert.equal(fmt.humanAge(0.4), "just now");
  assert.equal(fmt.humanAge(5), "5 min");
  assert.equal(fmt.humanAge(120), "2 hr");
  assert.equal(fmt.humanAge(3000), "2 days");
});

test("pipeline-trace: the chain is one row on wide screens, two columns, then one, with no sideways page scroll", () => {
  const css = read(DIR, "pipeline-trace.css");
  assert.match(css, /\.gt-flow \{[^}]*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 1100px\) \{\s*\.gt-flow \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 560px\) \{\s*\.gt-flow \{ grid-template-columns: minmax\(0, 1fr\)/);
  // The feed and the markdown plate scroll inside themselves.
  assert.match(css, /\.gt-feed-log \{[^}]*overflow-y: auto/);
  assert.match(css, /\.gt-trace-md \{[^}]*overflow: auto/);
});

test("pipeline-trace: NO eslint-disable directives in any file of the screen", () => {
  for (const f of own()) assert.doesNotMatch(read(DIR, f), /eslint-disable/, f);
});

test("pipeline-trace page: handles 401 explicitly with auth message + /admin link", () => {
  const src = read(PAGE_PATH);
  assert.match(src, /status\s*===\s*401/);
  assert.match(src, /Not authenticated/i);
  assert.match(src, /\/admin/);
});

test("pipeline-trace page: disables submit while loading, and says it is tracing", () => {
  const src = read(DIR, "TraceForm.tsx");
  assert.match(src, /disabled=\{loading/);
  assert.match(src, /Tracing/);
  assert.match(src, /aria-busy=\{loading\}/);
});

test("pipeline-trace page: light theme — bg-gray-50 wrapper, bg-white shadow-sm cards, no bg-black main: retired for the dark glass admin (gt-admin-page wrapper, gt-panel cards)", () => {
  const src = fs.readFileSync(PAGE_PATH, "utf8");
  const all = own().map((f) => read(DIR, f)).join("\n");
  assert.match(src, /className="gt-admin-page gt-ds"/);
  assert.match(src, /<TraceForm /);
  assert.match(src, /import "\.\.\/feedback\/data-screens\.css"/);
  assert.match(src, /import "\.\/pipeline-trace\.css"/);
  assert.match(read(DIR, "TracePanel.tsx"), /className=\{`gt-panel/);
  assert.doesNotMatch(all, /\b(?:bg-white|bg-gray-\d+|bg-slate-\d+|text-gray-\d+|border-gray-\d+|bg-black|shadow-sm)\b/, "a light-only utility came back");
  assert.doesNotMatch(src, /<main[^>]*bg-black/);
  // The retired light theme, class by class (these were asserted PRESENT before the dark-only admin).
  assert.doesNotMatch(all, /bg-gray-50/);
  assert.doesNotMatch(all, /bg-white\s+shadow-sm/);
});

test("pipeline-trace: per-stage details are native disclosure rows; a stage with none is not expandable", () => {
  const src = read(DIR, "TraceResult.tsx");
  assert.match(src, /<details className="gt-trace-row">/);
  assert.match(src, /<summary>\{head\}<\/summary>/);
  // No details: a plain row saying so, never an empty expander.
  assert.match(src, /if \(details\.length === 0\) return <div className="gt-trace-row">\{head\}<\/div>/);
  assert.match(src, /no details/);
});

test("pipeline-trace page: uses the prescribed layer scheme as marks (verdict badges: layer, confidence, divergence), shape plus word and never a hue (layer, stage, conclusion run for real)", () => {
  const src = fs.readFileSync(path.join(DIR, "TraceResult.tsx"), "utf8");
  const all = own().map((f) => read(DIR, f)).join("\n");
  // Layer, confidence and divergence were hue pairs (bg-blue-100 … bg-pink-100, synced green); each is now a mark or a pill with its word.
  assert.match(src, /<Mark kind=\{layerMark\(verdict\.layer\)\} \/>/);
  assert.match(src, /\{verdict\.layer\}/);
  assert.match(src, /\{verdict\.confidence\} confidence/);
  assert.match(src, /DIVERGENCE_LABEL\[verdict\.divergencePoint\]/);
  assert.match(src, /<StatusLabel kind=\{status\.mark\}>\{status\.word\}<\/StatusLabel>/);
  assert.match(src, /<StatusLabel kind="high">\{delta\.behind\} commit/);
  assert.match(src, /STATUS_MARK\[stage\.status\]/);
  assert.doesNotMatch(all, /bg-blue-100[^"']*text-blue-800/);
  assert.doesNotMatch(all, /bg-purple-100[^"']*text-purple-800/);
  assert.doesNotMatch(all, /bg-orange-100[^"']*text-orange-800/);
  assert.doesNotMatch(all, /bg-amber-100[^"']*text-amber-800/);
  assert.doesNotMatch(all, /bg-pink-100[^"']*text-pink-800/);
  assert.doesNotMatch(all, /emerald/);
  // layer: synced passed, unknown was not decided, any other layer is where the chain broke
  assert.equal(fmt.layerMark("synced"), "pass");
  assert.equal(fmt.layerMark("unknown"), "notrun");
  for (const l of ["source", "ci", "deploy", "live", "edge"]) assert.equal(fmt.layerMark(l), "high", l);
  // stage status
  assert.deepEqual(fmt.STATUS_MARK["in-sync"], { mark: "pass", word: "In sync" });
  assert.deepEqual(fmt.STATUS_MARK.behind, { mark: "high", word: "Behind" });
  assert.deepEqual(fmt.STATUS_MARK.ahead, { mark: "medium", word: "Ahead" });
  assert.deepEqual(fmt.STATUS_MARK.unknown, { mark: "notrun", word: "Not checked" });
  // CI conclusion / deploy state
  for (const v of ["success", "succeeded", "SUCCESS"]) assert.equal(fmt.conclusionMark(v), "pass", v);
  for (const v of ["failure", "failed", "error", "cancelled", "timed_out"]) assert.equal(fmt.conclusionMark(v), "high", v);
  for (const v of ["in_progress", "pending", "queued", "running"]) assert.equal(fmt.conclusionMark(v), "low", v);
  assert.equal(fmt.conclusionMark("skipped"), null);
  assert.equal(fmt.conclusionMark(null), null);
  // the gap between neighbours: same SHA is in sync, different SHAs name the older side, no SHA is not checked
  const [first, ci, deploy, live] = SAMPLE.stages;
  assert.deepEqual(fmt.gapBetween(first, ci), { mark: "pass", word: "in sync" });
  assert.deepEqual(fmt.gapBetween(ci, deploy), { mark: "high", word: "deploy on older SHA" });
  assert.deepEqual(fmt.gapBetween(deploy, live), { mark: "notrun", word: "not checked" });
  assert.deepEqual(fmt.gapBetween(undefined, ci), { mark: "notrun", word: "not checked" });
});

test("pipeline-trace: no hand-picked hue anywhere in the screen (amber exists only through a mark or the callout)", () => {
  const src = own().map((f) => read(DIR, f)).join("\n");
  assert.doesNotMatch(src, /\b(?:text|bg|border|ring|from|to)-(?:blue|purple|orange|amber|pink|emerald|green|red|rose|yellow|indigo)-\d/);
  assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b|rgba?\(/, "a colour literal outside the token file");
  assert.doesNotMatch(src, /var\(--gt-admin-(?:found|warn)/, "amber is named only in tokens.css and primitives.css");
});

test("pipeline-trace: every file of the screen is under 300 lines", () => {
  for (const f of own()) {
    const lines = read(DIR, f).split("\n").length;
    assert.ok(lines < 300, `${f}: ${lines} lines`);
  }
});

test("AdminShell: has a Pipeline trace nav link to /admin/pipeline-trace", () => {
  const src = fs.readFileSync(ADMIN_SHELL_PATH, "utf8");
  assert.match(src, /\/admin\/pipeline-trace/);
  assert.match(src, /Pipeline trace/);
});
