'use strict';

/**
 * Is the script a `curl | sh` fetches pinned to a release? (dockerfile:curl-pipe-sh severity.)
 *
 * A release-pinned URL cannot move under a branch, but its bytes are still unverified, so the rule reports it
 * as a warning; everything else stays an error. Pinned means ALL of:
 *   - exactly one URL is fetched on the line;
 *   - every `$VAR` / `${VAR}` in it resolves to a value the Dockerfile itself declares with ARG or ENV
 *     (an unresolved variable is anything: it stays an error);
 *   - the URL has no `..` segment and no branch-like word (main, master, latest, HEAD, ...) anywhere in its
 *     path or query;
 *   - the path holds a release-shaped segment in a known release position: `/releases/download/<version>/`
 *     or `/v<MAJOR>.<MINOR>.<PATCH>/`.
 */

const BRANCH_WORD_RE = /(?:^|[/=&?#._-])(?:main|master|latest|head|develop|dev|trunk|stable|nightly|edge|current|canary)(?:$|[/=&?#._-])/i;
const RELEASE_POSITIONS = [
  /\/releases\/download\/v?\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?\//i,
  /\/v\d+\.\d+\.\d+(?:[-+][\w.]+)?\//i,
];

/** `ARG name=value` / `ENV name=value` declarations: the only values a variable may resolve to. */
function declaredVars(dockerfileText) {
  const vars = {};
  for (const line of String(dockerfileText).split(/\r?\n/)) {
    const m = /^\s*(?:ARG|ENV)\s+([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))\s*$/i.exec(line);
    if (m) vars[m[1]] = m[2] ?? m[3] ?? m[4];
  }
  return vars;
}

function isReleasePinned(runText, vars = {}) {
  const fetched = /\b(?:curl|wget)\b[^|]*\|/i.exec(String(runText));
  if (!fetched) return false;
  const urls = fetched[0].match(/https?:\/\/[^\s"'|]+/gi) || [];
  if (urls.length !== 1) return false;
  let unresolved = false;
  const url = urls[0].replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => {
    const v = vars[a || b];
    if (v === undefined || /[$`]/.test(v)) unresolved = true;
    return v === undefined ? '' : v;
  });
  if (unresolved || url.includes('..') || BRANCH_WORD_RE.test(url)) return false;
  const pathOnly = url.split(/[?#]/)[0];
  return RELEASE_POSITIONS.some((re) => re.test(pathOnly));
}

module.exports = { isReleasePinned, declaredVars };
