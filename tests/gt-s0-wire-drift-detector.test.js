"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { makeTempDir, removeTempDir, tempDirEnv } = require("./helpers/tmp-dir.js");

const ROOT = path.resolve(__dirname, "..");
const CLI_BIN = path.join(ROOT, "bin/gatetest-reliability.js");
const CORPUS = path.join(ROOT, "reliability-corpus");

const { detectDrift, renderDriftReport, renderDriftMarkdown, validateSuiteRun, extractSuiteRun } =
  require("../src/core/reliability/drift-detector.js");
const { runReliabilityCli, validateOutPath, writeReportAtomic } = require("../src/core/reliability/cli-runner.js");
const { parseArgs, USAGE } = require("../bin/gatetest-reliability.js");

function makeMemFs(initial = {}) {
  const norm = (p) => String(p).replace(/\\/g, "/");
  const files = new Map(Object.entries(initial).map(([k, v]) => [norm(k), v]));
  const dirs = new Set();
  const addParents = (p) => {
    for (let d = path.dirname(p); d && d !== "." && d !== path.dirname(d); d = path.dirname(d)) dirs.add(d);
  };
  for (const p of files.keys()) addParents(p);
  return {
    files,
    existsSync: (p) => files.has(norm(p)) || dirs.has(norm(p)),
    mkdirSync: (p) => { dirs.add(norm(p)); addParents(norm(p)); },
    readdirSync: (p, opts) => {
      const dir = norm(p);
      const out = [];
      const seen = new Set();
      for (const f of files.keys()) {
        if (!f.startsWith(dir + "/")) continue;
        const first = f.slice(dir.length + 1).split(/[\\/]/)[0];
        if (seen.has(first)) continue;
        seen.add(first);
        const isDir = !files.has(dir + "/" + first);
        out.push(opts && opts.withFileTypes ? { name: first, isDirectory: () => isDir } : first);
      }
      return out;
    },
    readFileSync: (p) => {
      if (!files.has(norm(p))) { const e = new Error("ENOENT " + p); e.code = "ENOENT"; throw e; }
      return files.get(norm(p));
    },
    writeFileSync: (p, content) => { files.set(norm(p), String(content)); addParents(norm(p)); },
    renameSync: (from, to) => { files.set(norm(to), files.get(norm(from))); files.delete(norm(from)); addParents(norm(to)); },
    unlinkSync: (p) => { files.delete(norm(p)); },
  };
}

function runCliAsync(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test("drift-detector: schema validation fails closed on malformed reports and exports renderDriftMarkdown", () => {
  assert.equal(renderDriftMarkdown, renderDriftReport);
  assert.throws(() => validateSuiteRun({}, "baseline"), /NOT CHECKED.*missing "results" array/);
  assert.throws(() => extractSuiteRun({ suite: { total: 1 } }, "baseline"), /NOT CHECKED.*missing "results" array/);
  assert.throws(() => detectDrift({ baseline: { results: [{ name: "a" }] }, latest: { results: [] } }), /passed must be a boolean/);
  const dup = { results: [{ name: "a", passed: true }, { name: "a", passed: false }] };
  assert.throws(() => detectDrift({ baseline: dup, latest: { results: [] } }), /NOT CHECKED.*duplicate case name "a"/);
  assert.throws(() => detectDrift({ baseline: { results: [] }, latest: dup }), /NOT CHECKED.*duplicate case name "a"/);
  assert.throws(() => validateSuiteRun({ results: [{ name: "a", passed: true, durationMs: -1 }] }), /NOT CHECKED.*durationMs/);
  assert.throws(() => validateSuiteRun({ results: [{ name: "a", passed: true, totals: { errors: NaN } }] }), /NOT CHECKED.*totals\.errors/);
  assert.throws(() => validateSuiteRun({ results: [{ name: "a", passed: true, totals: { warnings: -2 } }] }), /NOT CHECKED.*totals\.warnings/);
  assert.throws(() => detectDrift({ baseline: null, latest: { results: [] }, strict: true }), /NOT CHECKED/);
  assert.throws(() => renderDriftMarkdown({}), /NOT CHECKED/);
  assert.throws(() => renderDriftReport({ summary: { casesAdded: 0 }, regressions: [] }), /NOT CHECKED/);
  const unwrapped = extractSuiteRun({ suite: { results: [{ name: "a", passed: true }] } }, "baseline");
  assert.equal(unwrapped.results.length, 1);
});

test("bin/gatetest-reliability: parses --compare-run and --out, rejects missing values, updates --help", () => {
  const ok = parseArgs(["--compare-run", "/tmp/a.json", "--out=/tmp/b.json", "--strict"]);
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.compareRunPath, "/tmp/a.json");
  assert.equal(ok.outPath, "/tmp/b.json");
  assert.equal(ok.strict, true);

  assert.ok(parseArgs(["--compare-run"]).errors.some((e) => /--compare-run requires a value/.test(e)));
  assert.ok(parseArgs(["--compare-run", "--strict"]).errors.some((e) => /--compare-run requires a value/.test(e)));
  assert.ok(parseArgs(["--out"]).errors.some((e) => /--out requires a value/.test(e)));
  assert.match(USAGE, /--compare-run <path>/);
  assert.match(USAGE, /--out <path>/);
});

test("cli-runner: --out persists JSON, --compare-run detects regression/fixes/delta, --strict gates regressions", async () => {
  const memFs = makeMemFs({
    "/c/url-known-good/site-a/manifest.json": JSON.stringify({
      name: "site-a", category: "url-known-good", tier: "quick", url: "https://example.com",
    }),
  });
  const okFetch = async () => ({ status: 200, ok: true, headers: { get: () => null, getSetCookie: () => [] }, text: async () => "" });
  const r1 = await runReliabilityCli({ corpusRoot: "/c", urlOnly: true, json: true, outPath: "/out/base.json", _fs: memFs, _fetch: okFetch });
  assert.equal(r1.exitCode, 0);
  assert.ok(memFs.files.has("/out/base.json"));

  const rClean = await runReliabilityCli({ corpusRoot: "/c", urlOnly: true, compareRunPath: "/out/base.json", strict: true, _fs: memFs, _fetch: okFetch });
  assert.equal(rClean.exitCode, 0);
  assert.equal(rClean.summary.suiteRegressions, 0);
  assert.match(rClean.output, /nightly drift report/);

  const failFetch = async () => { throw new Error("network down"); };
  const rPainkiller = await runReliabilityCli({ corpusRoot: "/c", urlOnly: true, compareRunPath: "/out/base.json", json: true, _fs: memFs, _fetch: failFetch });
  assert.equal(rPainkiller.exitCode, 0);
  assert.equal(JSON.parse(rPainkiller.output).suiteDrift.regressions.length, 1);

  const rStrict = await runReliabilityCli({ corpusRoot: "/c", urlOnly: true, compareRunPath: "/out/base.json", strict: true, _fs: memFs, _fetch: failFetch });
  assert.equal(rStrict.exitCode, 1);
  assert.equal(rStrict.summary.suiteRegressions, 1);
  assert.match(rStrict.output, /Regressions \(1\)/);
});

test("cli-runner: fail-closed exit 2 (NOT CHECKED) on missing, corrupt, or malformed baseline", async () => {
  const memFs = makeMemFs({
    "/c/known-good/a/manifest.json": JSON.stringify({ name: "a", category: "known-good", tier: "quick" }),
    "/bad/corrupt.json": "{ not valid json",
    "/bad/schema.json": JSON.stringify({ suite: { total: 1 } }),
  });
  for (const badPath of ["/bad/missing.json", "/bad/corrupt.json", "/bad/schema.json"]) {
    const res = await runReliabilityCli({ corpusRoot: "/c", compareRunPath: badPath, json: true, _fs: memFs });
    assert.equal(res.exitCode, 2, `expected exit 2 for ${badPath}`);
    assert.match(res.output, /NOT CHECKED/);
  }
  const badInMem = await runReliabilityCli({ corpusRoot: "/c", baselineSuite: { nope: true }, _fs: memFs });
  assert.equal(badInMem.exitCode, 2);
  assert.match(badInMem.output, /NOT CHECKED/);
  const emptyFilter = await runReliabilityCli({
    corpusRoot: "/c", includeCategories: ["nonexistent"], baselineSuite: { results: [{ name: "a", passed: true }] }, json: true, _fs: memFs,
  });
  assert.equal(emptyFilter.exitCode, 2);
  assert.equal(JSON.parse(emptyFilter.output).status, "NOT CHECKED");
});

test("real CLI end-to-end against reliability-corpus: Controls 1-4 (clean, regression, corrupt/missing, malformed)", async (t) => {
  const tmpDir = makeTempDir("gt-s0-drift-");
  const roDir = path.join(tmpDir, "ro");
  t.after(() => {
    if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
    removeTempDir(tmpDir);
  });
  const childTmp = path.join(tmpDir, "child-tmp");
  fs.mkdirSync(childTmp);
  const childEnv = tempDirEnv(childTmp);
  // Bounded 2-case corpus copied from reliability-corpus's real quick fixture
  // so baseline/clean CLI scans stay O(1) while preserving all drift assertions.
  const quickCorpus = path.join(tmpDir, "quick-corpus");
  const baseCaseSrc = path.join(CORPUS, "known-good", "empty-js-module");
  fs.cpSync(baseCaseSrc, path.join(quickCorpus, "known-good", "empty-js-module"), { recursive: true });
  const secondCaseDir = path.join(quickCorpus, "known-good", "empty-js-module-2");
  fs.cpSync(baseCaseSrc, secondCaseDir, { recursive: true });
  const secondManifestPath = path.join(secondCaseDir, "manifest.json");
  const secondManifest = JSON.parse(fs.readFileSync(secondManifestPath, "utf8"));
  secondManifest.name = "empty-js-module-2";
  fs.writeFileSync(secondManifestPath, JSON.stringify(secondManifest, null, 2) + "\n", "utf8");
  try {
    const basePath = path.join(tmpDir, "base.json");
    const rBase = await runCliAsync(["--corpus", quickCorpus, "--category", "known-good", "--json", "--out", basePath], childEnv);
    assert.equal(rBase.status, 0, rBase.stderr || rBase.stdout);
    assert.ok(fs.existsSync(basePath), "--out file must exist");

    // Control 1 (clean): comparing real corpus against itself -> 0 regressions, exit 0
    const rC1 = await runCliAsync(["--corpus", quickCorpus, "--category", "known-good", "--compare-run", basePath, "--strict", "--json"], childEnv);
    assert.equal(rC1.status, 0, rC1.stderr || rC1.stdout);
    const jC1 = JSON.parse(rC1.stdout);
    assert.equal(jC1.suiteDrift.regressions.length, 0);
    assert.ok(jC1.suiteDrift.unchanged.length >= 2);

    // Control 2 (planted regression): copy known-good case with planted syntax error -> regression detected, exit 1 under --strict
    const regCorpus = path.join(tmpDir, "reg-corpus");
    const regCase = path.join(regCorpus, "known-good", "empty-js-module");
    fs.cpSync(path.join(CORPUS, "known-good", "empty-js-module"), regCase, { recursive: true });
    fs.writeFileSync(path.join(regCase, "src", "index.js"), "function broken( {\n  eval(req.query.cmd);\n}\n", "utf8");
    const rC2 = await runCliAsync(["--corpus", regCorpus, "--category", "known-good", "--compare-run", basePath, "--strict", "--json"], childEnv);
    assert.equal(rC2.status, 1, `expected exit 1 on planted regression, got ${rC2.status}: ${rC2.stdout}`);
    const jC2 = JSON.parse(rC2.stdout);
    assert.ok(jC2.suiteDrift.regressions.length >= 1, "planted regression must be reported in suiteDrift.regressions");
    assert.equal(jC2.suiteDrift.regressions[0].name, "empty-js-module");

    const expectNotChecked = async (extraArgs, cat = "known-good") => {
      const r = await runCliAsync(["--corpus", CORPUS, "--category", cat, "--json", ...extraArgs], childEnv);
      assert.equal(r.status, 2, r.stderr || r.stdout);
      assert.equal(JSON.parse(r.stdout).status, "NOT CHECKED");
    };

    // Controls 3-4 (fail-closed): missing, corrupt, and malformed schema --compare-run -> NOT CHECKED, exit 2
    const corruptPath = path.join(tmpDir, "corrupt.json");
    fs.writeFileSync(corruptPath, "{broken", "utf8");
    const malformedPath = path.join(tmpDir, "malformed.json");
    fs.writeFileSync(malformedPath, JSON.stringify({ suite: { total: 2, passed: 2 } }), "utf8");
    await Promise.all([
      expectNotChecked(["--compare-run", path.join(tmpDir, "nope.json")]),
      expectNotChecked(["--compare-run", corruptPath]),
      expectNotChecked(["--compare-run", malformedPath]),
    ]);

    // Control 5 (symlinks, unwritable --out, empty filter with --compare-run): fail closed exit 2, zero .tmp leaks
    const missingTarget = path.join(tmpDir, "never-created.json");
    const danglingOut = path.join(tmpDir, "dangling.json");
    fs.symlinkSync(missingTarget, danglingOut);
    await expectNotChecked(["--out", danglingOut]);
    assert.equal(fs.lstatSync(danglingOut).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(danglingOut), missingTarget);
    assert.equal(fs.existsSync(missingTarget), false);

    const liveTarget = path.join(tmpDir, "live-target.json");
    fs.writeFileSync(liveTarget, '{"sentinel":true}\n', "utf8");
    const liveLink = path.join(tmpDir, "live-link.json");
    fs.symlinkSync(liveTarget, liveLink);
    await expectNotChecked(["--out", liveLink]);
    assert.equal(fs.readFileSync(liveTarget, "utf8"), '{"sentinel":true}\n');
    await expectNotChecked(["--compare-run", liveLink]);

    fs.mkdirSync(roDir);
    await Promise.all([
      expectNotChecked(["--out", roDir]),
      expectNotChecked(["--compare-run", roDir]),
    ]);
    fs.chmodSync(roDir, 0o555);
    await Promise.all([
      expectNotChecked(["--out", process.getuid?.() === 0 ? path.join(basePath, "nested.json") : path.join(roDir, "out.json")]),
      expectNotChecked(["--compare-run", basePath], "no-such-category"),
    ]);
    assert.deepEqual(fs.readdirSync(roDir).filter((f) => f.endsWith(".tmp")), []);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp")), []);
  } finally {
    if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
    removeTempDir(tmpDir);
  }
});

test("cli-runner: --out pre-validation fails closed before scanning and writeReportAtomic guards write time", async (t) => {
  const tmpDir = makeTempDir("gt-s0-out-guard-");
  const roDir = path.join(tmpDir, "ro");
  t.after(() => {
    if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
    removeTempDir(tmpDir);
  });
  fs.mkdirSync(roDir);
  const existingDir = path.join(tmpDir, "dir");
  fs.mkdirSync(existingDir);
  const linkPath = path.join(tmpDir, "dangling.json");
  fs.symlinkSync(path.join(tmpDir, "never.json"), linkPath);
  const regularFile = path.join(tmpDir, "file.json");
  fs.writeFileSync(regularFile, "{}\n", "utf8");
  const danglingDirLink = path.join(tmpDir, "dangling-dir");
  fs.symlinkSync(path.join(tmpDir, "missing-dir"), danglingDirLink);
  fs.chmodSync(roDir, 0o555);

  // Positive control: nested non-existent dirs under a writable parent are accepted.
  assert.equal(validateOutPath(path.join(tmpDir, "nested", "deep", "report.json"), fs).ok, true);
  assert.equal(validateOutPath(path.join(danglingDirLink, "out.json"), fs).ok, false);

  const unwritableOut = process.getuid?.() === 0 ? path.join(regularFile, "nested.json") : path.join(roDir, "out.json");
  const badOutPaths = ["", "   ", linkPath, existingDir, unwritableOut, path.join(danglingDirLink, "out.json")];
  let scanCalls = 0;
  const spyFetch = async () => { scanCalls += 1; throw new Error("scanner must not run when --out is invalid"); };

  for (const outPath of badOutPaths) {
    assert.equal(validateOutPath(outPath, fs).ok, false, `validateOutPath must reject ${JSON.stringify(outPath)}`);
    const res = await runReliabilityCli({
      corpusRoot: CORPUS, includeCategories: ["url-known-good"], urlOnly: true, json: true, outPath, _fetch: spyFetch,
    });
    assert.equal(res.exitCode, 2, `expected exit 2 for --out=${JSON.stringify(outPath)}`);
    assert.equal(JSON.parse(res.output).status, "NOT CHECKED");
    assert.throws(() => writeReportAtomic(outPath, { suite: { results: [] } }, fs), /NOT CHECKED|EACCES|ENOTDIR|EPERM|EEXIST|ENOENT/);
  }
  assert.equal(scanCalls, 0, "invalid --out must fail closed before invoking any scanner");
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp")), []);
  assert.deepEqual(fs.readdirSync(roDir).filter((f) => f.endsWith(".tmp")), []);
});
