'use strict';

/**
 * Deterministic test-file sharding for `scripts/run-tests.js` (`--shard i/n`).
 * Delegates to `src/core/sweep-shard-reporter.js` LPT partitioning:
 * without timings every file has equal weight so locale-independent lexical
 * assignment matches round-robin striding; with measured timings, heavy files
 * are balanced across shards by duration. Guarantees zero dropped or
 * duplicated files and fails closed on empty shards.
 */

const path = require('node:path');
const { partitionTestFilesIntoShards } = require('../../src/core/sweep-shard-reporter');

const SHARD_RE = /^(\d+)\/(\d+)$/;

function normalizeRelPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Remove explicitly excluded test files before sharding. Fails closed if any
 * excluded entry does not match a file in `files` (prevents silent typos from
 * leaving a browser test inside a non-browser shard) or if 0 files remain.
 */
function excludeFiles(files, excludes) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('--exclude cannot filter an empty file list');
  if (!Array.isArray(excludes) || excludes.length === 0) return [...files];
  const byNorm = new Map();
  const byAbs = new Map();
  for (const f of files) {
    byNorm.set(normalizeRelPath(f), f);
    byAbs.set(path.resolve(f), f);
  }
  const drop = new Set();
  for (const raw of excludes) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('--exclude needs a non-empty file path');
    const hit = byNorm.get(normalizeRelPath(raw.trim())) || byAbs.get(path.resolve(raw.trim()));
    if (!hit) throw new Error(`--exclude matched no test file: ${raw}`);
    drop.add(hit);
  }
  const kept = files.filter((f) => !drop.has(f));
  if (kept.length === 0) throw new Error(`--exclude removed all ${files.length} test file(s)`);
  return kept;
}

function parseShardSpec(raw) {
  if (typeof raw !== 'string' || !SHARD_RE.test(raw.trim())) {
    throw new Error(`--shard must be <index>/<count> (e.g. 1/2), got ${JSON.stringify(raw)}`);
  }
  const [, rawIndex, rawCount] = SHARD_RE.exec(raw.trim());
  const shardIndex = Number.parseInt(rawIndex, 10);
  const shardCount = Number.parseInt(rawCount, 10);
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) throw new Error(`--shard count must be >= 1, got ${raw}`);
  if (!Number.isSafeInteger(shardIndex) || shardIndex < 1 || shardIndex > shardCount) {
    throw new Error(`--shard index must be between 1 and ${shardCount}, got ${raw}`);
  }
  return { index: shardIndex, count: shardCount };
}

function selectShard(files, spec, options = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('--shard cannot partition an empty file list');
  const parsed = typeof spec === 'string' ? parseShardSpec(spec) : spec;
  const shardIndex = parsed && parsed.index;
  const shardCount = parsed && (parsed.count !== undefined ? parsed.count : parsed.total);
  if (!Number.isSafeInteger(shardCount) || shardCount < 1 || !Number.isSafeInteger(shardIndex) || shardIndex < 1 || shardIndex > shardCount) {
    throw new Error(`invalid shard spec: ${JSON.stringify(spec)}`);
  }
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const timingsByFile = options && options.timingsByFile ? options.timingsByFile : undefined;
  const plan = partitionTestFilesIntoShards(sorted, { shardCount, timingsByFile });
  const picked = plan.shards[shardIndex - 1].files;
  if (picked.length === 0) throw new Error(`--shard ${shardIndex}/${shardCount} selected 0 of ${sorted.length} file(s)`);
  return picked;
}

module.exports = { parseShardSpec, selectShard, excludeFiles };
