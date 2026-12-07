import { describe, expect, test } from "bun:test";
import path from "path";
import adapterModule from "../core/reliability/code-scanner-adapter.js";

const {
  scanCode,
  createCodeScannerAdapter,
  findLatestReport,
  reportToFindings,
} = adapterModule;

function createMockFs({ existing = [], dirs = {}, files = {} } = {}) {
  const existingSet = new Set([...existing, ...Object.keys(dirs), ...Object.keys(files)]);
  return {
    existsSync(targetPath) {
      return existingSet.has(targetPath);
    },
    readdirSync(dir) {
      if (!(dir in dirs)) {
        throw new Error(`ENOENT: no such directory ${dir}`);
      }
      return dirs[dir];
    },
    statSync(filePath) {
      if (!(filePath in files)) {
        throw new Error(`ENOENT: no such file ${filePath}`);
      }
      return { mtimeMs: files[filePath].mtimeMs };
    },
    readFileSync(filePath) {
      if (!(filePath in files)) {
        throw new Error(`ENOENT: no such file ${filePath}`);
      }
      return files[filePath].content;
    },
  };
}

function createMockChildReport(dir = "/tmp/isolated-reliability-report") {
  const state = { cleanedUp: 0, requestedNamespace: null };
  const factory = (namespace) => {
    state.requestedNamespace = namespace;
    return {
      dir,
      args: ["--report-dir", dir],
      env: { GATETEST_REPORT_DIR: dir },
      cleanup() {
        state.cleanedUp += 1;
      },
    };
  };
  return { factory, state, dir };
}

describe("findLatestReport", () => {
  test("returns null when the report directory does not exist", () => {
    const mockFs = createMockFs();
    expect(findLatestReport("/tmp/missing-reports", mockFs, 0)).toBeNull();
  });

  test("ignores scan-history.json and non-report files even when newer", () => {
    const dir = "/tmp/reports";
    const olderReport = path.join(dir, "gatetest-report-2026-01-01.json");
    const newerReport = path.join(dir, "gatetest-report-2026-01-02.json");
    const historyFile = path.join(dir, "scan-history.json");
    const textFile = path.join(dir, "gatetest-report-2026-01-03.txt");

    const mockFs = createMockFs({
      dirs: {
        [dir]: [
          "scan-history.json",
          "gatetest-report-2026-01-01.json",
          "gatetest-report-2026-01-02.json",
          "gatetest-report-2026-01-03.txt",
          "summary.json",
        ],
      },
      files: {
        [historyFile]: { mtimeMs: 9000, content: "{}" },
        [olderReport]: { mtimeMs: 2000, content: "{}" },
        [newerReport]: { mtimeMs: 5000, content: "{}" },
        [textFile]: { mtimeMs: 9500, content: "not json" },
      },
    });

    expect(findLatestReport(dir, mockFs, 1000)).toBe(newerReport);
  });

  test("rejects stale reports older than notBeforeMs and accepts exact boundary", () => {
    const dir = "/tmp/reports";
    const staleReport = path.join(dir, "gatetest-report-stale.json");
    const boundaryReport = path.join(dir, "gatetest-report-boundary.json");

    const staleOnlyFs = createMockFs({
      dirs: { [dir]: ["gatetest-report-stale.json"] },
      files: { [staleReport]: { mtimeMs: 4999, content: "{}" } },
    });
    expect(findLatestReport(dir, staleOnlyFs, 5000)).toBeNull();

    const boundaryFs = createMockFs({
      dirs: { [dir]: ["gatetest-report-stale.json", "gatetest-report-boundary.json"] },
      files: {
        [staleReport]: { mtimeMs: 4999, content: "{}" },
        [boundaryReport]: { mtimeMs: 5000, content: "{}" },
      },
    });
    expect(findLatestReport(dir, boundaryFs, 5000)).toBe(boundaryReport);
  });
});

describe("reportToFindings", () => {
  test("returns empty array for null, missing, or non-array results", () => {
    expect(reportToFindings(null)).toEqual([]);
    expect(reportToFindings(undefined)).toEqual([]);
    expect(reportToFindings({})).toEqual([]);
    expect(reportToFindings({ results: "invalid" })).toEqual([]);
  });

  test("maps failing checks, normalizes severities and paths, and skips passing checks", () => {
    const report = {
      results: [
        null,
        { module: "empty-checks", checks: null },
        {
          module: "security",
          checks: [
            null,
            { passed: true, severity: "critical", name: "ok-rule", file: "/repo/src/ok.js", line: 1, message: "ok" },
            {
              passed: false,
              severity: "CRITICAL",
              name: "sql-injection",
              file: "/repo/src/db/query.js",
              line: 42,
              message: "Unsanitized query parameter",
            },
            {
              passed: false,
              severity: "",
              name: "",
              file: "relative/file.js",
              line: 0,
              message: "",
            },
            {
              passed: false,
              name: "missing-line-number",
              file: null,
              line: "15",
            },
          ],
        },
      ],
    };

    expect(reportToFindings(report, "/repo")).toEqual([
      {
        module: "security",
        severity: "critical",
        file: "src/db/query.js",
        line: 42,
        rule: "sql-injection",
        message: "Unsanitized query parameter",
      },
      {
        module: "security",
        severity: "info",
        file: "relative/file.js",
        line: 0,
        rule: null,
        message: "",
      },
      {
        module: "security",
        severity: "info",
        file: null,
        line: null,
        rule: "missing-line-number",
        message: "",
      },
    ]);
  });

  test("preserves absolute file paths when projectRoot is omitted", () => {
    const report = {
      results: [
        {
          module: "lint",
          checks: [
            {
              passed: false,
              severity: "Warning",
              name: "no-eval",
              file: "/repo/src/app.js",
              line: 7,
              message: "Avoid eval",
            },
          ],
        },
      ],
    };

    const findings = reportToFindings(report);
    expect(findings).toEqual([
      {
        module: "lint",
        severity: "warning",
        file: "/repo/src/app.js",
        line: 7,
        rule: "no-eval",
        message: "Avoid eval",
      },
    ]);
  });
});

describe("scanCode", () => {
  test("validates target, codeRoot, existence, and gatetestBin before spawning", async () => {
    let execCalled = false;
    let childReportCalled = false;
    const _exec = {
      async run() {
        execCalled = true;
        return { exitCode: 0, signal: null, stdout: "", stderr: "", killed: false };
      },
    };
    const _childReport = () => {
      childReportCalled = true;
      return { dir: "/tmp/r", args: [], env: {}, cleanup() {} };
    };
    const mockFs = createMockFs({ existing: ["/repo"] });

    expect(await scanCode()).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "target-not-code",
    });
    expect(await scanCode({ target: { type: "url", url: "https://example.test" }, gatetestBin: "/bin/gt", _exec, _fs: mockFs, _childReport })).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "target-not-code",
    });
    expect(await scanCode({ target: { type: "code" }, gatetestBin: "/bin/gt", _exec, _fs: mockFs, _childReport })).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "codeRoot-missing",
    });
    expect(await scanCode({ target: { type: "code", codeRoot: "/missing" }, gatetestBin: "/bin/gt", _exec, _fs: mockFs, _childReport })).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "codeRoot-not-found",
    });
    expect(await scanCode({ target: { type: "code", codeRoot: "/repo" }, _exec, _fs: mockFs, _childReport })).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "gatetestBin-missing",
    });

    expect(execCalled).toBe(false);
    expect(childReportCalled).toBe(false);
  });

  test("spawns gatetest with --report-only and --no-enforce-standing, parses findings, and cleans up", async () => {
    const reportDir = "/tmp/reliability-report-1";
    const reportFile = path.join(reportDir, "gatetest-report-1.json");
    const reportPayload = {
      results: [
        {
          module: "quality",
          checks: [
            {
              passed: false,
              severity: "HIGH",
              name: "no-unused-vars",
              file: "/repo/src/index.js",
              line: 12,
              message: "Unused variable foo",
            },
            {
              passed: true,
              severity: "low",
              name: "passing-check",
              file: "/repo/src/index.js",
              line: 1,
              message: "ok",
            },
          ],
        },
      ],
    };

    const mockFs = createMockFs({
      existing: ["/repo"],
      dirs: { [reportDir]: ["gatetest-report-1.json"] },
      files: {
        [reportFile]: {
          mtimeMs: Date.now() + 500,
          content: JSON.stringify(reportPayload),
        },
      },
    });
    const { factory: _childReport, state } = createMockChildReport(reportDir);

    const calls = [];
    const _exec = {
      async run(cmd, args, opts) {
        calls.push({ cmd, args, opts });
        return { exitCode: 1, signal: null, stdout: "", stderr: "", killed: false };
      },
    };

    const result = await scanCode({
      manifest: { tier: "standard", budgets: { maxDurationMs: 45_000 } },
      target: { type: "code", codeRoot: "/repo" },
      gatetestBin: "/usr/local/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport,
    });

    expect(state.requestedNamespace).toBe("reliability");
    expect(state.cleanedUp).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("node");
    expect(calls[0].args).toEqual([
      "/usr/local/bin/gatetest",
      "--suite",
      "standard",
      "--project",
      "/repo",
      "--report-only",
      "--no-enforce-standing",
      "--report-dir",
      reportDir,
    ]);
    expect(calls[0].opts).toEqual({
      cwd: "/repo",
      env: { GATETEST_REPORT_DIR: reportDir },
      timeoutMs: 75_000,
    });
    expect(result).toEqual({
      findings: [
        {
          module: "quality",
          severity: "high",
          file: "src/index.js",
          line: 12,
          rule: "no-unused-vars",
          message: "Unused variable foo",
        },
      ],
      peakMemoryMb: null,
      exitCode: 1,
    });
  });

  test("resolves relative codeRoot, defaults suite to quick and timeout to 90s, and honors explicit timeoutMs", async () => {
    const relativeRoot = "fixtures/precision-case";
    const resolvedRoot = path.resolve(relativeRoot);
    const reportDir = "/tmp/reliability-report-rel";
    const reportFile = path.join(reportDir, "gatetest-report.json");

    const mockFs = createMockFs({
      existing: [relativeRoot],
      dirs: { [reportDir]: ["gatetest-report.json"] },
      files: {
        [reportFile]: { mtimeMs: Date.now() + 500, content: JSON.stringify({ results: [] }) },
      },
    });

    const recorded = [];
    const _exec = {
      async run(cmd, args, opts) {
        recorded.push({ args, opts });
        return { exitCode: 0, signal: null, stdout: "", stderr: "", killed: false };
      },
    };

    await scanCode({
      target: { type: "code", codeRoot: relativeRoot },
      gatetestBin: "/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport: createMockChildReport(reportDir).factory,
    });

    expect(recorded[0].args).toContain("--suite");
    expect(recorded[0].args[recorded[0].args.indexOf("--suite") + 1]).toBe("quick");
    expect(recorded[0].args[recorded[0].args.indexOf("--project") + 1]).toBe(resolvedRoot);
    expect(recorded[0].opts.cwd).toBe(resolvedRoot);
    expect(recorded[0].opts.timeoutMs).toBe(90_000);

    await scanCode({
      manifest: { budgets: { maxDurationMs: 60_000 } },
      target: { type: "code", codeRoot: relativeRoot },
      gatetestBin: "/bin/gatetest",
      timeoutMs: 12_345,
      _exec,
      _fs: mockFs,
      _childReport: createMockChildReport(reportDir).factory,
    });

    expect(recorded[1].opts.timeoutMs).toBe(12_345);
  });

  test("returns scanner-timed-out with truncated durationStdout when killed and cleans up", async () => {
    const { factory: _childReport, state } = createMockChildReport("/tmp/r-timeout");
    const mockFs = createMockFs({ existing: ["/repo"] });
    const longStdout = "x".repeat(1500);
    const _exec = {
      async run() {
        return { exitCode: null, signal: "SIGKILL", stdout: longStdout, stderr: "", killed: true };
      },
    };

    const result = await scanCode({
      target: { type: "code", codeRoot: "/repo" },
      gatetestBin: "/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport,
    });

    expect(result.error).toBe("scanner-timed-out");
    expect(result.findings).toEqual([]);
    expect(result.peakMemoryMb).toBeNull();
    expect(result.durationStdout).toHaveLength(1000);
    expect(state.cleanedUp).toBe(1);
  });

  test("returns report-not-found with truncated stderr when only stale or missing reports exist", async () => {
    const reportDir = "/tmp/r-stale";
    const staleFile = path.join(reportDir, "gatetest-report-old.json");
    const { factory: _childReport, state } = createMockChildReport(reportDir);
    const mockFs = createMockFs({
      existing: ["/repo"],
      dirs: { [reportDir]: ["gatetest-report-old.json"] },
      files: {
        [staleFile]: { mtimeMs: Date.now() - 10_000, content: JSON.stringify({ results: [] }) },
      },
    });
    const longStderr = "e".repeat(1400);
    const _exec = {
      async run() {
        return { exitCode: 2, signal: null, stdout: "", stderr: longStderr, killed: false };
      },
    };

    const result = await scanCode({
      target: { type: "code", codeRoot: "/repo" },
      gatetestBin: "/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport,
    });

    expect(result.error).toBe("report-not-found");
    expect(result.findings).toEqual([]);
    expect(result.peakMemoryMb).toBeNull();
    expect(result.stderr).toHaveLength(1000);
    expect(state.cleanedUp).toBe(1);
  });

  test("returns report-parse-failed when report JSON is malformed and still cleans up", async () => {
    const reportDir = "/tmp/r-corrupt";
    const corruptFile = path.join(reportDir, "gatetest-report-corrupt.json");
    const { factory: _childReport, state } = createMockChildReport(reportDir);
    const mockFs = createMockFs({
      existing: ["/repo"],
      dirs: { [reportDir]: ["gatetest-report-corrupt.json"] },
      files: {
        [corruptFile]: { mtimeMs: Date.now() + 500, content: "{not-valid-json" },
      },
    });
    const _exec = {
      async run() {
        return { exitCode: 0, signal: null, stdout: "", stderr: "", killed: false };
      },
    };

    const result = await scanCode({
      target: { type: "code", codeRoot: "/repo" },
      gatetestBin: "/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport,
    });

    expect(result.findings).toEqual([]);
    expect(result.peakMemoryMb).toBeNull();
    expect(result.error).toMatch(/^report-parse-failed: /);
    expect(state.cleanedUp).toBe(1);
  });

  test("still runs childReport.cleanup when _exec.run throws", async () => {
    const { factory: _childReport, state } = createMockChildReport("/tmp/r-throw");
    const mockFs = createMockFs({ existing: ["/repo"] });
    const _exec = {
      async run() {
        throw new Error("spawn exploded");
      },
    };

    await expect(
      scanCode({
        target: { type: "code", codeRoot: "/repo" },
        gatetestBin: "/bin/gatetest",
        _exec,
        _fs: mockFs,
        _childReport,
      })
    ).rejects.toThrow("spawn exploded");

    expect(state.cleanedUp).toBe(1);
  });
});

describe("createCodeScannerAdapter", () => {
  test("forwards configured dependencies and options into scanCode", async () => {
    const reportDir = "/tmp/r-adapter";
    const reportFile = path.join(reportDir, "gatetest-report.json");
    const mockFs = createMockFs({
      existing: ["/repo"],
      dirs: { [reportDir]: ["gatetest-report.json"] },
      files: {
        [reportFile]: {
          mtimeMs: Date.now() + 500,
          content: JSON.stringify({
            results: [
              {
                module: "security",
                checks: [
                  {
                    passed: false,
                    severity: "medium",
                    name: "weak-hash",
                    file: "/repo/lib/hash.js",
                    line: 9,
                    message: "Avoid MD5",
                  },
                ],
              },
            ],
          }),
        },
      },
    });

    let observedTimeoutMs = null;
    const _exec = {
      async run(_cmd, _args, opts) {
        observedTimeoutMs = opts.timeoutMs;
        return { exitCode: 0, signal: null, stdout: "", stderr: "", killed: false };
      },
    };

    const adapter = createCodeScannerAdapter({
      gatetestBin: "/bin/gatetest",
      _exec,
      _fs: mockFs,
      _childReport: createMockChildReport(reportDir).factory,
      timeoutMs: 33_000,
    });

    const result = await adapter.scan({
      manifest: { tier: "quick" },
      target: { type: "code", codeRoot: "/repo" },
    });

    expect(observedTimeoutMs).toBe(33_000);
    expect(result).toEqual({
      findings: [
        {
          module: "security",
          severity: "medium",
          file: "lib/hash.js",
          line: 9,
          rule: "weak-hash",
          message: "Avoid MD5",
        },
      ],
      peakMemoryMb: null,
      exitCode: 0,
    });
  });

  test("handles default empty options without throwing", async () => {
    const adapter = createCodeScannerAdapter();
    const result = await adapter.scan({ manifest: {}, target: { type: "web" } });
    expect(result).toEqual({
      findings: [],
      peakMemoryMb: null,
      error: "target-not-code",
    });
  });
});
