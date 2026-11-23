#!/usr/bin/env node
'use strict';

/**
 * deploy-log-tail — which step of deploy-on-box.sh failed, and the last lines
 * that step printed, redacted and capped, for pull-deploy.sh's status line.
 *
 * Why (2026-10-25): PR 6987 merged, the box's build failed, and the only thing
 * anyone outside the box could see was "deploy-on-box.sh exited 1". The same
 * build at the same commit succeeded locally, so the cause was on the box
 * (npm install, the environment, something transient) — and undiagnosable
 * without a shell there. deploy-on-box.sh now prints `[deploy] step: <name>`
 * at the start of every phase; pull-deploy.sh captures its output and pipes it
 * through this script.
 *
 * Output (CLI): two lines on stdout.
 *   1. the failing step: the LAST marker line naming a step in STEPS, or ""
 *      when the output carries none (a deploy script from before the markers).
 *   2. JSON.stringify(tail) — one line, already JSON-escaped, so the shell
 *      splices it into the status file without escaping anything itself.
 *
 * Redaction: the log is output this repository did not write (npm, next, git,
 * systemd). Both of the repository's redaction definitions are applied, in
 * this order, and nothing here adds a pattern of its own:
 *   - scripts/lib/chatlog.js `redactSecrets` — the transcript redactor, which
 *     knows a Gluecron deploy token (gcdt_…, the box's one credential), URL
 *     userinfo, `Authorization:` headers and NAME=value assignments whose
 *     name says credential (an env value is never written);
 *   - src/modules/secrets.js `redactSecrets` — the secret scanner's own
 *     pattern table, the one the medic fixer applies to a CI log tail
 *     (website/app/lib/medic/fixer.js), for whatever the first missed.
 * Transcript redactor first: it recognises its own `[redacted:` markers, so
 * the scanner's pass leaves them alone. The other order left debris such as
 * `STRIPE_SECRET_KEY=[redacted:env-value] Stripe Live Key]` (review of PR
 * 6994) — nothing leaked, but the line no longer said what it was.
 *
 * `--carry <status file>` prints the same two lines for the step and tail the
 * LAST status line already holds — what pull-deploy.sh repeats on a tick
 * held by its backoff, so the reason stays visible while it waits.
 * The tail is still not public: the status file is served by
 * /api/platform-status (CORS *), and a build log can carry absolute paths,
 * internal hosts and file contents no pattern recognises. pull-deploy.sh
 * writes it to the status file; website/app/lib/pull-deploy-status.js returns
 * it only to the admin ops snapshot (/api/admin/ops), never to the public
 * endpoint, which gets the step name alone.
 */

const { redactSecrets: redactScannerShapes } = require('../../src/modules/secrets');
const { redactSecrets: redactLogShapes } = require('../lib/chatlog');
const { stripAnsi, tailOf } = require('../../website/app/lib/heal/ci-log');

/**
 * Every step deploy-on-box.sh announces, in order. A marker naming anything
 * else is not a step (tests/pull-deploy-build.test.js keeps this
 * list equal to the script's `step` calls).
 */
const STEPS = Object.freeze([
  'sync',
  'toolchain',
  'build-lock',
  'npm-install-root',
  'npm-install-website',
  'browser',
  'prebuild',
  'build',
  'migrate',
  'swap',
  'units',
  'drain',
  'restart',
  'health',
]);

/** Lines of the failing step kept, longest kept line, and the whole tail's cap. */
const TAIL_MAX_LINES = 20;
const TAIL_MAX_LINE_CHARS = 300;
const TAIL_MAX_CHARS = 2000;

const MARKER = /^\[deploy\] step: ([a-z-]+)$/;
// C0 controls other than tab, and DEL — a terminal's carriage-return
// progress bars and bells, which mean nothing in a status line.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * @param {string} text  deploy-on-box.sh's combined output
 * @returns {{ step: string, tail: string }}
 */
function failingStep(text) {
  const lines = stripAnsi(String(text || '')).split(/\r?\n/);
  let step = '';
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = MARKER.exec(lines[i]);
    if (m && STEPS.includes(m[1])) {
      step = m[1];
      from = i + 1;
    }
  }
  const stepText = lines
    .slice(from)
    .map((l) => l.replace(CONTROL, '').trimEnd())
    .filter((l) => l !== '')
    .join('\n');
  // Redact BEFORE any cut: a cut through the middle of a credential could
  // leave a fragment too short for any pattern to recognise.
  const kept = redactScannerShapes(redactLogShapes(stepText))
    .split('\n')
    .slice(-TAIL_MAX_LINES)
    .map((l) => (l.length > TAIL_MAX_LINE_CHARS ? `${l.slice(0, TAIL_MAX_LINE_CHARS)} …` : l));
  return { step, tail: tailOf(kept.join('\n'), TAIL_MAX_CHARS) };
}

/**
 * The step and tail recorded on the last non-empty line of a status file
 * (`step` only if it is a known step; anything unreadable is empty).
 * @param {string} raw  the status file's contents
 * @returns {{ step: string, tail: string }}
 */
function carried(raw) {
  const last = String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean).pop();
  let line = null;
  try {
    line = last ? JSON.parse(last) : null;
  } catch {
    line = null;
  }
  if (!line || typeof line !== 'object') return { step: '', tail: '' };
  return {
    step: typeof line.step === 'string' && STEPS.includes(line.step) ? line.step : '',
    tail: typeof line.logTail === 'string' ? line.logTail : '',
  };
}

module.exports = { STEPS, TAIL_MAX_LINES, TAIL_MAX_LINE_CHARS, TAIL_MAX_CHARS, failingStep, carried };

if (require.main === module && process.argv[2] === '--carry') {
  let raw = '';
  try {
    raw = require('fs').readFileSync(process.argv[3], 'utf8');
  } catch {
    raw = '';
  }
  const { step, tail } = carried(raw);
  process.stdout.write(`${step}\n${JSON.stringify(tail)}\n`);
} else if (require.main === module) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const { step, tail } = failingStep(Buffer.concat(chunks).toString('utf8'));
    process.stdout.write(`${step}\n${JSON.stringify(tail)}\n`);
  });
}
