#!/usr/bin/env node
'use strict';
/**
 * Generates docs/contracts/events-push-validator.v1.json: the rules of
 * POST /api/events/push, measured by running the REAL validator
 * (website/app/lib/events-push.js) against a fixed table of probe bodies.
 * Nothing here restates a rule; each probe records what the code did.
 * No date and no host path in the output, so it is deterministic.
 *
 *   node scripts/generate-events-push-contract.js          write the file
 *   node scripts/generate-events-push-contract.js --check  exit 1 on drift
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SOURCE = 'website/app/lib/events-push.js';
const OUT = path.join(ROOT, 'docs', 'contracts', 'events-push-validator.v1.json');
const { validatePushPayload, normaliseLegacyPayload } = require(path.join(ROOT, SOURCE));
const { SUPERSEDES_MAX_LEN, QUEUE_REASON_MAX_LEN } = require(path.join(ROOT, 'website/app/lib/scan-queue-store.js'));

const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const EID = '11111111-2222-3333-4444-555555555555';
const AT = '2026-01-01T00:00:00.000Z';
const full = (over = {}) => ({ eventId: EID, eventType: 'push.received', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', emittedAt: AT, ...over });
const without = (o, ...keys) => { const c = { ...o }; for (const k of keys) delete c[k]; return c; };
const legacy = (over = {}) => ({ repository: 'o/r', ref: 'refs/heads/main', sha: SHA, source: 'gluecron', mode: 'async', ...over });

/** [field, label, body]: the fixed probe table. Order is the output order. */
function probeTable() {
  const t = [];
  const add = (field, label, body) => t.push({ field, label, body });
  add('shape', 'body is not an object (null)', null);
  add('shape', 'body is not an object (string)', 'x');
  add('shape', 'signal bus shape, minimal', full());
  add('eventId', 'missing eventId, with eventType (not legacy, refused)', without(full(), 'eventId'));
  add('eventId', 'empty eventId, with eventType', full({ eventId: '' }));
  add('eventId', 'non-string eventId, with eventType', full({ eventId: 7 }));
  add('eventId', 'eventId without eventType: legacy, sender id kept, eventType added', without(full(), 'eventType'));
  add('eventId', 'neither eventId nor eventType: legacy, eventId derived', without(full(), 'eventId', 'eventType'));
  add('eventId', 'empty eventId without eventType: eventId derived', without(full({ eventId: '' }), 'eventType'));
  add('eventId', 'non-string eventId without eventType (refused)', without(full({ eventId: 7 }), 'eventType'));
  add('eventType', 'wrong eventType', full({ eventType: 'push' }));
  add('eventType', 'empty eventType: legacy, eventType added', full({ eventType: '' }));
  add('repository', 'owner/name', full({ repository: 'owner/name' }));
  add('repository', 'no slash', full({ repository: 'name' }));
  add('repository', 'two slashes', full({ repository: 'a/b/c' }));
  add('repository', 'non-string', full({ repository: 5 }));
  add('sha', 'uppercase sha: accepted, lowercased on legacy shape only', without(full({ sha: 'A'.repeat(40) }), 'eventType'));
  add('sha', 'uppercase sha with eventType: accepted, kept as sent', full({ sha: 'A'.repeat(40) }));
  add('sha', '39 hex', full({ sha: 'a'.repeat(39) }));
  add('sha', '41 hex', full({ sha: 'a'.repeat(41) }));
  add('sha', 'non-hex', full({ sha: 'g'.repeat(40) }));
  add('sha', 'non-string', full({ sha: 5 }));
  add('ref', 'missing ref', without(full(), 'ref'));
  add('ref', 'empty ref', full({ ref: '' }));
  add('pullRequestNumber', 'absent: null', full());
  add('pullRequestNumber', 'null', full({ pullRequestNumber: null }));
  add('pullRequestNumber', 'integer', full({ pullRequestNumber: 7 }));
  add('pullRequestNumber', 'zero', full({ pullRequestNumber: 0 }));
  add('pullRequestNumber', 'numeric string, coerced with Number()', full({ pullRequestNumber: '7' }));
  add('pullRequestNumber', 'negative', full({ pullRequestNumber: -1 }));
  add('pullRequestNumber', 'fraction', full({ pullRequestNumber: 1.5 }));
  add('pullRequestNumber', 'non-numeric string', full({ pullRequestNumber: 'x' }));
  add('pullRequestNumber', 'empty string coerces to 0', full({ pullRequestNumber: '' }));
  add('baseSha', 'absent: null', full());
  add('baseSha', 'valid', full({ baseSha: BASE }));
  add('baseSha', 'uppercase: lowercased', full({ baseSha: 'B'.repeat(40) }));
  add('baseSha', 'null', full({ baseSha: null }));
  add('baseSha', 'short', full({ baseSha: 'abc' }));
  add('baseSha', 'non-string', full({ baseSha: 5 }));
  add('baseSha', 'all-zero is refused (branch creation omits it)', full({ baseSha: '0'.repeat(40) }));
  add('emittedAt', 'missing, with eventType', without(full(), 'emittedAt'));
  add('emittedAt', 'empty, with eventType', full({ emittedAt: '' }));
  add('emittedAt', 'non-string', full({ emittedAt: 5 }));
  add('emittedAt', 'legacy body without emittedAt: filled with the receive time (output elided)', legacy());
  add('supersedes', 'absent: null', full());
  add('supersedes', 'valid', full({ supersedes: 'evt-1' }));
  add('supersedes', `${SUPERSEDES_MAX_LEN} chars (max)`, full({ supersedes: 's'.repeat(SUPERSEDES_MAX_LEN) }));
  add('supersedes', `${SUPERSEDES_MAX_LEN + 1} chars`, full({ supersedes: 's'.repeat(SUPERSEDES_MAX_LEN + 1) }));
  add('supersedes', 'empty string', full({ supersedes: '' }));
  add('supersedes', 'non-string', full({ supersedes: 5 }));
  add('reason', 'absent: null', full());
  add('reason', 'merge_gate', full({ reason: 'merge_gate' }));
  add('reason', 'mixed case: lowercased', full({ reason: 'ReRequest' }));
  add('reason', `${QUEUE_REASON_MAX_LEN} chars (max)`, full({ reason: 'r'.repeat(QUEUE_REASON_MAX_LEN) }));
  add('reason', `${QUEUE_REASON_MAX_LEN + 1} chars`, full({ reason: 'r'.repeat(QUEUE_REASON_MAX_LEN + 1) }));
  add('reason', 'leading underscore', full({ reason: '_x' }));
  add('reason', 'space inside', full({ reason: 'a b' }));
  add('reason', 'empty string', full({ reason: '' }));
  add('reason', 'non-string', full({ reason: 5 }));
  add('legacy', 'gate.ts shape, no eventId: derived eventId, defaults filled', legacy());
  add('legacy', 'gate.ts shape with baseSha (uppercase lowercased)', legacy({ emittedAt: AT, baseSha: 'B'.repeat(40) }));
  add('legacy', 'legacy keeps reason, supersedes and defaultBranch', legacy({ emittedAt: AT, reason: 'merge_gate', supersedes: 'evt-1', defaultBranch: 'main' }));
  add('legacy', 'legacy repository not a string stays untouched (refused)', legacy({ repository: 5 }));
  add('diffFiles', 'files array: deduplicated count extracted', full({ files: ['src/a.js', './src//a.js'] }));
  add('diffFiles', 'commits added/modified/removed: unique count extracted', full({ commits: [{ added: ['a.js'], modified: ['b.js'] }] }));
  add('diffFiles', 'explicit diff_files integer accepted', full({ diff_files: 25 }));
  return t;
}

function runProbe({ field, label, body }) {
  const normalised = normaliseLegacyPayload(body);
  const result = validatePushPayload(normalised);
  const stamped = !!(body && typeof body === 'object' && !body.eventType && !body.emittedAt && result.ok);
  const out = { field, label, input: body, verdict: result.ok ? 'accepted' : 'refused' };
  if (result.ok) {
    const payload = { ...result.payload };
    if (stamped) payload.emittedAt = '<receive time, ISO-8601>';
    out.normalised = payload;
  } else out.error = result.error;
  return out;
}

// The git blob object id, computed by git itself (no hand-rolled hash).
// --no-filters hashes the raw file bytes; a missing git or a bad id throws.
function blobSha(file) {
  const id = execFileSync('git', ['hash-object', '--no-filters', '--', file], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(id)) throw new Error(`git hash-object returned an unusable id for ${file}`);
  return id;
}

function generate() {
  const probes = probeTable().map(runProbe);
  return {
    contract: 'events-push-validator',
    version: 1,
    generatedBy: 'scripts/generate-events-push-contract.js',
    note: 'Measured by running the real validator on each probe; do not edit by hand. Refused bodies are HTTP 400 with error "malformed: <error>".',
    provenance: { sourceFile: SOURCE, sourceBlobSha: blobSha(SOURCE) },
    limits: { supersedesMaxLen: SUPERSEDES_MAX_LEN, reasonMaxLen: QUEUE_REASON_MAX_LEN },
    probeCount: probes.length,
    probes,
  };
}

const render = () => JSON.stringify(generate(), null, 2) + '\n';

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const same = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === render();
    console.log(same ? 'events-push contract: up to date' : 'events-push contract: DRIFT, run node scripts/generate-events-push-contract.js');
    process.exit(same ? 0 : 1);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, render());
  console.log(`wrote ${path.relative(ROOT, OUT)} (${generate().probeCount} probes)`);
}

module.exports = { generate, render, OUT };
