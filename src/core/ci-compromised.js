'use strict';
/**
 * Known-compromised CI actions: the one matcher for `uses: owner/action@ref`
 * against src/core/data/compromised-actions.json (data, with a source URL per
 * entry). Tags are matched by version range, commits by listed malicious SHA;
 * a SHA pin that is not listed is quiet.
 */
const DATA = require('./data/compromised-actions.json');

const parseVersion = (tag) => {
  const m = /^v?(\d+(?:\.\d+)*)(?:-[\w.-]+)?$/.exec(tag);
  return m ? m[1].split('.').map(Number) : null;
};

/** True when tag `v` is strictly below `limit` (partial tags like v45 mean "latest 45.x", so missing parts count as infinite). */
function tagBefore(tag, limit) {
  const v = parseVersion(tag);
  const lim = parseVersion(limit);
  if (!v || !lim) return false;
  for (let i = 0; i < lim.length; i += 1) {
    const part = i < v.length ? v[i] : Infinity;
    if (part < lim[i]) return true;
    if (part > lim[i]) return false;
  }
  return false;
}

/** The entry a `uses:` reference matches, with why, or null. */
function compromisedAction(ref) {
  const at = ref.indexOf('@');
  if (at < 0) return null;
  const parts = ref.slice(0, at).toLowerCase().split('/');
  const name = `${parts[0]}/${parts[1] || ''}`;
  const version = ref.slice(at + 1);
  const lower = version.toLowerCase();
  for (const e of DATA.entries) {
    if (e.action.toLowerCase() !== name) continue;
    if (/^[a-f0-9]{7,40}$/.test(lower) && e.maliciousShas.some((s) => s.startsWith(lower))) {
      return { entry: e, why: `commit ${version} is the known malicious commit` };
    }
    if (e.affectedTags && e.affectedTags.includes(version)) return { entry: e, why: `tag ${version} was re-pointed to a malicious commit` };
    if (e.affectedTagsBefore && tagBefore(version, e.affectedTagsBefore)) {
      return { entry: e, why: `tag ${version} is before the patched ${e.affectedTagsBefore} and was re-pointed to a malicious commit` };
    }
  }
  return null;
}

module.exports = { compromisedAction, tagBefore };
