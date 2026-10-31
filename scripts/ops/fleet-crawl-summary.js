#!/usr/bin/env node
'use strict';

// =============================================================================
// FLEET CRAWL SUMMARY — turn the driver's result file into the final, signed-off
// verdicts and the human summary for the run page.
// =============================================================================
// Runs with `if: always()` after the crawl step. It resolves anything the
// driver did not reach (a step cut off by its time-box, a driver crash) into
// "not checked" with the reason, rewrites the result file that gets uploaded
// as the run artifact, and appends a markdown summary to $GITHUB_STEP_SUMMARY.
// The authenticated journey and the head-to-head number are always listed as
// "not checked" with their reason (Doctrine #6: say what was not checked).
//
// Always exits 0 — the verdicts are data; they are never this job's conclusion.
//
//   node scripts/ops/fleet-crawl-summary.js [--result file] [--step-outcome success|failure|cancelled]
// =============================================================================

const fs = require('node:fs');
const lib = require('./fleet-crawl-lib');

const ICON = { clean: 'CLEAN', found: 'FOUND', not_checked: 'NOT CHECKED' };

function parseArgs(argv) {
  const out = { result: lib.RESULT_FILE, stepOutcome: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--result') out.result = argv[++i];
    else if (argv[i] === '--step-outcome') out.stepOutcome = argv[++i];
  }
  return out;
}

/** The driver's file, or an all-"not checked" result when it never wrote one. */
function loadOrEmpty(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    const cfg = lib.loadTargets();
    return {
      schema: lib.SCHEMA, generatedAt: new Date().toISOString(), runId: process.env.GITHUB_RUN_ID || null, runUrl: null,
      event: process.env.GITHUB_EVENT_NAME || null, sourceHost: null, sha: process.env.GITHUB_SHA || null,
      crawlMaxPages: cfg.crawlMaxPages, notChecked: cfg.notChecked || [], stepOutcome: null,
      platforms: cfg.platforms.map(lib.newPlatform),
    };
  }
}

const cell = (c) => `${ICON[c.state]}${c.miss ? ' (MISS)' : ''}`;

const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

/** One line of time for a platform: median / p95 TTFB, total, and where the rest went. */
function timingSummaryLine(t) {
  if (!t) return 'NOT REPORTED (the crawl printed no timing)';
  const ttfb = t.medianTtfbMs === null || t.medianTtfbMs === undefined ? 'no TTFB recorded' : `TTFB median ${t.medianTtfbMs}ms, p95 ${t.p95TtfbMs}ms`;
  const b = t.breakdownMs;
  const parts = b ? `; page fetches ${secs(b.pageNetwork)}, asset/link checks ${secs(b.subrequestNetwork)}, politeness delay ${secs(b.politenessDelay)}, Retry-After waits ${secs(b.retryAfterWait)}, other ${secs(b.other)}` : '';
  return `${t.pages ?? '?'} page(s) in ${t.totalCrawlMs === null || t.totalCrawlMs === undefined ? '?' : secs(t.totalCrawlMs)}, ${ttfb}, ${t.http429} HTTP 429${parts}`;
}

function limitedLine(urls) {
  if (urls === null || urls === undefined) return '429s: NOT REPORTED';
  if (urls.length === 0) return '429s: none';
  return `429s: ${urls.map((u) => `${u.url} (Retry-After ${u.retryAfter ?? 'none'})`).join(', ')}`;
}

function notFetchedLine(p) {
  const n = (v) => (v === null || v === undefined ? 'NOT REPORTED' : v);
  return `Not fetched: ${n(p.robotsSkipped)} page(s) (robots.txt Disallow), ${n(p.sensitiveSkipped)} sensitive auth URL(s)`;
}

function platformSection(p) {
  const lines = [`### ${p.name} — ${ICON[p.verdict]}`, ''];
  for (const [label, c] of [['Server probe', p.probe], ['Crawl', p.crawl]]) {
    if (c.state === 'not_checked') lines.push(`- ${label}: **NOT CHECKED** — ${c.reason}`);
    else lines.push(`- ${label}: **${ICON[c.state]}**${c.pagesScanned !== undefined ? `, ${c.pagesScanned} page(s) crawled` : ''}${c.findingsTotal ? `, ${c.findingsTotal} finding(s)` : ''}`);
    for (const f of (c.findings || []).slice(0, 10)) lines.push(`  - \`${f.id}\` ${f.severity}: ${f.message}`);
    if ((c.findingsTotal || 0) > 10) lines.push(`  - ... ${c.findingsTotal - 10} more in the run artifact`);
  }
  if (p.crawl.state !== 'not_checked' || p.timing) {
    lines.push(`- Timing: ${timingSummaryLine(p.timing)}`);
    lines.push(`- ${limitedLine(p.http429Urls)}`);
    lines.push(`- ${notFetchedLine(p)}`);
  }
  return `${lines.join('\n')}\n`;
}

function renderSummary(result) {
  const out = [
    '## Fleet crawl',
    '',
    `Generated ${result.generatedAt} on ${result.sourceHost || 'unknown host'}${result.stepOutcome && result.stepOutcome !== 'success' ? `; crawl step outcome: **${result.stepOutcome}**` : ''}.`,
    'Verdicts are data: a peer platform being down is a finding here, never this job\'s conclusion.',
    '',
    '| Platform | Server probe | Crawl | Verdict |',
    '| --- | --- | --- | --- |',
    ...result.platforms.map((p) => `| ${p.name} | ${cell(p.probe)} | ${cell(p.crawl)} | **${ICON[p.verdict]}** |`),
    '',
    ...result.platforms.map(platformSection),
    '',
    '### Not checked by this workflow',
    '',
    ...(result.notChecked || []).map((n) => `- **${n.check}** — NOT CHECKED: ${n.reason}`),
  ];
  return `${out.join('\n')}\n`;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const result = lib.resolvePending(loadOrEmpty(opts.result), opts.stepOutcome);
  fs.writeFileSync(opts.result, `${JSON.stringify(result, null, 2)}\n`);
  const md = renderSummary(result);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, md);
  console.log(md);
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    // error-ok: total by design; the verdicts are data, never this job's conclusion.
    console.error(`fleet-crawl-summary: NOT CHECKED — could not write the summary: ${err.message}`);
  }
  process.exitCode = 0;
}

module.exports = { main, renderSummary, parseArgs, timingSummaryLine, limitedLine };
