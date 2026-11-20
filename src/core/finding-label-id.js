'use strict';
/**
 * FINDING LABEL IDS (ADR-025 stage 1): the id a git host echoes back when it
 * labels a finding we listed in a callback. Opaque: `f1_` + 32 lowercase hex,
 * the first 16 bytes of sha256(scanKey | ruleIdentity | file | line | n).
 *
 * The rule part is `ruleIdentity` (rule-identity.js), the one definition of a
 * rule's identity; this file adds no second notion of one. `scanKey` scopes the
 * id to one scan (the host's eventId when it sent one, else repository@sha), so
 * the same defect on the next head gets a different id. `n` is the occurrence
 * index of the same (rule, file, line) within the list, so two findings of one
 * rule on one line get two ids.
 *
 * The STORE is authoritative, not this hash: a label is accepted only if its id
 * is a row in `scan_finding_ids` (scan-finding-ids-store.js).
 *
 * TODO(host-parity) no-slop-ok (CLAUDE.md-required note): the GitHub callback (website/app/lib/github-callback.js) lists no finding ids yet; its twin is a
 * later ADR-025 stage and is not built here.
 */

const crypto = require('crypto');
const { ruleIdentity } = require('./rule-identity');

const FINDING_ID_RE = /^f1_[0-9a-f]{32}$/;

/** The scan scope of an id: the host's event id when valid, else `repository@sha`. */
function scanKeyOf({ eventId, repository, sha }) {
  if (typeof eventId === 'string' && eventId) return `event:${eventId.toLowerCase()}`;
  return `scan:${String(repository || '').toLowerCase()}@${String(sha || '').toLowerCase()}`;
}

function mintOne(scanKey, rule, file, line, n) {
  const digest = crypto.createHash('sha256')
    .update([scanKey, rule, file, line === null || line === undefined ? '' : String(line), String(n)].join('|'))
    .digest('hex');
  return `f1_${digest.slice(0, 32)}`;
}

/**
 * Ids for a finding list, aligned with it. A finding is `{ rule, file, line }`.
 * Deterministic in (scanKey, list order): the same input yields the same ids;
 * a different rule, file, line or scan yields a different one.
 * @returns {string[]}
 */
function mintFindingIds(scanKey, findings) {
  const seen = new Map();
  return (findings || []).map((f) => {
    const file = typeof f.file === 'string' ? f.file : '';
    const line = Number.isInteger(f.line) ? f.line : null;
    const rule = ruleIdentity({ name: String(f.rule || ''), file });
    const slot = `${rule}|${file}|${line}`;
    const n = seen.get(slot) || 0;
    seen.set(slot, n + 1);
    return mintOne(scanKey, rule, file, line, n);
  });
}

module.exports = { mintFindingIds, scanKeyOf, FINDING_ID_RE };
