'use strict';
/**
 * Link attribution: ONE definition of the `?ref=` channels GateTest puts on
 * every link it emits, and of how a link gets one (GT-D.1, adoption
 * measurement).
 *
 * A channel names WHERE a link was printed, never who followed it: a PR
 * comment, a README badge, a share page, a report. The same list names the
 * local surfaces (cli, mcp, action, vscode) because an install's channel is
 * the surface it ran on. A GateTest page reads the channel from its own
 * `?ref=`, keeps it in memory (no cookie, no storage) and repeats it in the
 * REF_HEADER request header on the calls that book a funnel step
 * (website/app/lib/adoption-client.ts); the route books it with the event it
 * led to (adoption-ref.js, adoption-events.js).
 *
 * The domain is NOT decided here. Callers build the URL with siteUrl() /
 * badgeUrl() (src/core/site-url.js, website/app/lib/site-url.js) and pass it
 * to withRef(); this file never names a host.
 *
 * Plain CJS, zero dependencies. THREE places hold this file, byte for byte:
 * src/core/attribution.js (this one, the source: the npm package ships src/
 * without website/), website/app/lib/attribution.js (the website cannot be
 * required from the engine, and lib/ is flat, so a shim that reaches into src/
 * cannot be synced) and lib/attribution.js (scripts/sync-lib.js). Edit THIS
 * file, then `cp` it over the website copy and run `node scripts/sync-lib.js`;
 * tests/adoption-measurement.test.js fails if the copies differ.
 */

/** The query parameter that carries the channel. */
const REF_PARAM = 'ref';

/**
 * The request header a GateTest page puts the channel in when it calls its own
 * API (a free scan, a saved scan, a checkout). No cookie and no stored value:
 * the page reads `?ref=` off its own URL and repeats it on the calls that book
 * a funnel step. Closed list, so a header can never put text in a table.
 */
const REF_HEADER = 'x-gt-ref';

/** Where a link can be printed. Adding a channel is one line here. */
const REF_CHANNELS = Object.freeze([
  'pr-comment', // the footer of a PR comment GateTest posts
  'badge',      // a README badge's link target
  'share',      // a share / permalink page
  'report',     // a hosted scan report link
  'sarif',      // the tool URL inside a SARIF file
  'cli',        // printed by the CLI
  'mcp',        // printed by the MCP server
  'action',     // printed by the GitHub Action
  'vscode',     // printed by the editor extension
]);

/** What the books say when nothing attributed an event. Never a guess. */
const UNATTRIBUTED = 'unattributed';

/**
 * The channel a value names, or null. Case-insensitive; anything outside
 * REF_CHANNELS is null, so a hostile `?ref=` can never put text in a table.
 *
 * @param {unknown} v
 * @returns {string|null}
 */
function refOf(v) {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return REF_CHANNELS.includes(t) ? t : null;
}

/**
 * The same URL with `?ref=<channel>` set (an existing `ref` is replaced; the
 * rest of the query and the fragment are kept). An unknown channel is a bug
 * in the caller, so it throws here and a test per call site catches it,
 * rather than shipping a link that silently carries no attribution.
 *
 * @param {string} url  absolute or root-relative
 * @param {string} channel one of REF_CHANNELS
 * @returns {string}
 */
function withRef(url, channel) {
  const ref = refOf(channel);
  if (!ref) throw new TypeError(`withRef: unknown channel ${JSON.stringify(channel)}`);
  const raw = String(url);
  const hashAt = raw.indexOf('#');
  const hash = hashAt === -1 ? '' : raw.slice(hashAt);
  const noHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
  const qAt = noHash.indexOf('?');
  const base = qAt === -1 ? noHash : noHash.slice(0, qAt);
  const query = qAt === -1 ? '' : noHash.slice(qAt + 1);
  const kept = query.split('&').filter((p) => p !== '' && p.split('=')[0] !== REF_PARAM);
  kept.push(`${REF_PARAM}=${ref}`);
  // A bare origin keeps no trailing slash of its own; add one so the query
  // sits on a real path ('https://host/?ref=x', never 'https://host?ref=x').
  const slashed = /^https?:\/\/[^/]+$/i.test(base) ? `${base}/` : base;
  return `${slashed}?${kept.join('&')}${hash}`;
}

module.exports = { REF_PARAM, REF_HEADER, REF_CHANNELS, UNATTRIBUTED, refOf, withRef };
