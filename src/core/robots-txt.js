'use strict';

/**
 * robots.txt, parsed and evaluated per RFC 9309 — the one definition (doctrine #4).
 *
 * - A group is one or more `User-agent` lines followed by rules. The group for a
 *   crawler is the one whose agent token is the LONGEST case-insensitive prefix
 *   match of the crawler's product token; with none, the `*` group. Groups that
 *   name the same agent are merged.
 * - A rule is `Allow` or `Disallow` with a path pattern. `*` matches any run of
 *   characters, a trailing `$` anchors the end. Patterns match from the start of
 *   path + query.
 * - The matching rule with the LONGEST pattern wins; on a tie `Allow` wins. An
 *   empty `Disallow` allows everything. No matching rule means allowed.
 */

function stripComment(line) {
  const i = line.indexOf('#');
  return (i === -1 ? line : line.slice(0, i)).trim();
}

/** @returns {{groups: Array<{agents: string[], rules: Array<{allow: boolean, pattern: string}>}>}} */
function parseRobots(text) {
  const groups = [];
  let current = null;
  let sawRule = false;
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const line = stripComment(raw);
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!current || sawRule) { current = { agents: [], rules: [] }; groups.push(current); sawRule = false; }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current) {
      sawRule = true;
      current.rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  return { groups };
}

/** Does `pattern` (with `*` and a trailing `$`) match the start of `path`? */
function patternMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

function rulesFor(parsed, userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  let bestLen = -1;
  let rules = [];
  for (const g of parsed.groups) {
    for (const agent of g.agents) {
      if (agent === '*' || !agent || !ua.startsWith(agent)) continue;
      if (agent.length > bestLen) { bestLen = agent.length; rules = []; }
      if (agent.length === bestLen) rules = rules.concat(g.rules);
    }
  }
  if (bestLen >= 0) return rules;
  return parsed.groups.filter((g) => g.agents.includes('*')).flatMap((g) => g.rules);
}

/**
 * May `userAgent` (a product token such as "GateTest") fetch `pathAndQuery`?
 * `pathAndQuery` is `/path?query`; a full URL is accepted and reduced to it.
 */
function isAllowed(parsed, userAgent, pathAndQuery) {
  let target = String(pathAndQuery || '/');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try { const u = new URL(target); target = u.pathname + u.search; } catch { target = '/'; }
  }
  if (!target.startsWith('/')) target = `/${target}`;
  let winner = null;
  for (const rule of rulesFor(parsed, userAgent)) {
    if (rule.pattern === '') continue; // empty Disallow / Allow: no restriction, matches nothing
    if (!patternMatches(rule.pattern, target)) continue;
    if (!winner || rule.pattern.length > winner.pattern.length
      || (rule.pattern.length === winner.pattern.length && rule.allow && !winner.allow)) winner = rule;
  }
  return !winner || winner.allow;
}

module.exports = { parseRobots, isAllowed, patternMatches };
