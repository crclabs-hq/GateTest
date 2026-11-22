'use strict';

/**
 * A scan workspace is `<tmpdir>/gatetest-scan-XXXXXX/` (cli-engine-runner.js mkdtemp, a six-character suffix); the
 * customer's files sit directly under it, so an absolute path under it is the customer's own repo-relative path with
 * our prefix on. `stripWorkRoot` removes exactly the REAL root the runner passes (and its realpath twin), with or
 * without the trailing slash, and nothing past it. A finding's text is the customer's content: nothing else changes it.
 * @param {unknown} text @param {string|string[]} [roots]
 */
function stripWorkRoot(text, roots) {
  if (typeof text !== 'string') return '';
  let out = text;
  const list = (Array.isArray(roots) ? roots : [roots]).filter((r) => typeof r === 'string' && r.length > 1).map((r) => r.replace(/\/+$/, ''));
  const all = new Set();
  for (const r of list) { const bare = r.replace(/^\/private(?=\/)/, ''); all.add('/private' + bare); all.add(bare); }
  // The longer (/private realpath) form first, or stripping the bare root would leave a stray `/private` behind.
  for (const r of [...all].sort((x, y) => y.length - x.length)) out = removeRootAtSegment(out, r);
  return out;
}

/**
 * Remove `root` only where it is a whole path prefix (DOCTRINE 5: segments, not substrings): it must not follow or continue
 * a name (`/tmp/x-Ab12Cd-backup` is not the root `/tmp/x-Ab12Cd`). `root/` goes with its slash; a bare root names the
 * repository root and reads `.`.
 */
function removeRootAtSegment(text, root) {
  const re = new RegExp(`(?<![\\w.@+-])${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w@+-]|\\.[\\w@+-])(\\/*)(?:\\.(?=\\s|$))?`, 'g');
  return text.replace(re, (m, slash, at, all) => (slash && at + m.length < all.length && !/\s/.test(all[at + m.length]) ? '' : '.'));
}

/**
 * For a NON-finding field (an error or a reason) when the runner did not say where the workspace was: the mkdtemp
 * shape only (`gatetest-scan-` plus six characters), so a customer directory named `scan-work` is never touched.
 * With a root passed this is exactly `stripWorkRoot`; findings never take the pattern.
 * @param {unknown} text @param {string|string[]} [roots]
 */
const WORK_ROOT = /(?:\/private)?(?:\/[\w.@+-]+)*\/gatetest-scan-[A-Za-z0-9]{6}\//g;
function relativiseWorkPaths(text, roots) {
  if (typeof text !== 'string') return '';
  const hasRoot = (Array.isArray(roots) ? roots : [roots]).some((r) => typeof r === 'string' && r.length > 1);
  return hasRoot ? stripWorkRoot(text, roots) : text.replace(WORK_ROOT, '');
}

module.exports = { stripWorkRoot, relativiseWorkPaths };
