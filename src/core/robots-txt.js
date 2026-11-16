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

const { matchRobots } = require('./glob-match');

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
    } else if (field === 'crawl-delay' && current) {
      sawRule = true;
      // Seconds between requests; a non-numeric or negative value is ignored (not guessed at).
      const secs = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
      if (Number.isFinite(secs) && current.crawlDelay === undefined) current.crawlDelay = secs;
    }
  }
  return { groups };
}

/**
 * RFC 9309 §2.2.2: compare paths after normalising percent-encoding. Escapes of unreserved
 * characters are decoded, every other escape is uppercased, and non-ASCII characters are
 * UTF-8 percent-encoded, so `/~foo` = `/%7Efoo` and `/é` = `/%C3%A9`. `*` and `$` pass through.
 */
function normalizeEncoding(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const hex = str[i] === '%' ? /^[0-9a-fA-F]{2}/.exec(str.slice(i + 1, i + 3)) : null;
    if (hex) {
      const ch = String.fromCharCode(parseInt(hex[0], 16));
      out += /[A-Za-z0-9\-._~]/.test(ch) ? ch : `%${hex[0].toUpperCase()}`;
      i += 2;
    } else {
      const cp = str.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      if (cp > 127) {
        out += Array.from(Buffer.from(ch, 'utf8'), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
        if (ch.length === 2) i += 1;
      } else out += ch;
    }
  }
  return out;
}

/**
 * Does `pattern` (with `*` and a trailing `$`) match the start of `path`? No RegExp is built
 * from the rule text (a hostile site's `Disallow: /a*a*a*a*b` used to hang the scan): the
 * iterative matcher in glob-match.js is bounded by pattern length x path length. `budget`
 * (optional, `{steps, capped}`) reports the work done and whether an input bound applied.
 */
function patternMatches(pattern, path, budget) {
  const anchored = pattern.endsWith('$');
  const body = normalizeEncoding(anchored ? pattern.slice(0, -1) : pattern);
  return matchRobots(body, normalizeEncoding(path), anchored, budget);
}

function matchingGroups(parsed, userAgent) {
  // The crawler's product token ("GateTest" from "GateTest/1.0 (...)"); an agent line
  // matches the WHOLE token, so `User-agent: Gate` does not apply to GateTest.
  const ua = String(userAgent || '').toLowerCase().split(/[\s/]/)[0];
  let bestLen = -1;
  let groups = [];
  for (const g of parsed.groups) {
    for (const agent of g.agents) {
      if (agent === '*' || !agent || ua !== agent) continue;
      if (agent.length > bestLen) { bestLen = agent.length; groups = []; }
      if (agent.length === bestLen && !groups.includes(g)) groups.push(g);
    }
  }
  if (bestLen >= 0) return groups;
  return parsed.groups.filter((g) => g.agents.includes('*'));
}

function rulesFor(parsed, userAgent) {
  return matchingGroups(parsed, userAgent).flatMap((g) => g.rules);
}

/** The Crawl-delay (seconds) the group for `userAgent` asks for, or null. Not part of RFC 9309; widely honoured. */
function crawlDelaySeconds(parsed, userAgent) {
  for (const g of matchingGroups(parsed, userAgent)) if (g.crawlDelay !== undefined) return g.crawlDelay;
  return null;
}

/**
 * May `userAgent` (a product token such as "GateTest") fetch `pathAndQuery`?
 * `pathAndQuery` is `/path?query`; a full URL is accepted and reduced to it.
 *
 * Fail closed on what could not be evaluated (doctrine #1, #6): a wildcard Disallow
 * rule longer than 1,024 characters, or a path over 8,192 characters tested against a
 * wildcard Disallow rule, means "not allowed", and `budget.reason` says which
 * ('rule-too-long' | 'path-too-long'). An unevaluable Allow rule is ignored (the
 * restrictive direction). Optional `budget` is `{steps, capped, reason}`; `reason` stays
 * null when the answer is an ordinary match or no match.
 */
function isAllowed(parsed, userAgent, pathAndQuery, budget) {
  let target = String(pathAndQuery || '/');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try { const u = new URL(target); target = u.pathname + u.search; } catch { target = '/'; }
  }
  if (!target.startsWith('/')) target = `/${target}`;
  let winner = null;
  let unevaluated = null;
  for (const rule of rulesFor(parsed, userAgent)) {
    if (rule.pattern === '') continue; // empty Disallow / Allow: no restriction, matches nothing
    const own = { steps: 0, capped: false, reason: null };
    const hit = patternMatches(rule.pattern, target, own);
    if (budget) budget.steps = (budget.steps || 0) + own.steps;
    if (own.capped && !rule.allow && !unevaluated) unevaluated = own.reason;
    if (!hit) continue;
    if (!winner || rule.pattern.length > winner.pattern.length
      || (rule.pattern.length === winner.pattern.length && rule.allow && !winner.allow)) winner = rule;
  }
  if (budget && unevaluated) { budget.capped = true; budget.reason = budget.reason || unevaluated; }
  if (unevaluated) return false;
  return !winner || winner.allow;
}

module.exports = { parseRobots, isAllowed, patternMatches, crawlDelaySeconds };
