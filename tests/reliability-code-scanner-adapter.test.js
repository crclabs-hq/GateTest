"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  scanCode,
  createCodeScannerAdapter,
  findLatestReport,
  reportToFindings,
} = require("../src/core/reliability/code-scanner-adapter.js");

// ---------------------------------------------------------------------------
// In-memory fs adapter
// ---------------------------------------------------------------------------

function makeFs(initial = {}) {
  // Normalize separators — the lib joins paths with path.join (backslashes
  // on Windows) while tests key this map with forward slashes. A real
  // filesystem accepts both; the double must as well.
  const norm = (p) => String(p).replace(/\\/g, "/");
  const files = new Map(Object.entries(initial).map(([k, v]) => [norm(k), v]));
  const dirs = new Set();
  for (const p of files.keys()) {
    // Terminate when dirname stops changing — on Windows the walk ends at
    // "\" or "C:\", where path.dirname returns itself forever; comparing
    // against "/" alone spun this loop infinitely and hung the suite.
    let d = path.dirname(p);
    while (d && d !== "." && d !== path.dirname(d)) {
      dirs.add(d);
      d = path.dirname(d);
    }
  }
  const stats = new Map();
  for (const p of files.keys()) stats.set(p, { mtimeMs: Date.now() });

  return {
    files,
    dirs,
    existsSync: (p) => files.has(norm(p)) || dirs.has(norm(p)),
    readdirSync: (p) => {
      const dir = norm(p);
      const out = new Set();
      for (const f of files.keys()) {
        if (f.startsWith(dir + "/")) {
          const rest = f.slice(dir.length + 1);
          out.add(rest.split(/[\\/]/)[0]);
        }
      }
      return Array.from(out);
    },
    statSync: (p) => stats.get(norm(p)) || { mtimeMs: Date.now() },
    readFileSync: (p) => {
      if (!files.has(norm(p))) throw new Error("ENOENT " + p);
      return files.get(norm(p));
    },
    writeFileSync: (p, data) => {
      files.set(norm(p), data);
      for (let d = path.posix.dirname(norm(p)); d && d !== "." && d !== path.posix.dirname(d); d = path.posix.dirname(d)) dirs.add(d);
    },
    setMtime(p, ms) { stats.set(norm(p), { mtimeMs: ms }); },
  };
}

function makeExec(impl) {
  const calls = [];
  return {
    calls,
    run: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return impl ? impl({ cmd, args, opts }) : { exitCode: 0, stdout: "", stderr: "" };
    },
  };
}

/**
 * A stand-in for report-paths.js isolatedChildReport: a private dir in the
 * in-memory fs, and a record of whether the adapter cleaned it up.
 */
function makeChildReport(dir = "/tmp/gatetest-reliability-report-1") {
  const made = {
    dir,
    args: ["--report-dir", dir],
    env: { GATETEST_NO_ARTIFACTS: "0" },
    latestReport: `${dir}/gatetest-report-latest.json`,
    cleaned: false,
    cleanup() { made.cleaned = true; },
  };
  return made;
}

/** An exec double that writes `body` where the CLI was told to: its --report-dir. */
function writesReport(fs, body) {
  return ({ args }) => {
    const dir = args[args.indexOf("--report-dir") + 1];
    fs.writeFileSync(`${dir}/gatetest-report-latest.json`, body);
    return { exitCode: 0, stdout: "ok", stderr: "" };
  };
}

// ---------------------------------------------------------------------------
// reportToFindings
// ---------------------------------------------------------------------------

test("reportToFindings: extracts failed checks across modules", () => {
  const report = {
    results: [
      {
        module: "money-float",
        checks: [
          { passed: false, severity: "error", file: "/repo/x.js", line: 1, name: "py-float", message: "float on money" },
          { passed: true, severity: "info", file: "/repo/y.js", line: 2, name: "ok", message: "ok" },
        ],
      },
      {
        module: "lint",
        checks: [
          { passed: false, severity: "warning", file: "/repo/a.js", line: 5, name: "no-console", message: "console.log" },
        ],
      },
    ],
  };
  const findings = reportToFindings(report, "/repo");
  assert.equal(findings.length, 2);
  assert.equal(findings[0].module, "money-float");
  assert.equal(findings[0].file, "x.js");
  assert.equal(findings[0].rule, "py-float");
  assert.equal(findings[1].severity, "warning");
});

test("reportToFindings: empty / missing fields handled", () => {
  assert.deepEqual(reportToFindings(null), []);
  assert.deepEqual(reportToFindings({}), []);
  assert.deepEqual(reportToFindings({ results: [] }), []);
  assert.deepEqual(reportToFindings({ results: [{ checks: null }] }), []);
});

test("reportToFindings: file path absolute → made relative when projectRoot provided", () => {
  const findings = reportToFindings({
    results: [
      { module: "x", checks: [{ passed: false, severity: "error", file: "/repo/sub/file.js", name: "r", message: "m" }] },
    ],
  }, "/repo");
  assert.equal(findings[0].file, "sub/file.js");
});

// ---------------------------------------------------------------------------
// findLatestReport
// ---------------------------------------------------------------------------

test("findLatestReport: returns null when reports dir missing", () => {
  const fs = makeFs({});
  assert.equal(findLatestReport("/out", fs), null);
});

test("findLatestReport: picks newest .json by mtime", () => {
  const fs = makeFs({
    "/out/gatetest-report-old.json": JSON.stringify({ ts: 1 }),
    "/out/gatetest-report-new.json": JSON.stringify({ ts: 2 }),
    "/out/skip.html": "<html>",
  });
  fs.setMtime("/out/gatetest-report-old.json", 1000);
  fs.setMtime("/out/gatetest-report-new.json", 2000);
  const r = findLatestReport("/out", fs);
  assert.match(r, /new\.json$/);
});

// ---------------------------------------------------------------------------
// scanCode — error paths
// ---------------------------------------------------------------------------

test("scanCode: target.type !== code → target-not-code error", async () => {
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "url", url: "https://x" },
    gatetestBin: "/bin/gatetest.js",
    _fs: makeFs(),
    _exec: makeExec(),
  });
  assert.equal(r.error, "target-not-code");
});

test("scanCode: missing codeRoot → codeRoot-missing", async () => {
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code" },
    gatetestBin: "/bin/gatetest.js",
    _fs: makeFs(),
    _exec: makeExec(),
  });
  assert.equal(r.error, "codeRoot-missing");
});

test("scanCode: codeRoot does not exist → codeRoot-not-found", async () => {
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/missing" },
    gatetestBin: "/bin/gatetest.js",
    _fs: makeFs(),
    _exec: makeExec(),
  });
  assert.equal(r.error, "codeRoot-not-found");
});

test("scanCode: missing gatetestBin → gatetestBin-missing", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/repo" },
    _fs: fs,
    _exec: makeExec(),
  });
  assert.equal(r.error, "gatetestBin-missing");
});

test("scanCode: scanner timeout → scanner-timed-out", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const child = makeChildReport();
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/repo" },
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: makeExec(() => ({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", killed: true })),
    _childReport: () => child,
  });
  assert.equal(r.error, "scanner-timed-out");
  assert.equal(child.cleaned, true, "the private report dir is removed on the timeout path too");
});

test("scanCode: report not found → report-not-found", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/repo" },
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: makeExec(() => ({ exitCode: 0, stdout: "scanned", stderr: "" })),
    _childReport: () => makeChildReport(),
  });
  assert.equal(r.error, "report-not-found");
});

test("scanCode: malformed report JSON → report-parse-failed", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const r = await scanCode({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/repo" },
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: makeExec(writesReport(fs, "{ this is not json")),
    _childReport: () => makeChildReport(),
  });
  assert.match(r.error, /report-parse-failed/);
});

// ---------------------------------------------------------------------------
// scanCode — happy path
// ---------------------------------------------------------------------------

test("scanCode: spawns gatetest with right args and parses report", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const child = makeChildReport();
  const exec = makeExec(writesReport(fs, JSON.stringify({
    gatetest: { gateStatus: "BLOCKED" },
    results: [
      {
        module: "money-float",
        checks: [
          { passed: false, severity: "error", file: "/repo/src/x.js", line: 5, name: "js-parse-float", message: "parseFloat on money" },
        ],
      },
    ],
  })));
  const r = await scanCode({
    manifest: { tier: "full", budgets: { maxDurationMs: 30_000 } },
    target: { type: "code", codeRoot: "/repo" },
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: exec,
    _childReport: () => child,
  });
  assert.ok(!r.error);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].module, "money-float");
  assert.equal(r.findings[0].file, "src/x.js");
  assert.equal(exec.calls[0].cmd, "node");
  assert.ok(exec.calls[0].args.includes("--suite"));
  assert.ok(exec.calls[0].args.includes("full"));
  assert.ok(exec.calls[0].args.includes("--project"));
  assert.ok(exec.calls[0].args.includes("/repo"));
  assert.ok(exec.calls[0].args.includes("--report-only"));
  assert.ok(exec.calls[0].args.includes("--no-enforce-standing"), "reliability corpus must evaluate raw rule severities, not standing-demoted CLI output");
  const args = exec.calls[0].args;
  assert.equal(args[args.indexOf("--report-dir") + 1], child.dir, "the child is TOLD where to write");
  assert.equal(exec.calls[0].opts.env.GATETEST_NO_ARTIFACTS, "0", "the parent needs the report, so artifacts stay on for the child");
  assert.equal(child.cleaned, true, "the private report dir is removed once read");
});

test("scanCode: a newer report in the ambient GATETEST_REPORT_DIR (another scan's) is never read", async () => {
  // Red on the move-17 head 53349124: the adapter resolved the report dir
  // from the env, so the decoy below (another concurrent scan's verdict in
  // the shared dir, written later) was read as this scan's.
  const shared = path.resolve("/shared-reports"); // what the old code resolved the env to
  const decoy = `${shared}/gatetest-report-latest.json`;
  const fs = makeFs({
    "/repo/src/x.js": "code",
    [decoy]: JSON.stringify({
      results: [{ module: "secrets", checks: [{ passed: false, severity: "error", file: "/other/a.js", line: 1, name: "leak", message: "a finding from another scan" }] }],
    }),
  });
  fs.setMtime(decoy, Date.now() + 60_000);
  const prev = process.env.GATETEST_REPORT_DIR;
  process.env.GATETEST_REPORT_DIR = shared;
  try {
    const r = await scanCode({
      manifest: { tier: "quick" },
      target: { type: "code", codeRoot: "/repo" },
      gatetestBin: "/bin/gatetest.js",
      _fs: fs,
      _exec: makeExec(writesReport(fs, JSON.stringify({ results: [] }))),
      _childReport: () => makeChildReport(),
    });
    assert.ok(!r.error, r.error);
    assert.deepEqual(r.findings, [], "this scan's own (clean) report, not the decoy");
  } finally {
    if (prev === undefined) delete process.env.GATETEST_REPORT_DIR;
    else process.env.GATETEST_REPORT_DIR = prev;
  }
});

test("scanCode: defaults tier to quick when manifest.tier missing", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const exec = makeExec(writesReport(fs, JSON.stringify({ results: [] })));
  await scanCode({
    manifest: {},
    target: { type: "code", codeRoot: "/repo" },
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: exec,
    _childReport: () => makeChildReport(),
  });
  const args = exec.calls[0].args;
  const suiteIdx = args.indexOf("--suite");
  assert.equal(args[suiteIdx + 1], "quick");
});

// ---------------------------------------------------------------------------
// createCodeScannerAdapter — wraps scanCode for the scanner-adapter slot
// ---------------------------------------------------------------------------

test("createCodeScannerAdapter: returns an object with scan()", async () => {
  const fs = makeFs({ "/repo/src/x.js": "code" });
  const adapter = createCodeScannerAdapter({
    gatetestBin: "/bin/gatetest.js",
    _fs: fs,
    _exec: makeExec(writesReport(fs, JSON.stringify({ results: [] }))),
    _childReport: () => makeChildReport(),
  });
  const r = await adapter.scan({
    manifest: { tier: "quick" },
    target: { type: "code", codeRoot: "/repo" },
  });
  assert.ok(!r.error);
  assert.deepEqual(r.findings, []);
});
