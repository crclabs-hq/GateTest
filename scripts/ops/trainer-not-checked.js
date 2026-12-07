#!/usr/bin/env node
'use strict';

/**
 * trainer-not-checked — print one line per NOT CHECKED entry found in the
 * nightly trainers' JSON reports, for .gatetest-train/not-checked.txt.
 *
 *   node scripts/ops/trainer-not-checked.js pattern-miner=.gatetest-train/report.json \
 *        hacker-news=.gatetest-train/hacker-news.json ... >> .gatetest-train/not-checked.txt
 *
 * Each trainer writes `notChecked: [{ input, reason }]` into its report
 * (website/app/lib/trainers/not-checked.js). Until 2026-10-25 nothing read
 * them: the adversarial-mutator's "baseline gate run produced no parseable
 * output — aborting" sat in its errors[] under a "No coverage holes" line,
 * and the run was green. The workflow lists these lines in the PR body and
 * its verdict step turns the run red on any of them.
 *
 * A report that is missing or is not JSON is itself a line: a trainer that
 * did not finish checked nothing. Prints nothing when every report is clean.
 * Exit 0 always (the verdict step decides); exit 2 on a malformed argument.
 */

const fs = require('fs');

function linesFor(name, file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [`${name}: no report was written, so it did not run to completion`];
  }
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return [`${name}: its report is not valid JSON, so whether it checked anything is unknown`];
  }
  const list = report && Array.isArray(report.notChecked) ? report.notChecked : [];
  return list.map((n) => `${name}: ${n && n.input ? `${n.input}: ` : ''}${n && n.reason ? n.reason : 'no reason given'}`);
}

// The workflow's own calibrator step already writes "confidence-calibrator:
// DATABASE_URL is not set ..." to not-checked.txt before this runs; the
// calibrator's report says the same fact again. One fact is one line: drop a
// report line about an unset DATABASE_URL when the file already has one for
// that trainer.
const UNSET = /DATABASE_URL is not set/;
function alreadySaid(existing, line) {
  if (!UNSET.test(line)) return false;
  const name = line.slice(0, line.indexOf(':') + 1);
  return existing.split('\n').some((l) => l.startsWith(name) && UNSET.test(l));
}

function main(argv, existingPath = '.gatetest-train/not-checked.txt') {
  let resolvedExisting = existingPath;
  const pairs = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--existing' || arg.startsWith('--existing=')) {
      const val = arg === '--existing' ? argv[++i] : arg.slice(11);
      if (val === undefined || !val.trim() || val.startsWith('-')) {
        process.stderr.write('trainer-not-checked: --existing requires a non-empty file path\n');
        return 2;
      }
      resolvedExisting = val;
      continue;
    }
    pairs.push(arg);
  }
  let existing = '';
  try { existing = fs.readFileSync(resolvedExisting, 'utf8'); } catch { /* error-ok — no file means nothing was said before */ }
  const out = [];
  for (const arg of pairs) {
    const eq = arg.indexOf('=');
    if (eq <= 0 || eq === arg.length - 1) {
      process.stderr.write(`trainer-not-checked: expected name=path, got "${arg}"\n`);
      return 2;
    }
    out.push(...linesFor(arg.slice(0, eq), arg.slice(eq + 1)).filter((l) => !alreadySaid(existing, l)));
  }
  if (out.length) process.stdout.write(out.join('\n') + '\n');
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { linesFor, main, alreadySaid };
