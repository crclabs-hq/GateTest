/**
 * /admin/secrets — pure logic for the Tallrig source card and the table's
 * "where does this value come from" column (GT-F.96).
 *
 * Split from ./logic.js (at its per-file ceiling) on the same rules: plain
 * CommonJS so node:test can require it, marks name a console mark KIND
 * (admin/_ui/marks.ts: shape, never hue), and nothing here ever sees a secret
 * value — the listing sends names, fingerprints and reason words only.
 */

// CommonJS on both sides (see ./logic.js), so a plain require of the one definition.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { relativeTime, shortFingerprint } = require('./logic.js');

/** The one line shown beside the break-glass disclosure. */
const LOCAL_OVERRIDE_WARNING = 'Tallrig is the source of truth; a local value overrides it until removed.';

/** What an owner does on a box that has never pulled. Plain words, in order. */
const SETUP_STEPS = Object.freeze([
  'Mint a GateTest-tenant platform key in Tallrig.',
  'Add TALLRIG_ENV_PULL_KEY to the box env file.',
  'Run the installer.',
]);

/**
 * Fresh, stale or never, as the card words it. Fresh is a pass mark; stale
 * keeps the last good pull and reads as a half-filled mark (the console's
 * "attention" shape: this panel never uses an amber hue); never is hollow
 * and grey: not set up, which is not a pass and not a failure.
 *
 * @param {{ state?:string }|undefined} source
 * @returns {{ state:'fresh'|'stale'|'never', kind:'pass'|'medium'|'notrun', badge:string }}
 */
function stateView(source) {
  switch (source && source.state) {
    case 'fresh':
      return { state: 'fresh', kind: 'pass', badge: 'Fresh' };
    case 'stale':
      return { state: 'stale', kind: 'medium', badge: 'Stale — keeping the last good pull' };
    default:
      return { state: 'never', kind: 'notrun', badge: 'Not set up' };
  }
}

/** When Tallrig is the source, the local vault's controls go behind the break-glass disclosure. */
function localControlsHidden(source) {
  return Boolean(source && (source.state === 'fresh' || source.state === 'stale'));
}

/** A pull was requested and the box has not attempted one since. */
function pullWaiting(source) {
  if (!source || !source.pullRequestedAt) return false;
  if (!source.lastAttemptAt) return true;
  return Date.parse(source.pullRequestedAt) > Date.parse(source.lastAttemptAt);
}

/** Names a stopped pull would remove; only a stale source stopped for would_drop_keys has any. */
function removalNames(source) {
  const stopped = source && source.state === 'stale' && source.reason && source.reason.code === 'would_drop_keys';
  return stopped && Array.isArray(source.wouldDrop) ? source.wouldDrop.filter((n) => typeof n === 'string') : [];
}

/** "3m ago", or "never" for a missing time. */
function whenText(iso, now) {
  if (!iso) return 'never';
  return relativeTime(iso, now) || iso;
}

/**
 * The card's body, ready to render.
 *
 * @param {object} source  the listing's `source` block
 * @param {number} [now]
 */
function sourceView(source, now) {
  const v = stateView(source);
  const c = source.counts || { live: 0, unreadable: 0, refused: 0 };
  const headline = {
    fresh: `Tallrig is the source of truth. Last pull ${whenText(source.pulledAt, now)}.`,
    stale: `The last pull failed, so the box is still running the pull from ${whenText(source.pulledAt, now)}.`,
    never: 'Not set up: this box has never pulled from Tallrig, so its secrets are managed locally.',
  }[v.state];
  return {
    ...v,
    headline,
    pulledText: whenText(source.pulledAt, now),
    attemptText: whenText(source.lastAttemptAt, now),
    tenantText: source.tenant || 'not reported',
    countsText: `${c.live} live ${c.live === 1 ? 'key' : 'keys'} · ${c.unreadable} unreadable · ${c.refused} refused`,
    showSetup: v.state === 'never',
    removals: removalNames(source),
    waiting: pullWaiting(source),
    waitingText: pullWaiting(source) ? `A pull was requested ${whenText(source.pullRequestedAt, now)}. Waiting for the box to run it.` : '',
  };
}

/**
 * Where a row's live value comes from.
 *
 * @param {{ kind?:string, fingerprint?:string, live?:boolean }|undefined} origin
 * @param {'fresh'|'stale'|'never'} [sourceState]
 * @returns {{ label:string, detail:string, fingerprint:string }}
 */
function originView(origin, sourceState) {
  const fp = shortFingerprint(origin && origin.fingerprint);
  switch (origin && origin.kind) {
    case 'tallrig':
      return { label: 'Tallrig', detail: origin.live ? 'in the running process' : 'waiting for the restart', fingerprint: fp };
    case 'local-override':
      return sourceState === 'never'
        ? { label: 'Local store (platform.env)', detail: '', fingerprint: '' }
        : { label: 'Local override (platform.env)', detail: 'wins over Tallrig until removed', fingerprint: '' };
    case 'env-file':
      return { label: 'Env file (.env.local)', detail: '', fingerprint: '' };
    case 'process':
      return { label: 'Process environment', detail: 'no file here accounts for it', fingerprint: '' };
    case 'none':
      return { label: 'Not set', detail: '', fingerprint: '' };
    default:
      return { label: '', detail: '', fingerprint: '' };
  }
}

/** One string for a tooltip / screen reader from a reasons.js controlReason answer; '' when the control is enabled. */
function reasonText(r) {
  return r ? `${r.title}. ${r.fix}` : '';
}

module.exports = {
  LOCAL_OVERRIDE_WARNING, SETUP_STEPS, stateView, localControlsHidden, pullWaiting, sourceView, originView, reasonText,
};
