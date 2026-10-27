#!/usr/bin/env node
'use strict';

// =============================================================================
// FLEET CRAWL DRIVER — run our own engine against every peer platform, one at
// a time, and write three-state verdicts to a JSON file.
// =============================================================================
// Per platform, in order, never concurrently (spawnSync blocks until the child
// ends or its time-box kills it):
//   1. the server probe   node bin/gatetest.js --server <url> --json
//   2. the capped crawl   node bin/gatetest.js --crawl <url> --crawl-max 60 --json
// The platform list, the cap and the time-boxes live in fleet-targets.json.
//
// This script ALWAYS exits 0. A peer platform being down is a finding in the
// result file, not a failure of our CI: a red scheduled job on main is the most
// expensive event in this repo (CLAUDE.md, Usage Doctrine Meter 2). It writes
// the result file after every check, so a runner step cut off by its
// timeout-minutes leaves a partial file that the summary step resolves into
// "not checked" rather than losing it.
//
// No model call, no secret, no telemetry: the children run with
// GATETEST_NO_TELEMETRY=1 so our own scheduled scans never feed the flywheel
// or the usage ledger.
//
//   node scripts/ops/fleet-crawl-run.js [--out fleet-crawl-result.json] [--targets file] [--bin path]
// =============================================================================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./fleet-crawl-lib');

const REPO_ROOT = path.join(__dirname, '..', '..');

function parseArgs(argv) {
  const out = { out: lib.RESULT_FILE, targets: lib.TARGETS_PATH, bin: path.join(REPO_ROOT, 'bin', 'gatetest.js') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--targets') out.targets = argv[++i];
    else if (argv[i] === '--bin') out.bin = argv[++i];
  }
  return out;
}

/** The last parseable JSON object on stdout, or null. */
function parseDoc(stdout) {
  const text = String(stdout || '').trim();
  const candidates = [text, ...text.split(/\r?\n/).reverse()];
  for (const c of candidates) {
    try {
      const doc = JSON.parse(c);
      if (doc && typeof doc === 'object') return doc;
    } catch { /* error-ok: not JSON, try the next candidate */ }
  }
  return null;
}

function runEngine(bin, argv, seconds, target) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [bin, ...argv], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: seconds * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  const durationMs = Date.now() - started;
  if (r.error && r.error.code === 'ETIMEDOUT') return { status: 'timeout', durationMs, target };
  if (r.error) return { status: 'spawn_error', error: r.error.message, durationMs, target };
  return { status: 'ran', exitCode: r.status, doc: parseDoc(r.stdout), durationMs, target };
}

function withEvidenceHeader(entry, argv, startedAt) {
  return { ...entry, command: lib.commandLine(argv), startedAt };
}

function save(file, result) {
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
}

function header(cfg) {
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = process.env.GITHUB_REPOSITORY || null;
  const runId = process.env.GITHUB_RUN_ID || null;
  return {
    schema: lib.SCHEMA,
    generatedAt: new Date().toISOString(),
    sourceHost: process.env.RUNNER_NAME ? `GitHub Actions runner ${process.env.RUNNER_NAME} (${os.platform()})` : `${os.hostname()} (${os.platform()})`,
    runId,
    runUrl: repo && runId ? `${server}/${repo}/actions/runs/${runId}` : null,
    event: process.env.GITHUB_EVENT_NAME || null,
    sha: process.env.GITHUB_SHA || null,
    crawlMaxPages: cfg.crawlMaxPages,
    notChecked: cfg.notChecked || [],
    stepOutcome: null,
  };
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const cfg = lib.loadTargets(opts.targets);
  const result = { ...header(cfg), platforms: cfg.platforms.map(lib.newPlatform) };
  save(opts.out, result);

  cfg.platforms.forEach((target, i) => {
    // The crawl's --report-dir is a sink: the verdict comes from the engine's
    // stdout, nothing reads the dir afterwards. Removed once the crawl is
    // classified (until 2026-10-25 every platform left one in /tmp per run).
    const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-crawl-'));
    const slot = result.platforms[i];
    try {
      const calls = lib.buildInvocations(target, cfg, reportDir);

      const probeStart = new Date().toISOString();
      const probe = lib.classifyProbe(runEngine(opts.bin, calls.probe, cfg.probeTimeoutSeconds, target.url), cfg.probeTimeoutSeconds);
      slot.probe = withEvidenceHeader(probe, calls.probe, probeStart);
      save(opts.out, result);

      const crawlStart = new Date().toISOString();
      const crawl = lib.classifyCrawl(runEngine(opts.bin, calls.crawl, cfg.crawlTimeoutSeconds, target.url), cfg.crawlTimeoutSeconds);
      slot.crawl = withEvidenceHeader(crawl, calls.crawlRepro, crawlStart);
    } finally {
      fs.rmSync(reportDir, { recursive: true, force: true });
    }
    result.platforms[i] = lib.finalizePlatform(slot);
    save(opts.out, result);
    console.log(`${target.name}: probe ${slot.probe.state}${slot.probe.miss ? ' (MISS)' : ''}, crawl ${slot.crawl.state}, verdict ${result.platforms[i].verdict}`);
  });
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    // error-ok: total by design. A driver defect is reported, and the summary
    // step turns whatever was not reached into "not checked"; it never reddens the job.
    console.error(`fleet-crawl-run: NOT CHECKED — driver stopped early: ${err.message}`);
  }
  process.exitCode = 0;
}
