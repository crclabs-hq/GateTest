/**
 * /admin/secrets — pure logic for "is the stored value the one the running
 * process holds?": the per-row mark and the header's N-of-M line.
 *
 * Split from ./logic.js (2026-10-16, which sits at its per-file ceiling) on
 * the same rules: plain CommonJS so node:test can require it, marks name a
 * console mark KIND (admin/_ui/marks.ts — shape, never hue), and nothing here
 * ever sees a secret value: the listing sends only a state word per row.
 */

// CommonJS on both sides (see ./logic.js), so a plain require of the one list.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { RUNNING_STATES } = require('../../lib/secrets/running-states.js');

/**
 * The mark beside a stored row: is the stored value the one the running
 * process holds? `kind` is a console mark (admin/_ui/marks.ts) — shape, never
 * hue. Returns null for 'not_stored' (nothing of the panel's to be running).
 * A missing or unknown answer is "cannot tell", never a pass.
 *
 * @param {string | undefined} running
 * @returns {{ kind: 'pass' | 'medium' | 'high' | 'notrun', label: string } | null}
 */
function runningMark(running) {
  switch (running) {
    case 'not_stored':
      return null;
    case 'live':
      return { kind: 'pass', label: 'In the running process' };
    case 'pending_restart':
      return { kind: 'medium', label: 'Waiting for the restart' };
    case 'shadowed':
      return { kind: 'high', label: 'Not running — another value is' };
    default:
      return { kind: 'notrun', label: 'Cannot tell if it is running' };
  }
}

/**
 * The header's running-process line, three states:
 *   ok          — every stored value is the one in the running process
 *   waiting     — at least one is not there yet (or is shadowed)
 *   cannot_tell — the store could not be read, or the server did not say
 *                 (an older server sends no `running` field) — never a pass
 *
 * @param {{ storeReady?: boolean, items?: readonly { running?: string }[] } | undefined} data
 * @returns {{ state: 'ok' | 'waiting' | 'cannot_tell', kind: 'pass' | 'low' | 'medium' | 'notrun', text: string, detail: string }}
 */
function runningSummary(data) {
  const cannot = (why) => ({ state: 'cannot_tell', kind: 'notrun', text: 'Cannot tell which stored values are in the running process', detail: why });
  if (!data || !Array.isArray(data.items)) return cannot('the listing had no items');
  if (!data.storeReady) return cannot('the store could not be read');
  if (data.items.some((i) => !RUNNING_STATES.includes(i && i.running))) return cannot('the server did not report it — it may predate this check');
  const stored = data.items.filter((i) => i.running !== 'not_stored');
  const live = stored.filter((i) => i.running === 'live').length;
  const total = stored.length;
  const text = `${live} of ${total} stored value${total === 1 ? ' is' : 's are'} in the running process`;
  if (total === 0) return { state: 'ok', kind: 'low', text, detail: 'nothing is stored here yet' };
  if (live === total) return { state: 'ok', kind: 'pass', text, detail: '' };
  const pending = stored.filter((i) => i.running === 'pending_restart').length;
  const shadowed = stored.filter((i) => i.running === 'shadowed').length;
  const parts = [];
  if (pending) parts.push(`${pending} waiting for the restart`);
  if (shadowed) parts.push(`${shadowed} shadowed by another value`);
  return { state: 'waiting', kind: 'medium', text, detail: parts.join(' · ') };
}

module.exports = { RUNNING_STATES, runningMark, runningSummary };
