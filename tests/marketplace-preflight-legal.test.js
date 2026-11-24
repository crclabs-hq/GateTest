"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const { legalRoutes, checkLegalPages } = require("../scripts/marketplace-preflight.js");

async function withStub(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function run(base, routes) {
  const out = [];
  const fetchPage = async (url) => {
    const res = await fetch(url);
    return { status: res.status, body: await res.text() };
  };
  await checkLegalPages({ base, routes, fetchPage, emit: (level, name, detail) => out.push({ level, name, detail }) });
  return out;
}

test("legalRoutes comes from the page files and covers every legal page on disk", () => {
  const dir = path.join(__dirname, "..", "website", "app", "legal");
  const onDisk = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "page.tsx")))
    .map((e) => `/legal/${e.name}`).sort();
  assert.ok(onDisk.length >= 7);
  assert.deepEqual(legalRoutes().sort(), onDisk);
});

test("a 404 legal page is a BLOCKER with a plain message; clean pages are OK (control)", async () => {
  await withStub((req, res) => {
    if (req.url === "/legal/gone") { res.statusCode = 404; return res.end("nope"); }
    res.end("<html><body>Final privacy terms.</body></html>");
  }, async (base) => {
    const out = await run(base, ["/legal/privacy", "/legal/gone"]);
    assert.equal(out.find((o) => o.name.startsWith("/legal/privacy")).level, "OK");
    const gone = out.find((o) => o.name.startsWith("/legal/gone"));
    assert.equal(gone.level, "BLOCKER");
    assert.match(gone.name, /HTTP 404/);
  });
});

test("draft markers in a page are a BLOCKER", async () => {
  await withStub((req, res) => res.end("<p>[DRAFT — requires attorney review]</p>"), async (base) => {
    const out = await run(base, ["/legal/terms"]);
    assert.equal(out[0].level, "BLOCKER");
  });
});

test("an unreachable site is NOT CHECKED, never OK and never a page failure", async () => {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  await new Promise((r) => server.close(r)); // port now refuses connections
  const out = await run(base, ["/legal/privacy", "/legal/terms"]);
  assert.equal(out.length, 2);
  assert.ok(out.every((o) => o.level === "NOT CHECKED"), JSON.stringify(out));
});

test("a 503 is NOT CHECKED; an empty route list is NOT CHECKED, not a pass", async () => {
  await withStub((req, res) => { res.statusCode = 503; res.end("down"); }, async (base) => {
    const out = await run(base, ["/legal/privacy"]);
    assert.equal(out[0].level, "NOT CHECKED");
  });
  const none = await run("http://127.0.0.1:1", []);
  assert.equal(none[0].level, "NOT CHECKED");
});
