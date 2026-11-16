/**
 * Retired hosts — the one definition of "this domain or IP is gone, and any
 * file that still names it is a fault" (GT recall #17804).
 *
 * Tallrig's cut-over left the retired box's address in YAML defaults; every
 * source scan was green because the old URL check reads JS/TS string literals
 * only. The list is the repository's own declaration (`.gatetest.json`
 * `retiredHosts`), never a guess; the matcher is a token match with host
 * boundaries (Doctrine #5), not a substring: `gatetest.ai` does not match
 * `notgatetest.ai` or `gatetest.air`, but does match `api.gatetest.ai`.
 *
 * An entry is a bare domain / IPv4 literal, or { host, replacement }. A line
 * carrying `retired-ok:` is skipped (the same marker tests/retired-names.test.js
 * uses). Nothing here reads files: callers pass text.
 */
'use strict';
const { honoured } = require('./inline-markers');

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile config entries. Invalid entries are returned in `invalid` (never
 * dropped silently — Doctrine #1) so the module can say they were not checked.
 */
function compileRetiredHosts(entries) {
  const compiled = [];
  const invalid = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const host = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? raw.host : undefined;
    const replacement = raw && typeof raw === 'object' && typeof raw.replacement === 'string' ? raw.replacement : null;
    const h = typeof host === 'string' ? host.trim().toLowerCase().replace(/\.$/, '') : '';
    if (IPV4.test(h)) {
      // Not preceded or followed by a digit or dot-digit: 10.1.2.3 must not match inside 110.1.2.35.
      compiled.push({ host: h, replacement, re: new RegExp(`(?<![\\d.])${escapeRe(h)}(?![\\d]|\\.\\d)`, 'g') });
    } else if (HOSTNAME.test(h)) {
      // The domain itself or any subdomain; a host-character before it means a different domain.
      compiled.push({ host: h, replacement, re: new RegExp(`(?<![a-z0-9_-])(?:[a-z0-9-]+\\.)*${escapeRe(h)}(?![a-z0-9_-]|\\.[a-z0-9])`, 'gi') });
    } else {
      invalid.push(typeof raw === 'string' ? raw : JSON.stringify(raw));
    }
  }
  return { compiled, invalid };
}

/** Every retired host named on every line of `source`; `skipLine(line)` drops a whole line (a comment). */
function findRetiredHostHits(source, compiled, skipLine) {
  const hits = [];
  if (!compiled.length) return hits;
  source.split(/\r?\n/).forEach((line, i) => {
    if (honoured('retired-ok', line.includes('retired-ok:')) || (skipLine && skipLine(line))) return;
    for (const c of compiled) {
      c.re.lastIndex = 0;
      for (const m of line.matchAll(c.re)) {
        hits.push({ line: i + 1, host: c.host, text: m[0], replacement: c.replacement, src: line.trim().slice(0, 140) });
      }
    }
  });
  return hits;
}

module.exports = { compileRetiredHosts, findRetiredHostHits };
