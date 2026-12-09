/**
 * Reliability — CLI runner.
 *
 * Pure-logic entry point used by `bin/gatetest-reliability.js`. Loads
 * the corpus, builds the scanner adapter, runs the suite, formats the
 * report. Separated from the thin shim so the orchestration is
 * unit-testable without spawning a process.
 *
 * Painkiller philosophy (Bible Forbidden #25): the CLI NEVER exits
 * non-zero on test-case failures. The reliability run is informational;
 * it produces a report that the nightly workflow opens as a PR when
 * regressions are detected. Hard non-zero exit only on outright bugs
 * (invalid args, corpus not found, etc.).
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { loadCorpus, renderCorpusSummary } = require("./corpus-loader.js");
const { runSuite } = require("./runner.js");
const { createScannerAdapter } = require("./scanner-adapter.js");
const { createCodeScannerAdapter } = require("./code-scanner-adapter.js");
const { captureBaselines, compareCaseToBaseline } = require("./baseline-store.js");
const { detectDrift, renderDriftMarkdown, extractSuiteRun } = require("./drift-detector.js");

function notCheckedResult(message, json) {
  const error = message.startsWith("NOT CHECKED:") ? message : `NOT CHECKED: ${message}`;
  return {
    exitCode: 2,
    output: json ? JSON.stringify({ status: "NOT CHECKED", error }, null, 2) : error,
    summary: { status: "NOT CHECKED", error },
  };
}

/**
 * Load and schema-validate a prior suite run from `--compare-run <path>` or
 * an in-memory `baselineSuite` object. Always fails closed with `NOT CHECKED`.
 */
function loadBaselineRun({ compareRunPath, baselineSuite, _fs = fs }) {
  const fail = (error) => ({ ok: false, error: error.startsWith("NOT CHECKED:") ? error : `NOT CHECKED: ${error}` });
  let payload = baselineSuite;
  if (compareRunPath != null) {
    if (typeof compareRunPath !== "string" || !compareRunPath.trim()) {
      return fail("--compare-run path must be a non-empty string");
    }
    const fsys = _fs || fs;
    const c = fsys.constants;
    const useFd = typeof fsys.openSync === "function" && typeof fsys.fstatSync === "function"
      && typeof fsys.closeSync === "function" && c && typeof c.O_RDONLY === "number";
    let raw;
    try {
      if (useFd) {
        const fd = fsys.openSync(compareRunPath, c.O_RDONLY | (c.O_NOFOLLOW || 0) | (c.O_NONBLOCK || 0));
        try {
          const st = fsys.fstatSync(fd);
          if (!st || !st.isFile?.()) return fail(`refusing to read --compare-run non-regular file "${compareRunPath}"`);
          raw = fsys.readFileSync(fd, "utf8");
        } finally { fsys.closeSync(fd); }
      } else {
        const st = typeof fsys.lstatSync === "function" ? fsys.lstatSync(compareRunPath) : null;
        if (st?.isSymbolicLink?.()) return fail(`refusing to read --compare-run symlink "${compareRunPath}"`);
        if (st?.isFile && !st.isFile()) return fail(`refusing to read --compare-run non-regular file "${compareRunPath}"`);
        raw = fsys.readFileSync(compareRunPath, "utf8");
      }
    } catch (err) {
      if (err?.code === "ELOOP") return fail(`refusing to read --compare-run symlink "${compareRunPath}"`);
      return fail(`unable to read --compare-run file "${compareRunPath}": ${err?.message || String(err)}`);
    }
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      return fail(`corrupt JSON in --compare-run file "${compareRunPath}": ${err?.message || String(err)}`);
    }
  }
  if (payload == null) return { ok: true, suite: null };
  try {
    return { ok: true, suite: extractSuiteRun(payload, "baseline") };
  } catch (err) {
    return fail(err?.message || String(err));
  }
}

/**
 * Pre-validate `--out <path>` before running the corpus so symlinks,
 * non-regular files, empty paths, and unwritable/non-directory parents fail
 * closed immediately instead of burning a full scan before failing at write.
 * `writeReportAtomic` repeats the target checks at write time (no TOCTOU).
 */
function validateOutPath(destPath, _fs = fs) {
  const fail = (error) => ({ ok: false, error: error.startsWith("NOT CHECKED:") ? error : `NOT CHECKED: ${error}` });
  if (typeof destPath !== "string" || !destPath.trim()) {
    return fail("--out path must be a non-empty string");
  }
  const fsys = _fs || fs;
  if (typeof fsys.lstatSync === "function") {
    let st = null;
    try {
      st = fsys.lstatSync(destPath);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return fail(`unable to write --out report "${destPath}": ${err?.message || String(err)}`);
      }
    }
    if (st?.isSymbolicLink?.()) {
      return fail(`refusing to write --out through symlink "${destPath}"`);
    }
    if (st?.isFile && !st.isFile()) {
      return fail(`refusing to write --out to non-regular file "${destPath}"`);
    }
  }
  const hasStat = typeof fsys.statSync === "function";
  const hasAccess = typeof fsys.accessSync === "function" && fsys.constants && typeof fsys.constants.W_OK === "number";
  if (hasStat || hasAccess) {
    let dir = path.dirname(destPath);
    while (dir) {
      if (hasStat) {
        let dirSt = null;
        try {
          dirSt = fsys.statSync(dir);
        } catch (err) {
          if (err?.code === "ENOENT") {
            if (typeof fsys.lstatSync === "function") {
              try {
                fsys.lstatSync(dir);
                return fail(`unable to write --out report "${destPath}": parent "${dir}" is a broken symlink`);
              } catch (lerr) {
                if (lerr?.code !== "ENOENT") {
                  return fail(`unable to write --out report "${destPath}": ${lerr?.message || String(lerr)}`);
                }
              }
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
            continue;
          }
          return fail(`unable to write --out report "${destPath}": ${err?.message || String(err)}`);
        }
        if (dirSt?.isDirectory && !dirSt.isDirectory()) {
          return fail(`unable to write --out report "${destPath}": parent "${dir}" is not a directory`);
        }
      } else if (typeof fsys.existsSync === "function" && !fsys.existsSync(dir)) {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
        continue;
      }
      if (hasAccess) {
        try {
          fsys.accessSync(dir, fsys.constants.W_OK);
        } catch (err) {
          return fail(`unable to write --out report "${destPath}": ${err?.message || String(err)}`);
        }
      }
      break;
    }
  }
  return { ok: true };
}

/**
 * Persist a JSON suite report atomically (tmp file + rename) with symlink guard.
 */
function writeReportAtomic(destPath, payload, _fs = fs) {
  if (typeof destPath !== "string" || !destPath.trim()) {
    throw new Error("NOT CHECKED: --out path must be a non-empty string");
  }
  const fsys = _fs || fs;
  if (typeof fsys.lstatSync === "function") {
    let st = null;
    try { st = fsys.lstatSync(destPath); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    if (st?.isSymbolicLink?.()) throw new Error(`NOT CHECKED: refusing to write --out through symlink "${destPath}"`);
    if (st?.isFile && !st.isFile()) throw new Error(`NOT CHECKED: refusing to write --out to non-regular file "${destPath}"`);
  }
  const dir = path.dirname(destPath);
  if (dir && !fsys.existsSync(dir)) fsys.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify(payload, null, 2) + "\n";
  const tmp = `${destPath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  const c = fsys.constants;
  const useExcl = typeof fsys.openSync === "function" && typeof fsys.writeSync === "function"
    && typeof fsys.closeSync === "function" && c && typeof c.O_WRONLY === "number"
    && typeof c.O_CREAT === "number" && typeof c.O_EXCL === "number";
  let created = false;
  try {
    if (useExcl) {
      const fd = fsys.openSync(tmp, c.O_WRONLY | c.O_CREAT | c.O_EXCL | (c.O_NOFOLLOW || 0), 0o600);
      created = true;
      try {
        const buf = Buffer.from(content, "utf8");
        for (let off = 0; off < buf.length;) off += fsys.writeSync(fd, buf, off, buf.length - off);
      } finally { fsys.closeSync(fd); }
    } else {
      created = true;
      fsys.writeFileSync(tmp, content, "utf8");
    }
    if (typeof fsys.renameSync === "function") {
      fsys.renameSync(tmp, destPath);
    } else {
      fsys.writeFileSync(destPath, content, "utf8");
      if (typeof fsys.unlinkSync === "function") fsys.unlinkSync(tmp);
    }
  } catch (err) {
    if (created && typeof fsys.unlinkSync === "function") {
      try { fsys.unlinkSync(tmp); } catch (cleanupErr) {
        if (cleanupErr?.code !== "ENOENT") err.cleanupError = cleanupErr;
      }
    }
    throw err;
  }
}

/**
 * Run the reliability sweep.
 *
 * @param {object} args
 * @param {string} args.corpusRoot
 * @param {string} args.gatetestBin           path to the gatetest CLI
 * @param {string[]} [args.includeCategories] only run these categories
 * @param {boolean} [args.repeatForDeterminism]
 * @param {string} [args.urlOnly]             only run url-* cases
 * @param {string} [args.codeOnly]            only run code-target cases
 * @param {boolean} [args.json]               emit JSON (else markdown)
 * @param {function} [args._fetch]
 * @param {object}   [args._fs]
 * @param {object}   [args._exec]
 * @returns {Promise<{ exitCode: number, output: string, summary: object }>}
 */
async function runReliabilityCli({
  corpusRoot,
  gatetestBin,
  includeCategories,
  repeatForDeterminism = false,
  urlOnly = false,
  codeOnly = false,
  json = false,
  captureBaselines: shouldCaptureBaselines = false,
  compareBaselines: shouldCompareBaselines = false,
  compareRunPath = null,
  baselineSuite = null,
  outPath = null,
  // Opt-in gate mode. Default stays exit 0 ("painkiller philosophy" — a
  // customer running the corpus should never be blocked by it). CI passes
  // strict:true so a false-positive regression can actually fail the build,
  // which is the whole point of the corpus existing (KI #75).
  strict = false,
  capturedBy,
  capturedFrom,
  _fetch,
  _fs,
  _exec,
} = {}) {
  if (!corpusRoot) {
    return { exitCode: 2, output: "corpusRoot is required", summary: null };
  }

  // Fail closed before scanning if a baseline comparison report is missing,
  // unreadable, corrupt JSON, or fails schema validation.
  const baselineCheck = loadBaselineRun({ compareRunPath, baselineSuite, _fs });
  if (!baselineCheck.ok) {
    return notCheckedResult(baselineCheck.error, json);
  }
  const resolvedBaselineSuite = baselineCheck.suite;

  // Fail closed before scanning if --out is invalid, a symlink, non-regular,
  // or under an unwritable/non-directory parent.
  if (outPath !== null && outPath !== undefined) {
    const outCheck = validateOutPath(outPath, _fs);
    if (!outCheck.ok) {
      return notCheckedResult(outCheck.error, json);
    }
  }

  const loaded = loadCorpus(corpusRoot, _fs);
  if (loaded.cases.length === 0) {
    return {
      exitCode: 2,
      output: `No valid cases in ${corpusRoot}\n${renderCorpusSummary(loaded)}`,
      summary: null,
    };
  }

  // Filter cases by flags
  let filtered = loaded.cases;
  if (Array.isArray(includeCategories) && includeCategories.length > 0) {
    const set = new Set(includeCategories);
    filtered = filtered.filter((c) => set.has(c.manifest.category));
  }
  if (urlOnly) filtered = filtered.filter((c) => c.manifest.category.startsWith("url-"));
  if (codeOnly) filtered = filtered.filter((c) => !c.manifest.category.startsWith("url-"));

  if (filtered.length === 0) {
    if (resolvedBaselineSuite) {
      return notCheckedResult("no cases match the supplied filters for baseline comparison", json);
    }
    return { exitCode: 0, output: "No cases match the supplied filters", summary: { total: 0 } };
  }

  // Build the scanner adapter. The code scanner is optional — if the
  // caller didn't supply a gatetest bin, code cases skip with an
  // explicit error rather than dying.
  const codeScanner = gatetestBin
    ? createCodeScannerAdapter({ gatetestBin, _fs, _exec })
    : null;
  const adapter = createScannerAdapter({ _fetch, _codeScanner: codeScanner });

  // codeRoots map (case name → codeRoot)
  const codeRoots = {};
  for (const c of filtered) codeRoots[c.manifest.name] = c.codeRoot;

  const suite = await runSuite({
    cases: filtered.map((c) => c.manifest),
    scanner: adapter,
    codeRoots,
    repeatForDeterminism,
  });

  // Optional: capture baselines
  let captureResult = null;
  if (shouldCaptureBaselines) {
    captureResult = captureBaselines({
      suiteRun: suite,
      corpusRoot,
      runMetadata: {
        capturedBy: capturedBy || `gatetest-reliability@${process.platform}`,
        capturedFrom: capturedFrom || null,
      },
      _fs,
    });
  }

  // Optional: compare against existing baselines
  let driftPerCase = null;
  if (shouldCompareBaselines) {
    driftPerCase = suite.results.map((r) => ({
      name: r.name,
      ...compareCaseToBaseline({ caseResult: r, corpusRoot, _fs }),
    }));
  }

  // Optional: compare suite run against a prior saved suite report
  let suiteDrift = null;
  if (resolvedBaselineSuite) {
    try {
      suiteDrift = detectDrift({
        baseline: resolvedBaselineSuite,
        latest: suite,
        strict: true,
      });
    } catch (err) {
      return notCheckedResult(
        err && err.message ? err.message : `drift detection failed: ${String(err)}`,
        json,
      );
    }
  }

  const reportPayload = { suite, captureResult, driftPerCase, suiteDrift };
  if (outPath !== null && outPath !== undefined) {
    try {
      writeReportAtomic(outPath, reportPayload, _fs);
    } catch (err) {
      return notCheckedResult(
        err && err.message && err.message.startsWith("NOT CHECKED:")
          ? err.message
          : `unable to write --out report "${outPath}": ${err ? err.message : String(err)}`,
        json,
      );
    }
  }

  const output = json
    ? JSON.stringify(reportPayload, null, 2)
    : renderSuiteMarkdown(suite, loaded, { captureResult, driftPerCase, suiteDrift });
  // Default 0 (informational, painkiller philosophy). Under --strict, a failed
  // case, an invalid manifest, baseline drift, or suite drift regressions fail.
  const suiteRegressions = suiteDrift ? suiteDrift.regressions.length : 0;
  const strictFailures = strict
    ? suite.failed
      + loaded.invalid.length
      + (driftPerCase ? driftPerCase.filter((d) => d.status === "drift").length : 0)
      + suiteRegressions
    : 0;

  return {
    exitCode: strictFailures > 0 ? 1 : 0,
    output,
    summary: {
      total: suite.total,
      passed: suite.passed,
      failed: suite.failed,
      passRate: suite.passRate,
      durationMs: suite.durationMs,
      invalidManifests: loaded.invalid.length,
      baselinesWritten: captureResult ? captureResult.filter((r) => r.status === "written").length : null,
      casesWithDrift: driftPerCase ? driftPerCase.filter((d) => d.status === "drift").length : null,
      casesWithoutBaseline: driftPerCase ? driftPerCase.filter((d) => d.status === "no-baseline").length : null,
      suiteRegressions: suiteDrift ? suiteRegressions : null,
      suiteFixes: suiteDrift ? suiteDrift.fixes.length : null,
      outPath: outPath || null,
    },
  };
}

function renderSuiteMarkdown(suite, loaded, extras = {}) {
  const lines = [];
  lines.push("# Reliability suite — run report");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Cases | ${suite.total} |`);
  lines.push(`| Passed | ${suite.passed} |`);
  lines.push(`| Failed | ${suite.failed} |`);
  lines.push(`| Pass rate | ${(suite.passRate * 100).toFixed(1)}% |`);
  lines.push(`| Duration | ${suite.durationMs}ms |`);
  if (loaded && loaded.invalid.length > 0) {
    lines.push(`| Invalid manifests | ${loaded.invalid.length} |`);
  }
  lines.push("");

  const failing = suite.results.filter((r) => !r.passed);
  if (failing.length > 0) {
    lines.push(`## Failing cases (${failing.length})`);
    lines.push("");
    for (const r of failing) {
      lines.push(`### \`${r.name}\` — ${r.category} / ${r.target}`);
      lines.push("");
      for (const issue of r.issues) lines.push(`- ${issue}`);
      if (r.totals) {
        lines.push(`- totals: errors=${r.totals.errors}, warnings=${r.totals.warnings}`);
      }
      lines.push(`- duration: ${r.durationMs}ms`);
      lines.push("");
    }
  } else {
    lines.push("✅ All cases passed.");
  }

  if (extras.captureResult) {
    lines.push("");
    const w = extras.captureResult.filter((r) => r.status === "written").length;
    const e = extras.captureResult.filter((r) => r.status === "errored").length;
    lines.push(`## Baselines captured: ${w} written${e > 0 ? `, ${e} errored` : ""}`);
  }

  if (extras.driftPerCase) {
    const drifted = extras.driftPerCase.filter((d) => d.status === "drift");
    const noBase = extras.driftPerCase.filter((d) => d.status === "no-baseline");
    lines.push("");
    if (drifted.length === 0) {
      lines.push(`## Drift: 0 / ${extras.driftPerCase.length} cases differ from baseline`);
    } else {
      lines.push(`## ⚠️ Drift: ${drifted.length} / ${extras.driftPerCase.length} cases differ from baseline`);
      for (const d of drifted) {
        lines.push(`- **${d.name}**`);
        for (const line of d.drift) lines.push(`  - ${line}`);
      }
    }
    if (noBase.length > 0) {
      lines.push(`- ${noBase.length} case(s) have no baseline yet — run with \`--capture-baselines\` to establish.`);
    }
  }

  if (extras.suiteDrift) {
    lines.push("");
    lines.push(renderDriftMarkdown(extras.suiteDrift));
  }

  return lines.join("\n");
}

module.exports = {
  runReliabilityCli,
  renderSuiteMarkdown,
  loadBaselineRun,
  validateOutPath,
  writeReportAtomic,
};
