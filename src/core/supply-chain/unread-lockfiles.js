'use strict';
/**
 * Which lockfiles a hosted read listed but did not hand to the engine, and why, as the sentence cveFeed
 * prints after "lockfile <path>". The reader's per-file and memory limits (snapshot-limits.js / tar-stream-parse.js)
 * are unchanged here: any lockfile not handed over is named with its reason instead of "no readable lockfile".
 * The hosted dispatcher (website scan-engine-dispatch.ts) calls it; the lockfile names have one home, lockfile-coverage.js.
 */
const { READ_LOCKFILES, UNREAD_LOCKFILES } = require('./lockfile-coverage');

const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);

/** One sentence from what the reader recorded about the path. */
function reasonFor(p, { skipped, sizes } = {}, truncated) {
  const why = skipped ? skipped.get(p) : undefined;
  const size = sizes ? sizes.get(p) : undefined;
  if (UNREAD_LOCKFILES.includes(baseOf(p))) return 'was not read: its format is not read yet';
  if (why === 'oversize') return `${typeof size === 'number' ? `is ${size} bytes, over` : 'is over'} the per-file read limit of a hosted scan`;
  if (why === 'binary') return 'was not read: its content is binary';
  if (why === 'heap-budget') return "was not read: the scan's text budget was used";
  if (truncated) return 'was not read: the scan reached its file or size limit';
  return 'is in the repository but was not read by the hosted scan';
}

/**
 * @param {string[]} files   every path the loader listed
 * @param {Array<{path: string}>} fileContents   what the engine is handed
 * @param {{truncated?: boolean, unreadWhy?: {skipped?: Map<string,string>, sizes?: Map<string,number>, empty?: Set<string>, filter?: (p: string) => boolean}}} coverage
 *   `filter` is the loader's own (a vendored lockfile is out of scope, not unread). Without `unreadWhy` the caller makes no claim.
 * @returns {Record<string, string>}
 */
function unreadLockfileReasons(files, fileContents, coverage) {
  const info = coverage && coverage.unreadWhy;
  if (!info) return {};
  const handed = new Set(fileContents.map((f) => f.path));
  const inScope = info.filter || (() => true);
  const out = {};
  for (const p of files) {
    const base = baseOf(p);
    const read = READ_LOCKFILES.includes(base);
    if ((!read && !UNREAD_LOCKFILES.includes(base)) || handed.has(p) || (info.empty && info.empty.has(p))) continue;
    // A binary lockfile is dropped by name; whether its directory is in scope is asked of its manifest.
    if (!inScope(read ? p : `${p.slice(0, p.length - base.length)}package.json`)) continue;
    out[p] = reasonFor(p, info, coverage.truncated === true);
  }
  return out;
}

module.exports = { unreadLockfileReasons };
