#!/usr/bin/env node
'use strict';
/**
 * GT-S.31: engine wall-clock evidence. Cold (<60 s) and incremental (<5 s)
 * `--suite quick` timings on one target, written to a dated artifact with the
 * exact commands. A target that is missing is recorded NOT CHECKED, never a pass.
 *
 * Usage: node scripts/engine-timing.js --target <git-checkout> [--out artifacts/engine-timings-YYYY-MM-DD.json]
 * Incremental = one tracked file gets an appended comment, then `--diff`; the
 * file is restored from git afterwards.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CLI = path.resolve(__dirname, '..', 'bin', 'gatetest.js');
const LIMITS = Object.freeze({ coldMs: 60000, incrementalMs: 5000 });

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
}

function timed(args, cwd) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 300000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
  const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
  return { command: `node bin/gatetest.js ${args.join(' ')}`, ms, exit: r.status, signal: r.signal };
}

function verdict(run, limit) {
  if (run.signal || run.exit === null || run.exit > 1) return 'NOT CHECKED';
  return run.ms < limit ? 'PASSED' : 'FAILED';
}

function main() {
  const target = arg('--target');
  const out = arg('--out') || path.join('artifacts', `engine-timings-${new Date().toISOString().slice(0, 10)}.json`);
  const doc = { generatedAt: new Date().toISOString(), node: process.version, limits: LIMITS, target, runs: {} };
  if (!target || !fs.existsSync(path.join(target, '.git'))) {
    doc.status = 'NOT CHECKED';
    doc.reason = `target missing or not a git checkout: ${target}`;
  } else {
    const ls = spawnSync('git', ['-C', target, 'ls-files'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    doc.targetTrackedFiles = ls.status === 0 ? ls.stdout.split('\n').filter(Boolean).length : null;
    const common = ['--suite', 'quick', '--project', target, '--no-artifacts'];
    const cold = timed(common, process.cwd());
    cold.verdict = verdict(cold, LIMITS.coldMs);
    const file = fs.readdirSync(target).find((f) => /\.(php|js)$/.test(f));
    const full = file && path.join(target, file);
    const original = full && fs.readFileSync(full);
    let inc;
    try {
      fs.appendFileSync(full, '\n// gt-s31 incremental probe\n');
      inc = timed([...common, '--diff'], process.cwd());
    } finally {
      fs.writeFileSync(full, original);
    }
    inc.verdict = verdict(inc, LIMITS.incrementalMs);
    doc.runs = { cold, incremental: inc, changedFile: file };
    doc.status = [cold, inc].every((r) => r.verdict === 'PASSED') ? 'PASSED' : 'FAILED';
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
}

main();
