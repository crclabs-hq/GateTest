"use strict";

// GT-F.83 — the synchronous POST /api/v1/scan response is documented key by key.
//
// PR 7303 added `partial` and `engine` to that response and documented neither:
// a client reading only `status: "complete"` and `totalIssues: 0` could not tell
// a cut or fallback scan from a clean one, and the docs never said to look. This
// pins docs/api/v1.md and website/app/docs/api/page.tsx to the keys the route
// actually returns, in both directions (a key in the route with no documented
// row, and a documented row the route never returns), and pins the values of
// `engine` to the type the scan executor declares. Sync Rule: the docs move with
// the response, in the same commit.
//
// Control pair: the extractor and the comparison run over a payload that SHOULD
// trip them (an extra route key, a ghost doc row), so "nothing undocumented"
// is evidence and not silence.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Keys at depth 1 of the object literal assigned to `const payload =`, plus the spread's keys. */
function payloadKeys(routeSource) {
  const start = routeSource.indexOf("const payload = {");
  if (start === -1) return null;
  const open = routeSource.indexOf("{", start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < routeSource.length; i += 1) {
    const ch = routeSource[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end === -1) return null;
  const keys = new Set();
  let d = 0;
  for (const raw of routeSource.slice(open + 1, end).split("\n")) {
    const t = raw.trim();
    if (d === 0) {
      if (t.startsWith("...(")) {
        for (const m of t.matchAll(/(\w+)\s*:/g)) keys.add(m[1]);
      } else {
        const m = /^(\w+)\s*[:,]/.exec(t);
        if (m) keys.add(m[1]);
      }
    }
    for (const ch of raw) {
      if (ch === "{" || ch === "(" || ch === "[") d += 1;
      else if (ch === "}" || ch === ")" || ch === "]") d -= 1;
    }
  }
  return keys;
}

/** Documented field names: the first cell of each row of the response-fields table. */
function mdFields(md) {
  const head = md.indexOf("### `POST /api/v1/scan`");
  if (head === -1) return null;
  const rest = md.slice(head + 5);
  const next = rest.indexOf("\n### ");
  const section = rest.slice(0, next === -1 ? undefined : next);
  const rows = new Map();
  for (const m of section.matchAll(/^\| `(\w+)` \| (.*)$/gm)) rows.set(m[1], m[2]);
  return rows;
}

function tsxFields(tsx) {
  const h2 = tsx.indexOf("POST /api/v1/scan</h2>");
  const head = h2 === -1 ? -1 : tsx.indexOf("Response fields</h3>", h2);
  const tail = tsx.indexOf("GET /api/v1/scans/:id</h2>");
  if (head === -1 || tail === -1 || tail < head) return null;
  const section = tsx.slice(head, tail);
  const rows = new Map();
  for (const m of section.matchAll(/<td className="v2-mono text-xs">(\w+)<\/td>\s*<td className="text-xs">([^<]*(?:<[^/][^<]*)*)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/g)) {
    rows.set(m[1], `${m[2]} ${m[3]}`);
  }
  return rows;
}

/** { undocumented, ghosts } between the route's keys and a docs table's keys. */
function drift(routeKeys, docRows) {
  const documented = new Set(docRows.keys());
  const undocumented = [...routeKeys].filter((k) => !documented.has(k));
  const ghosts = [...documented].filter((k) => !routeKeys.has(k));
  return { undocumented, ghosts };
}

const route = read("website/app/api/v1/scan/route.ts");
const routeKeys = payloadKeys(route);

describe("GT-F.83: the extractor finds the route's real response keys", () => {
  test("positive control: partial and engine, and the keys around them, are found", () => {
    assert.ok(routeKeys, "could not find `const payload = {` in the route");
    for (const k of ["status", "tier", "modules", "totalIssues", "duration", "error", "partial", "engine", "key", "repo_url", "project", "mode"]) {
      assert.ok(routeKeys.has(k), `route key ${k} not extracted (got ${[...routeKeys].join(", ")})`);
    }
    // nested keys of `key: {name, prefix}` are not response keys
    assert.ok(!routeKeys.has("name") && !routeKeys.has("prefix"));
  });

  test("positive control: a route key with no docs row is reported", () => {
    const withExtra = route.replace("engine: result.engine,", "engine: result.engine,\n    brandNewField: 1,");
    const keys = payloadKeys(withExtra);
    const d = drift(keys, mdFields(read("docs/api/v1.md")));
    assert.deepEqual(d.undocumented, ["brandNewField"]);
  });

  test("positive control: a documented row the route never returns is reported", () => {
    const rows = mdFields(read("docs/api/v1.md"));
    rows.set("ghostField", "x");
    assert.deepEqual(drift(routeKeys, rows).ghosts, ["ghostField"]);
  });
});

describe("GT-F.83: docs/api/v1.md documents every key of the synchronous response", () => {
  const rows = mdFields(read("docs/api/v1.md"));
  test("a POST /api/v1/scan section with a response-fields table exists", () => {
    assert.ok(rows && rows.size > 0, "docs/api/v1.md has no `POST /api/v1/scan` fields table");
  });
  test("no undocumented key, no ghost row", () => {
    const d = drift(routeKeys, rows);
    assert.deepEqual(d, { undocumented: [], ghosts: [] });
  });
  test("partial: says when it is null and what the object holds", () => {
    const row = rows.get("partial");
    assert.match(row, /\|\s*$|null/);
    assert.match(row, /`null`/);
    for (const f of ["status", "ran", "intended", "deferred", "seconds", "sentence"]) assert.ok(row.includes(f), `partial row misses ${f}`);
    assert.match(row, /never a pass/);
  });
  test("engine: names every value the executor declares, and when the key is absent", () => {
    const row = rows.get("engine");
    const declared = /engine\?: ([^;]+);/.exec(read("website/app/lib/scan-executor.ts"));
    assert.ok(declared, "scan-executor.ts no longer declares `engine?:`");
    const values = [...declared[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
    assert.ok(values.length >= 2);
    for (const v of values) assert.ok(row.includes(`"${v}"`), `engine row misses ${v}`);
    assert.match(row, /absent/);
  });
});

describe("GT-F.83: the API docs page documents the same keys", () => {
  const rows = tsxFields(read("website/app/docs/api/page.tsx"));
  test("the POST /api/v1/scan section has a response-fields table", () => {
    assert.ok(rows && rows.size > 0, "page.tsx has no response-fields table under POST /api/v1/scan");
  });
  test("no undocumented key, no ghost row", () => {
    const d = drift(routeKeys, rows);
    assert.deepEqual(d, { undocumented: [], ghosts: [] });
  });
  test("partial and engine rows say when they are null / absent and name every engine value", () => {
    const partial = rows.get("partial");
    assert.match(partial, /null/);
    assert.match(partial, /never a pass/);
    const engine = rows.get("engine");
    assert.match(engine, /cli/);
    assert.match(engine, /runTier/);
    assert.match(engine, /absent/);
  });
  test("the example response shows both fields", () => {
    const tsx = read("website/app/docs/api/page.tsx");
    const example = /const responseExample = `([\s\S]*?)`;/.exec(tsx);
    assert.ok(example);
    assert.match(example[1], /"partial":/);
    assert.match(example[1], /"engine":/);
  });
});

// Mode B (inline files[]) goes through runScanDirect. It used to keep only
// {modules, totalIssues} and drop engineUsed / engineMeta, so a Mode B response
// had no `engine` and always `partial: null`, and both docs said so (GT-F.83,
// tracked in GT-3.12). GT-3.12 part 2 threads both through, so Mode B reports
// them like Mode A and the caveat is retired from both docs, here, in the same
// commit. The positive control below goes red if the executor drops them again.
describe("GT-F.83: Mode B reports engine and partial, and neither doc says otherwise", () => {
  const plain = (cell) => cell.replace(/<[^>]*>/g, "").replace(/[`*]/g, "").replace(/&ldquo;|&rdquo;/g, '"').replace(/\s+/g, " ");
  const md = mdFields(read("docs/api/v1.md"));
  const tsx = tsxFields(read("website/app/docs/api/page.tsx"));
  const cells = { "docs/api/v1.md": md, "docs/api/page.tsx": tsx };

  test("positive control: runScanDirect returns the engine and its verdict, so Mode B can be partial", () => {
    const exec = read("website/app/lib/scan-executor.ts");
    const direct = exec.slice(exec.indexOf("export async function runScanDirect"), exec.indexOf("// gitlab.com"));
    assert.match(direct, /const \{ modules, totalIssues, engineUsed, engineMeta \} = await runEngineForTier/);
    assert.match(direct, /engine: engineUsed,\s+engineMeta,/);
  });

  for (const [name, rows] of Object.entries(cells)) {
    test(`${name}: partial no longer says Mode B does not report it`, () => {
      const row = plain(rows.get("partial"));
      assert.doesNotMatch(row, /Mode B \(inline files\[\]\) does not report/);
      assert.doesNotMatch(row, /not reported/);
      assert.doesNotMatch(row, /unverified/);
      assert.doesNotMatch(row, /GT-3\.12/);
    });
    test(`${name}: engine no longer says a Mode B response carries no engine`, () => {
      const row = plain(rows.get("engine"));
      assert.doesNotMatch(row, /does not report the engine/);
      assert.doesNotMatch(row, /unverified/);
      assert.doesNotMatch(row, /GT-3\.12/);
      assert.match(row, /absent/);
    });
  }

  test("control: the repository-scan wording is still there, and the checked row names both modes", () => {
    for (const rows of Object.values(cells)) {
      assert.match(plain(rows.get("partial")), /Mode A/);
      assert.match(plain(rows.get("partial")), /never a pass/);
      assert.match(plain(rows.get("checked")), /Mode A \(repo_url\) and Mode B \(files\[\]\) both report it/);
    }
  });

  test("positive control: a docs row that still carried the caveat is rejected", () => {
    const caveat = 'Mode B (inline files[]) does not report this: there partial: null means "not reported"';
    assert.match(caveat, /not reported/);
    assert.doesNotMatch(plain(md.get("partial")), /not reported/);
  });
});

// GT-F.94 (PR 7339): a module that did not complete is partial too, and `partial`
// may carry `crashed: [names]` with `deferred: 0` and `seconds: null`. Both docs
// say so, in the scan response rows and in the stored-scan (`GET /scans/:id`) rows.
describe("GT-F.94: the docs say a crashed module is partial, and name the `crashed` field", () => {
  const md = read("docs/api/v1.md");
  const tsx = read("website/app/docs/api/page.tsx");
  const mdRows = mdFields(md);
  const tsxRows = tsxFields(tsx);

  test("partial rows (POST /api/v1/scan) name `crashed`, deferred 0 and seconds null", () => {
    for (const [where, row] of [["docs/api/v1.md", mdRows.get("partial")], ["docs page", tsxRows.get("partial")]]) {
      assert.match(row, /crashed/, `${where}: partial row misses crashed`);
      assert.match(row, /deferred: 0/, `${where}: partial row misses deferred: 0`);
      assert.match(row, /seconds: null/, `${where}: partial row misses seconds: null`);
      assert.match(row, /did not complete|failed to complete|threw or timed out/, `${where}: partial row does not say a module can cut the run`);
    }
  });
  test("checked rows say a module that did not complete is partial / not_checked", () => {
    for (const [where, row] of [["docs/api/v1.md", mdRows.get("checked")], ["docs page", tsxRows.get("checked")]]) {
      assert.match(row, /did not complete|no module completed/, `${where}: checked row`);
    }
  });
  test("the stored-scan (GET /scans/:id) table says the same, in both docs", () => {
    const mdStored = md.split("\n").filter((l) => /^\| `partial` \|/.test(l));
    assert.ok(mdStored.length >= 2, "expected the partial row in both v1.md tables");
    for (const row of mdStored) assert.match(row, /`crashed\??`|crashed\?/);
    assert.ok((tsx.match(/crashed\?, sentence/g) || []).length >= 2, "the page shows the shape with crashed? in both tables");
    assert.match(tsx, /module\s+did not complete, <code>crashed<\/code>/);
  });
  test("CONTROL: the pin is not vacuous (an old row without the field fails it)", () => {
    const old = "| `partial` | `null` \\| `{status, ran, intended, deferred, seconds, sentence}` | `null` unless the time budget cut the run. |";
    assert.doesNotMatch(old, /crashed/);
  });
  test("public copy stays vendor-neutral", () => {
    for (const text of [md, tsx]) assert.doesNotMatch(text.slice(text.indexOf("crashed")), /\b(Claude|Anthropic|Sonnet|Opus|Fable)\b/);
  });
});
