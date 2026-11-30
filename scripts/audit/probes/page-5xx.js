'use strict';

/**
 * page-5xx: the public pages and health endpoints answer on the loopback door
 * (the web unit binds 127.0.0.1:3000; Caddy is the only public listener). Any
 * 5xx, or no answer at all, is a breach: a refused connection on loopback means
 * the web unit is down, which is a P0, not an unknown. Every page failing is
 * P0; some failing is P1.
 */

const { ok, breach } = require('../lib');

const ID = 'page-5xx';
const PAGES = Object.freeze(['/', '/pricing', '/api/health', '/api/platform-status']);

async function run(ctx) {
  const results = [];
  for (const path of PAGES) {
    const r = await ctx.getJson(path, { allowNonJson: true });
    results.push({ path, status: r.status || null, error: r.error || null, bad: Boolean(r.error) || (r.status || 0) >= 500 });
  }
  const bad = results.filter((r) => r.bad);
  const value = { checked: PAGES.length, failing: bad.length };
  if (!bad.length) return ok(ID, { value, threshold: { maxStatus: 499 } });
  const severity = bad.length === PAGES.length ? 'P0' : 'P1';
  return breach(ID, bad.map((r) => ({
    key: `path:${r.path}`, severity,
    summary: `${r.path} ${r.error ? `gave no answer (${r.error})` : `answered HTTP ${r.status}`}`,
    evidence: { path: r.path, status: r.status, error: r.error },
  })), { value, threshold: { maxStatus: 499 } });
}

module.exports = { id: ID, area: 'web', run, PAGES };
