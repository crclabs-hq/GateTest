#!/usr/bin/env node
'use strict';
// gluecron-ci-verdict.js — read Gluecron's runs API answer for ONE commit and
// say whether that commit may deploy. Called by pull-deploy.sh when the box's
// origin is Gluecron (docs/deploy/PULL-DEPLOY.md "Deploying from Gluecron").
//
//   node scripts/deploy/gluecron-ci-verdict.js <sha> < runs.json
//
// Input: the body of
//   GET /api/v2/repos/:owner/:repo/actions/workflows/ci.yml/runs?head_sha=<sha>
// ({ total_count, workflow_runs: [{ id, head_sha, status, conclusion, event,
// html_url, created_at }] } — Gluecron src/routes/api-v2.ts serializeRun).
//
// Output: one line, "<verdict> <detail>", verdict one of
//   green    a run on <sha> finished with status AND conclusion "success"
//   red      a run on <sha> failed on the code (conclusion failure / timeout)
//            and no run on <sha> succeeded
//   pending  a run on <sha> is queued or running and none succeeded yet
//   none     no run on <sha> can answer: none exists, or every one ended
//            without judging the code (cancelled, superseded, runner lost)
// Exit 0 for every verdict; exit 2 when the input is not a runs answer —
// pull-deploy.sh treats that as a failure, never as "no runs".
//
// A "not needed" run (status success, conclusion skipped — a paths filter)
// is NOT green here: it says the workflow did not test this commit. ci.yml
// has no paths filter today, so this only matters if one is added.

const RED_CONCLUSIONS = new Set(['failure', 'timeout']);
const UNFINISHED = new Set(['queued', 'running', 'in_progress', 'waiting', 'pending']);

/**
 * PURE. The verdict for `sha` from a parsed runs answer.
 * @param {unknown} body
 * @param {string} sha
 * @returns {{ verdict: 'green'|'red'|'pending'|'none', detail: string } | null}
 *   null when `body` is not a runs answer.
 */
function verdictFor(body, sha) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.workflow_runs)) return null;
  const runs = body.workflow_runs.filter((r) => r && typeof r === 'object' && r.head_sha === sha);
  const describe = (r) => `run ${r.id} (${r.event || 'event?'}, ${r.status}/${r.conclusion || '-'}) ${r.html_url || ''}`.trim();
  const green = runs.find((r) => r.status === 'success' && r.conclusion === 'success');
  if (green) return { verdict: 'green', detail: describe(green) };
  const running = runs.find((r) => UNFINISHED.has(r.status));
  if (running) return { verdict: 'pending', detail: describe(running) };
  const red = runs.find((r) => RED_CONCLUSIONS.has(r.conclusion));
  if (red) return { verdict: 'red', detail: describe(red) };
  if (runs.length === 0) return { verdict: 'none', detail: 'no run of the merge gate on this commit yet' };
  return { verdict: 'none', detail: `no run judged the code: ${describe(runs[0])}` };
}

function main() {
  const sha = process.argv[2] || '';
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    process.stderr.write('usage: gluecron-ci-verdict.js <40-char sha> < runs.json\n');
    process.exit(2);
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch (err) {
      process.stderr.write(`runs answer is not JSON: ${err.message}\n`);
      process.exit(2);
    }
    const v = verdictFor(body, sha);
    if (!v) {
      process.stderr.write('runs answer has no workflow_runs array\n');
      process.exit(2);
    }
    process.stdout.write(`${v.verdict} ${v.detail}\n`);
  });
}

if (require.main === module) main();

module.exports = { verdictFor };
