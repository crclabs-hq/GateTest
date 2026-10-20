#!/usr/bin/env node
'use strict';

/**
 * trainer-pr — open or update the ONE rolling "Flywheel trainer report" pull
 * request, then start the merge gate on its branch. Called by
 * .gluecron/workflows/trainer-nightly.yml after it has pushed
 * `flywheel/trainer-report`; replaces the `gh pr create || gh pr edit` /
 * `gh workflow run` shell of .github/workflows/trainer-nightly.yml, which
 * cannot run on Gluecron (no `gh` on the runner, no GraphQL).
 *
 *   node scripts/ops/trainer-pr.js --branch flywheel/trainer-report --base main \
 *        --date 2026-10-18 --not-checked .gatetest-train/not-checked.txt --dispatch ci.yml
 *
 * What it does NOT do, on purpose: merge, or arm auto-merge. The original
 * ran `gh pr merge --auto --squash`. The merge contract (header of
 * .gluecron/workflows/ci.yml) is a recorded GREEN gate run on the exact head
 * plus an independent review, so a bot that merges its own PR would bypass
 * it. The PR waits for both.
 *
 * Why it dispatches the gate: a push or PR made with a job token starts no
 * workflow run, except workflow_dispatch (Gluecron src/lib/workflow-token.ts
 * workflowTokenSuppressesRun, EVENTS_A_TOKEN_MAY_START), so without this the
 * PR would never have a gate run on its head.
 *
 * Exit codes: 0 done, 1 the host answered with a failure, 2 bad arguments,
 * 3 NOT CHECKED (no token, refused, unreachable: nothing was verified).
 */

const fs = require('fs');
const { createClient, ForgeNotChecked } = require('./forge-rest');

function parseArgs(argv) {
  const opts = { branch: 'flywheel/trainer-report', base: 'main', date: null, notChecked: null, dispatch: null };
  const flags = { '--branch': 'branch', '--base': 'base', '--date': 'date', '--not-checked': 'notChecked', '--dispatch': 'dispatch' };
  for (let i = 0; i < argv.length; i++) {
    const key = flags[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(`unknown or incomplete argument "${argv[i]}"`);
    opts[key] = argv[++i];
  }
  if (opts.date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new Error(`--date must be YYYY-MM-DD, got "${opts.date}"`);
  return opts;
}

/** Reasons a trainer did not really run tonight, one per line; missing file = none. */
function readNotChecked(file) {
  if (!file) return [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Title and body of the rolling PR. Pure. */
function renderTrainerPr({ date, notChecked = [] }) {
  const body = [
    `## Nightly flywheel trainer report (through ${date})`,
    '',
    notChecked.length
      ? `All 8 trainers ran, but ${notChecked.length} report(s) are NOT CHECKED tonight (listed at the end) — an empty section there is not a clean result. Review each section and merge to land reports in docs/trainer/.`
      : 'All 8 trainers ran. Review each section and merge to land reports in docs/trainer/.',
    '',
    '**Pending rule files** (if any) are under `website/app/lib/rule-based-fixer-pending/` — verify the source SHAs in the header comment, then move the rule into `rule-based-fixer.js` RULES array.',
    '',
    '**Pending test stubs** (if any) are under `tests/auto-generated/*.pending.test.js` — fill in assertions and rename to `.test.js` to activate.',
    '',
    'This is a ROLLING PR — rebuilt on current `main` every night, carrying every night not yet merged.',
    '',
    '**This PR does not merge itself.** It needs a recorded GREEN "CI — merge gate" run on its exact head and an independent review, both recorded here.',
  ];
  if (notChecked.length) {
    body.push('', '### NOT CHECKED tonight', '', ...notChecked.map((r) => `- ${r}`));
  }
  return { title: `Flywheel trainer report — ${date}`, body: body.join('\n') };
}

async function publishTrainerPr({ client, branch, base, date, notChecked }) {
  const { title, body } = renderTrainerPr({ date, notChecked });
  return client.upsertPull({ head: branch, base, title, body });
}

const verdict = (err) => (err instanceof ForgeNotChecked ? ['NOT CHECKED', 3] : ['FAILED', 1]);

async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr.write(`trainer-pr: ${err.message}\n`);
    return 2;
  }
  const date = opts.date || new Date().toISOString().slice(0, 10);
  const client = deps.client || createClient({ env: deps.env || process.env });
  let pr;
  try {
    pr = await publishTrainerPr({ client, ...opts, date, notChecked: readNotChecked(opts.notChecked) });
  } catch (err) {
    const [word, code] = verdict(err);
    io.stdout.write(`trainer-pr: ${word} — ${err.message}; the trainer PR was not confirmed, so no gate run was requested\n`);
    return code;
  }
  io.stdout.write(`trainer-pr: ${pr.action} PR #${pr.number}${pr.url ? ` ${pr.url}` : ''} (head ${opts.branch}, base ${opts.base}); not auto-merging\n`);
  if (!opts.dispatch) {
    io.stdout.write('trainer-pr: NOT CHECKED — no merge-gate run was requested for this head\n');
    return 3;
  }
  try {
    const gate = await client.dispatchWorkflow(opts.dispatch, opts.branch);
    io.stdout.write(`trainer-pr: dispatched ${gate.file} on ${gate.ref}; the merge needs that run GREEN on this head\n`);
    return 0;
  } catch (err) {
    const [word, code] = verdict(err);
    io.stdout.write(`trainer-pr: ${word} — ${err.message}; PR #${pr.number} has NO gate run on its head until ${opts.dispatch} is started on ${opts.branch} by hand\n`);
    return code;
  }
}

module.exports = { parseArgs, publishTrainerPr, readNotChecked, renderTrainerPr, main };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
