#!/usr/bin/env node
'use strict';

/**
 * generate-patch-floors: writes data/patch-floors.json (GT-S.18, ADR-015 section 4).
 *
 * The newest Node release of the production line (security flag, date) and the newest
 * Postgres minor of the production major, from two public version indexes:
 *   https://nodejs.org/dist/index.json   and   https://www.postgresql.org/versions.rss
 * fetched through the one guarded fetch (src/core/guarded-fetch.js).
 *
 * Three-state (Doctrine 1): if EITHER source cannot be read or parsed, NOTHING is written
 * (the previous file stays, and goes stale on its own clock) and the exit code is 1 with
 * "not checked". Never a guess, never a half file. Exit 0 only after a real write.
 *
 * Usage: node scripts/generate-patch-floors.js [--out <file>]
 */

const fs = require('fs');
const path = require('path');
const { guardedFetch } = require('../src/core/guarded-fetch');
const { NODE_MAJOR, POSTGRES_MAJOR, FLOORS_FILE, parseVersion, compareVersions } = require('../src/core/patch-sla');

const NODE_INDEX_URL = 'https://nodejs.org/dist/index.json';
const POSTGRES_FEED_URL = 'https://www.postgresql.org/versions.rss';
const FETCH_TIMEOUT_MS = 20000;
const DEFAULT_OUT = path.resolve(__dirname, '..', 'data', FLOORS_FILE);

function newestFirst(list) {
  return list.slice().sort((a, b) => compareVersions(parseVersion(b.version), parseVersion(a.version)));
}

/** @returns {{ latest: object, latestSecurity: object|null }} @throws when the line has no release */
function nodeFloorFromIndex(index, major) {
  if (!Array.isArray(index)) throw new Error('node index is not a list');
  const line = index
    .filter((r) => r && typeof r.version === 'string' && typeof r.date === 'string' && parseVersion(r.version) && parseVersion(r.version)[0] === major)
    .map((r) => ({ version: r.version.replace(/^v/, ''), date: r.date, security: r.security === true }));
  if (line.length === 0) throw new Error(`node index has no release for the ${major} line`);
  const sorted = newestFirst(line);
  return { latest: sorted[0], latestSecurity: sorted.find((r) => r.security) || null };
}

/** @returns {{ latest: {version:string,date:string} }} @throws when the major is absent from the feed */
function postgresFloorFromFeed(xml, major) {
  const items = String(xml).split('<item>').slice(1);
  for (const item of items) {
    const title = /<title>\s*([\d.]+)\s*<\/title>/.exec(item);
    const pub = /<pubDate>([^<]+)<\/pubDate>/.exec(item);
    const v = title && parseVersion(title[1]);
    if (!v || v[0] !== major || !pub) continue;
    const at = Date.parse(pub[1]);
    if (!Number.isFinite(at)) continue;
    return { latest: { version: title[1], date: new Date(at).toISOString().slice(0, 10) } };
  }
  throw new Error(`postgres feed has no release for the ${major} series`);
}

async function getText(url, fetchOpts) {
  const { response } = await guardedFetch(url, { headers: { accept: '*/*' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }, fetchOpts);
  if (!response || response.status !== 200) throw new Error(`${url} answered ${response && response.status}`);
  return response.text();
}

/**
 * @returns {Promise<{ ok: true, floors: object, out: string } | { ok: false, reason: string }>} writes only on ok
 */
async function generate({ out = DEFAULT_OUT, now = Date.now(), fetchOpts = {}, nodeMajor = NODE_MAJOR, postgresMajor = POSTGRES_MAJOR, _fs = fs } = {}) {
  let floors;
  try {
    const [nodeText, pgText] = await Promise.all([getText(NODE_INDEX_URL, fetchOpts), getText(POSTGRES_FEED_URL, fetchOpts)]);
    floors = {
      generatedAt: new Date(now).toISOString(),
      sources: { node: NODE_INDEX_URL, postgres: POSTGRES_FEED_URL },
      node: { major: nodeMajor, ...nodeFloorFromIndex(JSON.parse(nodeText), nodeMajor) },
      postgres: { major: postgresMajor, ...postgresFloorFromFeed(pgText, postgresMajor) },
    };
  } catch (err) {
    const why = err && err.reason ? err.reason : err && err.message ? String(err.message).slice(0, 160) : 'unknown error';
    return { ok: false, reason: `not checked: ${why}` };
  }
  _fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.tmp`;
  _fs.writeFileSync(tmp, `${JSON.stringify(floors, null, 2)}\n`);
  _fs.renameSync(tmp, out);
  return { ok: true, floors, out };
}

async function main(argv) {
  const i = argv.indexOf('--out');
  const result = await generate(i >= 0 && argv[i + 1] ? { out: path.resolve(argv[i + 1]) } : {});
  if (!result.ok) {
    process.stderr.write(`patch floors ${result.reason}; nothing written\n`);
    return 1;
  }
  const { node, postgres } = result.floors;
  process.stdout.write(`patch floors written: node ${node.latest.version} (${node.latest.date}), postgres ${postgres.latest.version} (${postgres.latest.date}) -> ${path.relative(process.cwd(), result.out)}\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { generate, main, nodeFloorFromIndex, postgresFloorFromFeed, NODE_INDEX_URL, POSTGRES_FEED_URL };
