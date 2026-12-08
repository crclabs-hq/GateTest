import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadBaselineRun,
  renderSuiteMarkdown,
  runReliabilityCli,
  validateOutPath,
  writeReportAtomic,
} from "../core/reliability/cli-runner.js";

const tempDirs = [];

function makeTempDir(prefix = "gt-cli-runner-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("validateOutPath", () => {
  test("rejects empty, whitespace, and non-string paths", () => {
    for (const bad of ["", "   ", null, undefined, 42]) {
      const res = validateOutPath(bad);
      expect(res.ok).toBe(false);
      expect(res.error).toBe("NOT CHECKED: --out path must be a non-empty string");
    }
  });

  test("accepts a new file path in an existing writable directory", () => {
    const dir = makeTempDir();
    const res = validateOutPath(path.join(dir, "report.json"));
    expect(res).toEqual({ ok: true });
  });

  test("accepts a nested path whose intermediate directories do not yet exist", () => {
    const dir = makeTempDir();
    const res = validateOutPath(path.join(dir, "a", "b", "report.json"));
    expect(res).toEqual({ ok: true });
  });

  test("accepts overwriting an existing regular file", () => {
    const dir = makeTempDir();
    const target = path.join(dir, "existing.json");
    fs.writeFileSync(target, "{}", "utf8");
    expect(validateOutPath(target)).toEqual({ ok: true });
  });

  test("rejects a symlink target", () => {
    const dir = makeTempDir();
    const realFile = path.join(dir, "real.json");
    const linkPath = path.join(dir, "link.json");
    fs.writeFileSync(realFile, "{}", "utf8");
    fs.symlinkSync(realFile, linkPath);

    const res = validateOutPath(linkPath);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NOT CHECKED: refusing to write --out through symlink");
  });

  test("rejects a directory as the output path", () => {
    const dir = makeTempDir();
    const res = validateOutPath(dir);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NOT CHECKED: refusing to write --out to non-regular file");
  });

  test("rejects when a parent path is a broken symlink", () => {
    const dir = makeTempDir();
    const brokenParent = path.join(dir, "broken-parent");
    fs.symlinkSync(path.join(dir, "does-not-exist"), brokenParent);

    const res = validateOutPath(path.join(brokenParent, "report.json"));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("is a broken symlink");
  });

  test("rejects when a parent path is a regular file", () => {
    const dir = makeTempDir();
    const fileAsParent = path.join(dir, "not-a-dir");
    fs.writeFileSync(fileAsParent, "data", "utf8");

    const realRes = validateOutPath(path.join(fileAsParent, "report.json"));
    expect(realRes.ok).toBe(false);
    expect(realRes.error).toContain("NOT CHECKED: unable to write --out report");

    const mockFs = {
      constants: { W_OK: 2 },
      lstatSync() {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      statSync() {
        return { isDirectory: () => false };
      },
      accessSync() {},
    };
    const mockRes = validateOutPath("/virtual/file/report.json", mockFs);
    expect(mockRes.ok).toBe(false);
    expect(mockRes.error).toContain("is not a directory");
  });

  test("rejects when the nearest existing parent directory is not writable", () => {
    const mockFs = {
      constants: { W_OK: 2 },
      lstatSync() {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      statSync() {
        return { isDirectory: () => true };
      },
      accessSync() {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      },
    };

    const res = validateOutPath("/readonly/report.json", mockFs);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NOT CHECKED: unable to write --out report");
    expect(res.error).toContain("EACCES");
  });

  test("supports fallback fs without statSync using existsSync and accessSync", () => {
    const checkedDirs = [];
    const mockFs = {
      constants: { W_OK: 2 },
      existsSync(p) {
        return p === "/writable";
      },
      accessSync(p) {
        checkedDirs.push(p);
      },
    };

    const res = validateOutPath("/writable/nested/out.json", mockFs);
    expect(res).toEqual({ ok: true });
    expect(checkedDirs).toEqual(["/writable"]);
  });
});

describe("writeReportAtomic", () => {
  test("throws NOT CHECKED on empty or non-string destination path", () => {
    expect(() => writeReportAtomic("", { ok: true })).toThrow(
      "NOT CHECKED: --out path must be a non-empty string",
    );
    expect(() => writeReportAtomic("   ", { ok: true })).toThrow(
      "NOT CHECKED: --out path must be a non-empty string",
    );
    expect(() => writeReportAtomic(null, { ok: true })).toThrow(
      "NOT CHECKED: --out path must be a non-empty string",
    );
  });

  test("creates missing parent directories, writes formatted JSON, and leaves no temp files", () => {
    const dir = makeTempDir();
    const dest = path.join(dir, "nested", "reports", "suite.json");
    const payload = { suite: { total: 2, passed: 2, failed: 0 } };

    writeReportAtomic(dest, payload);

    const raw = fs.readFileSync(dest, "utf8");
    expect(raw).toBe(`${JSON.stringify(payload, null, 2)}\n`);
    expect(fs.readdirSync(path.dirname(dest))).toEqual(["suite.json"]);
  });

  test("overwrites an existing regular file cleanly", () => {
    const dir = makeTempDir();
    const dest = path.join(dir, "suite.json");
    fs.writeFileSync(dest, JSON.stringify({ old: true }), "utf8");

    writeReportAtomic(dest, { updated: true });
    expect(JSON.parse(fs.readFileSync(dest, "utf8"))).toEqual({ updated: true });
    expect(fs.readdirSync(dir)).toEqual(["suite.json"]);
  });

  test("refuses to write through a symlink and leaves the symlink target untouched", () => {
    const dir = makeTempDir();
    const realTarget = path.join(dir, "secret.json");
    const linkPath = path.join(dir, "report-link.json");
    fs.writeFileSync(realTarget, "original", "utf8");
    fs.symlinkSync(realTarget, linkPath);

    expect(() => writeReportAtomic(linkPath, { overwritten: true })).toThrow(
      "NOT CHECKED: refusing to write --out through symlink",
    );
    expect(fs.readFileSync(realTarget, "utf8")).toBe("original");
  });

  test("refuses to write to a directory", () => {
    const dir = makeTempDir();
    expect(() => writeReportAtomic(dir, { ok: true })).toThrow(
      "NOT CHECKED: refusing to write --out to non-regular file",
    );
  });

  test("handles short writeSync loops and closes descriptor before rename", () => {
    const payload = { suite: { total: 3, passed: 3, failed: 0 } };
    const expected = `${JSON.stringify(payload, null, 2)}\n`;
    const writtenChunks = [];
    let openedPath = null;
    let closedFd = null;
    let renamed = null;

    const mockFs = {
      constants: { O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128, O_NOFOLLOW: 256 },
      lstatSync() {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
      existsSync: () => true,
      openSync(p) {
        openedPath = p;
        return 99;
      },
      writeSync(_fd, buf, off, len) {
        const step = Math.min(len, 5);
        writtenChunks.push(buf.subarray(off, off + step));
        return step;
      },
      closeSync(fd) {
        closedFd = fd;
      },
      renameSync(from, to) {
        renamed = { from, to };
      },
      unlinkSync() {},
    };

    writeReportAtomic("/tmp/report.json", payload, mockFs);

    expect(Buffer.concat(writtenChunks).toString("utf8")).toBe(expected);
    expect(closedFd).toBe(99);
    expect(renamed).toEqual({ from: openedPath, to: "/tmp/report.json" });
  });

  test("closes fd and unlinks temp file when writeSync fails", () => {
    let closedFd = null;
    let unlinkedPath = null;
    let createdTmp = null;

    const mockFs = {
      constants: { O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128 },
      existsSync: () => true,
      openSync(p) {
        createdTmp = p;
        return 17;
      },
      writeSync() {
        const err = new Error("ENOSPC: no space left on device");
        err.code = "ENOSPC";
        throw err;
      },
      closeSync(fd) {
        closedFd = fd;
      },
      renameSync() {},
      unlinkSync(p) {
        unlinkedPath = p;
      },
    };

    expect(() => writeReportAtomic("/tmp/report.json", { a: 1 }, mockFs)).toThrow("ENOSPC");
    expect(closedFd).toBe(17);
    expect(unlinkedPath).toBe(createdTmp);
  });

  test("attaches cleanupError when unlinkSync fails after renameSync error", () => {
    const mockFs = {
      constants: { O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128 },
      existsSync: () => true,
      openSync: () => 21,
      writeSync: (_fd, _buf, _off, len) => len,
      closeSync() {},
      renameSync() {
        const err = new Error("EXDEV: cross-device link");
        err.code = "EXDEV";
        throw err;
      },
      unlinkSync() {
        const err = new Error("EPERM: operation not permitted");
        err.code = "EPERM";
        throw err;
      },
    };

    let caught = null;
    try {
      writeReportAtomic("/tmp/report.json", { a: 1 }, mockFs);
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe("EXDEV");
    expect(caught.cleanupError?.code).toBe("EPERM");
  });

  test("falls back to writeFileSync + unlinkSync when openSync and renameSync are absent", () => {
    const files = new Map();
    const unlinked = [];
    const mockFs = {
      existsSync: () => true,
      mkdirSync() {},
      writeFileSync(p, data) {
        files.set(p, data);
      },
      unlinkSync(p) {
        unlinked.push(p);
        files.delete(p);
      },
    };

    writeReportAtomic("/virtual/out.json", { hello: "world" }, mockFs);

    expect(JSON.parse(files.get("/virtual/out.json"))).toEqual({ hello: "world" });
    expect(unlinked.length).toBe(1);
    expect(unlinked[0]).toContain("/virtual/out.json.");
    expect(files.size).toBe(1);
  });
});

describe("loadBaselineRun", () => {
  test("returns ok with null suite when neither compareRunPath nor baselineSuite is given", () => {
    expect(loadBaselineRun({})).toEqual({ ok: true, suite: null });
    expect(loadBaselineRun({ compareRunPath: null, baselineSuite: null })).toEqual({
      ok: true,
      suite: null,
    });
  });

  test("rejects empty, whitespace, or non-string compareRunPath", () => {
    for (const bad of ["", "   ", 123]) {
      const res = loadBaselineRun({ compareRunPath: bad });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("NOT CHECKED: --compare-run path must be a non-empty string");
    }
  });

  test("fails closed when compareRunPath does not exist", () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "missing.json");
    const res = loadBaselineRun({ compareRunPath: missing });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NOT CHECKED: unable to read --compare-run file");
  });

  test("refuses to read a symlink compareRunPath via fd O_NOFOLLOW and via lstat fallback", () => {
    const dir = makeTempDir();
    const realFile = path.join(dir, "baseline.json");
    const linkFile = path.join(dir, "baseline-link.json");
    fs.writeFileSync(realFile, "{}", "utf8");
    fs.symlinkSync(realFile, linkFile);

    const realRes = loadBaselineRun({ compareRunPath: linkFile });
    expect(realRes.ok).toBe(false);
    expect(realRes.error).toContain("NOT CHECKED: refusing to read --compare-run symlink");

    const fallbackFs = {
      lstatSync: () => ({ isSymbolicLink: () => true, isFile: () => false }),
      readFileSync: () => "{}",
    };
    const fallbackRes = loadBaselineRun({ compareRunPath: "/sym.json", _fs: fallbackFs });
    expect(fallbackRes.ok).toBe(false);
    expect(fallbackRes.error).toContain("NOT CHECKED: refusing to read --compare-run symlink");
  });

  test("refuses to read a directory compareRunPath via fd fstat and via lstat fallback", () => {
    const dir = makeTempDir();
    const realRes = loadBaselineRun({ compareRunPath: dir });
    expect(realRes.ok).toBe(false);
    expect(realRes.error).toContain("NOT CHECKED: refusing to read --compare-run non-regular file");

    const fallbackFs = {
      lstatSync: () => ({ isSymbolicLink: () => false, isFile: () => false }),
      readFileSync: () => "{}",
    };
    const fallbackRes = loadBaselineRun({ compareRunPath: "/some-dir", _fs: fallbackFs });
    expect(fallbackRes.ok).toBe(false);
    expect(fallbackRes.error).toContain("NOT CHECKED: refusing to read --compare-run non-regular file");
  });

  test("fails closed on corrupt JSON in compareRunPath", () => {
    const dir = makeTempDir();
    const corrupt = path.join(dir, "corrupt.json");
    fs.writeFileSync(corrupt, "{not valid json", "utf8");

    const res = loadBaselineRun({ compareRunPath: corrupt });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NOT CHECKED: corrupt JSON in --compare-run file");
  });

  test("closes opened file descriptor even when readFileSync throws", () => {
    let closedFd = null;
    const mockFs = {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 256, O_NONBLOCK: 2048 },
      openSync: () => 55,
      fstatSync: () => ({ isFile: () => true }),
      readFileSync() {
        throw new Error("EIO: input/output error");
      },
      closeSync(fd) {
        closedFd = fd;
      },
    };

    const res = loadBaselineRun({ compareRunPath: "/baseline.json", _fs: mockFs });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("EIO");
    expect(closedFd).toBe(55);
  });

  test("fails closed when baselineSuite fails schema validation", () => {
    const res = loadBaselineRun({ baselineSuite: 12345 });
    expect(res.ok).toBe(false);
    expect(res.error.startsWith("NOT CHECKED:")).toBe(true);
  });
});

describe("renderSuiteMarkdown", () => {
  test("renders passing summary table without invalid manifests row", () => {
    const md = renderSuiteMarkdown(
      {
        total: 2,
        passed: 2,
        failed: 0,
        passRate: 1,
        durationMs: 42,
        results: [
          { name: "case-a", passed: true },
          { name: "case-b", passed: true },
        ],
      },
      { invalid: [] },
    );

    expect(md).toContain("# Reliability suite — run report");
    expect(md).toContain("| Cases | 2 |");
    expect(md).toContain("| Passed | 2 |");
    expect(md).toContain("| Failed | 0 |");
    expect(md).toContain("| Pass rate | 100.0% |");
    expect(md).toContain("| Duration | 42ms |");
    expect(md).not.toContain("Invalid manifests");
    expect(md).toContain("✅ All cases passed.");
  });

  test("renders failing cases, invalid manifests, baseline captures, and per-case drift", () => {
    const md = renderSuiteMarkdown(
      {
        total: 2,
        passed: 0,
        failed: 2,
        passRate: 0,
        durationMs: 125,
        results: [
          {
            name: "bad-url",
            category: "url-static",
            target: "https://example.test",
            passed: false,
            issues: ["unexpected error finding"],
            totals: { errors: 2, warnings: 1 },
            durationMs: 80,
          },
          {
            name: "bad-code",
            category: "code-js",
            target: "./fixture",
            passed: false,
            issues: ["missing expected rule"],
            durationMs: 45,
          },
        ],
      },
      { invalid: [{ path: "broken/manifest.json" }] },
      {
        captureResult: [{ status: "written" }, { status: "errored" }],
        driftPerCase: [
          { name: "bad-url", status: "drift", drift: ["errors: 0 -> 2"] },
          { name: "bad-code", status: "no-baseline", drift: [] },
        ],
      },
    );

    expect(md).toContain("| Invalid manifests | 1 |");
    expect(md).toContain("## Failing cases (2)");
    expect(md).toContain("### `bad-url` — url-static / https://example.test");
    expect(md).toContain("- unexpected error finding");
    expect(md).toContain("- totals: errors=2, warnings=1");
    expect(md).toContain("- duration: 80ms");
    expect(md).toContain("### `bad-code` — code-js / ./fixture");
    expect(md).toContain("## Baselines captured: 1 written, 1 errored");
    expect(md).toContain("## ⚠️ Drift: 1 / 2 cases differ from baseline");
    expect(md).toContain("- **bad-url**");
    expect(md).toContain("  - errors: 0 -> 2");
    expect(md).toContain("1 case(s) have no baseline yet");
    expect(md).not.toContain("✅ All cases passed.");
  });

  test("renders zero-drift and written-only baseline sections cleanly", () => {
    const md = renderSuiteMarkdown(
      {
        total: 1,
        passed: 1,
        failed: 0,
        passRate: 1,
        durationMs: 10,
        results: [{ name: "ok-case", passed: true }],
      },
      { invalid: [] },
      {
        captureResult: [{ status: "written" }],
        driftPerCase: [{ name: "ok-case", status: "ok", drift: [] }],
      },
    );

    expect(md).toContain("## Baselines captured: 1 written");
    expect(md).not.toContain("errored");
    expect(md).toContain("## Drift: 0 / 1 cases differ from baseline");
  });
});

describe("runReliabilityCli", () => {
  test("returns exitCode 2 when corpusRoot is missing", async () => {
    const res = await runReliabilityCli();
    expect(res).toEqual({
      exitCode: 2,
      output: "corpusRoot is required",
      summary: null,
    });
  });

  test("fails closed with NOT CHECKED before loading corpus when compareRunPath is unreadable", async () => {
    const dir = makeTempDir();
    const missingBaseline = path.join(dir, "missing-baseline.json");

    const textRes = await runReliabilityCli({
      corpusRoot: path.join(dir, "nonexistent-corpus"),
      compareRunPath: missingBaseline,
      json: false,
    });
    expect(textRes.exitCode).toBe(2);
    expect(textRes.output.startsWith("NOT CHECKED:")).toBe(true);
    expect(textRes.summary?.status).toBe("NOT CHECKED");

    const jsonRes = await runReliabilityCli({
      corpusRoot: path.join(dir, "nonexistent-corpus"),
      compareRunPath: missingBaseline,
      json: true,
    });
    expect(jsonRes.exitCode).toBe(2);
    const parsed = JSON.parse(jsonRes.output);
    expect(parsed.status).toBe("NOT CHECKED");
    expect(parsed.error).toContain("unable to read --compare-run file");
  });

  test("fails closed before scanning when outPath is invalid or a symlink", async () => {
    const dir = makeTempDir();
    const target = path.join(dir, "target.json");
    const link = path.join(dir, "out-link.json");
    fs.writeFileSync(target, "preserve-me", "utf8");
    fs.symlinkSync(target, link);

    const symlinkRes = await runReliabilityCli({
      corpusRoot: dir,
      outPath: link,
      json: true,
    });
    expect(symlinkRes.exitCode).toBe(2);
    expect(symlinkRes.summary?.status).toBe("NOT CHECKED");
    expect(JSON.parse(symlinkRes.output).error).toContain("refusing to write --out through symlink");
    expect(fs.readFileSync(target, "utf8")).toBe("preserve-me");

    const emptyOutRes = await runReliabilityCli({
      corpusRoot: dir,
      outPath: "   ",
      json: false,
    });
    expect(emptyOutRes.exitCode).toBe(2);
    expect(emptyOutRes.output).toBe("NOT CHECKED: --out path must be a non-empty string");
  });

  test("returns exitCode 2 when corpusRoot contains no valid cases", async () => {
    const emptyCorpus = makeTempDir();
    const res = await runReliabilityCli({ corpusRoot: emptyCorpus });
    expect(res.exitCode).toBe(2);
    expect(res.output).toContain(`No valid cases in ${emptyCorpus}`);
    expect(res.summary).toBeNull();
  });
});
