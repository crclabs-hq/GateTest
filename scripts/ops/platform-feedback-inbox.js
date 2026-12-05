#!/usr/bin/env node
'use strict';

/**
 * platform-feedback-inbox CLI — surface open cross-platform bug / false-positive
 * reports filed on ccantynz/gatetest with the `platform-feedback` label.
 *
 *   node scripts/ops/platform-feedback-inbox.js [--json] [--repo owner/name] [--label name]
 *
 * Exit 0 = ok (0 open feedback issues), 1 = open_feedback (triage needed),
 * 3 = not_checked (missing token or forge unreadable). Logic lives in
 * src/core/platform-feedback-inbox.js (one definition).
 */

const {
  readPlatformFeedbackInbox,
  describeInbox,
} = require('../../src/core/platform-feedback-inbox');

function parseCliOpts(argv) {
  const opts = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (a === '--label' && argv[i + 1]) opts.label = argv[++i];
  }
  return opts;
}

async function main(argv, out, reader = readPlatformFeedbackInbox) {
  const opts = parseCliOpts(argv);
  const r = await reader({ repo: opts.repo, label: opts.label });
  const d = describeInbox(r);
  out.write(`${opts.json ? JSON.stringify(r) : d.line}\n`);
  return d.code;
}

if (require.main === module) {
  main(process.argv.slice(2), process.stdout).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`not_checked: ${err && err.message ? err.message : String(err)}\n`);
      process.exit(3);
    }
  );
}

module.exports = { main, parseCliOpts };
