'use strict';
/**
 * Deterministic, idempotent, fail-closed cleanup for fixture-polluted
 * `fix-attempts.jsonl` trainer stores (GT-F.9).
 *
 * Single source of truth shared by `pattern-miner.js`,
 * `trainer-calibrator-loader.js`, and `scripts/ops/clean-fix-attempts.js`.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_STORE_BYTES = 50 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const KNOWN_FIXTURE_RULE_KEYS = new Set([
  'totally-novel-rule', 'novel-rule-x', 'no-such-rule', 'test-rule-key',
  'rule-A', 'rule-B', 'rule-C', 'rule-a', 'rule-b', 'rule-c',
  'rare-rule', 'old-rule', 'src-sensitive-file.js',
]);

const FIXTURE_RULE_PREFIX_RE = /^(?:(?:fixture|sentinel|mock|dummy)[-:_. ]|test-(?:rule|fixture|sentinel)(?:[-:_.]|$))/i;
const FIXTURE_REPO_RE = /(?:^|\/)(?:test-repo|fixture-repo|mock-repo|dummy-repo|example-repo)(?:$|[/?#])/i;
const EXAMPLE_HOST_RE = /(?:^|[.@/])example\.(?:com|org|net|invalid|test)(?:$|[:/?#])|\.invalid(?:$|[:/?#])/i;
const FIXTURE_ID_RE = /^(?:fixture|test-fixture|sentinel|mock|dummy)(?:[-:_.]|$)/i;
const FIXTURE_MODULE_RE = /^(?:fixture|test-fixture|mock-module|dummy-module)(?:[-:_.]|$)/i;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const trimStr = (v) => (typeof v === 'string' ? v.trim() : '');
const bumpCount = (m, k) => { const s = FORBIDDEN_KEYS.has(k) ? `[forbidden:${k}]` : k; m[s] = (m[s] || 0) + 1; };

function firstMatch(record, fields, predicate) {
  for (const field of fields) {
    const v = trimStr(record[field]);
    if (v && predicate(v)) return v;
  }
  return null;
}

function classifyFixAttemptRecord(record) {
  if (!isPlainObject(record)) return { polluted: false, reason: null, key: null };
  if (record.fixture === true || record.isFixture === true || record.synthetic === true) {
    return { polluted: true, reason: 'fixture-flag', key: 'fixture-flag' };
  }
  const ruleKey = firstMatch(record, ['issueRuleKey', 'ruleKey', 'rule'], (k) => KNOWN_FIXTURE_RULE_KEYS.has(k) || FIXTURE_RULE_PREFIX_RE.test(k));
  if (ruleKey) return { polluted: true, reason: 'fixture-rule-key', key: ruleKey };
  const repoHit = firstMatch(record, ['repo', 'repository', 'repoName', 'sourceRepo'], (v) => FIXTURE_REPO_RE.test(v));
  if (repoHit) return { polluted: true, reason: 'fixture-repo', key: repoHit };
  const urlHit = firstMatch(record, ['repo', 'repository', 'repoName', 'sourceRepo', 'url', 'targetUrl', 'repoUrl'], (v) => EXAMPLE_HOST_RE.test(v) || FIXTURE_REPO_RE.test(v));
  if (urlHit) return { polluted: true, reason: 'fixture-url', key: urlHit };
  const idHit = firstMatch(record, ['id', 'attemptId', 'runId', 'scanId', 'sessionId'], (v) => FIXTURE_ID_RE.test(v));
  if (idHit) return { polluted: true, reason: 'fixture-sentinel-id', key: idHit };
  const mod = trimStr(record.module);
  if (mod && FIXTURE_MODULE_RE.test(mod)) return { polluted: true, reason: 'fixture-module', key: mod };
  return { polluted: false, reason: null, key: null };
}

function splitFixtureAttempts(fixAttempts) {
  const kept = [];
  const purged = [];
  const keys = Object.create(null);
  const byReason = Object.create(null);
  let count = 0;
  for (const rec of Array.isArray(fixAttempts) ? fixAttempts : []) {
    const verdict = classifyFixAttemptRecord(rec);
    if (verdict.polluted) {
      count += 1;
      bumpCount(keys, verdict.key);
      bumpCount(byReason, verdict.reason);
      purged.push(rec);
    } else kept.push(rec);
  }
  return { kept, purged, fixtureRecordsExcluded: { count, keys: { ...keys }, byReason: { ...byReason } } };
}

function buildResult(storePath, apply, fields) {
  return {
    status: 'NOT CHECKED', applied: false, dryRun: !apply,
    path: typeof storePath === 'string' ? storePath : null,
    totalRecords: 0, keptCount: 0, purgedCount: 0, wouldPurgeCount: 0, malformedLines: 0,
    fixtureRecordsExcluded: { count: 0, keys: {}, byReason: {} }, reason: null,
    ...fields,
  };
}

function writeAtomic(storePath, content) {
  const tmpPath = path.join(path.dirname(storePath), `.${path.basename(storePath)}.clean.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, storePath);
    return { ok: true };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      try { fs.rmSync(tmpPath, { force: true }); } catch (rmErr) { void rmErr; }
    }
    return { ok: false, error: (err && err.code) || (err && err.message) || 'write failed' };
  }
}

function cleanFixAttemptsStore(storePath, opts = {}) {
  const apply = opts.apply === true;
  if (typeof storePath !== 'string' || !storePath.trim()) return buildResult(storePath, apply, { reason: 'fix-attempts store path is missing or invalid' });
  let stat;
  try { stat = fs.lstatSync(storePath); } catch (err) {
    const code = err && err.code;
    return buildResult(storePath, apply, { reason: code === 'ENOENT' ? 'fix-attempts store file not found' : `fix-attempts store unreadable (${code || 'lstat failed'})` });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return buildResult(storePath, apply, { reason: 'fix-attempts store path must be a regular file (not a directory or symlink)' });
  if (stat.size <= 0) return buildResult(storePath, apply, { reason: 'fix-attempts store is empty (no records to inspect)' });
  if (stat.size > MAX_STORE_BYTES) return buildResult(storePath, apply, { reason: 'fix-attempts store exceeds maximum safe size limit' });

  let raw;
  try { raw = fs.readFileSync(storePath, 'utf8'); } catch (err) {
    return buildResult(storePath, apply, { reason: `fix-attempts store unreadable (${(err && err.code) || 'read failed'})` });
  }

  const keptLines = [];
  const keys = Object.create(null);
  const byReason = Object.create(null);
  let totalRecords = 0;
  let pollutedCount = 0;
  let malformedLines = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch (err) { void err; malformedLines += 1; continue; }
    if (!isPlainObject(parsed)) { malformedLines += 1; continue; }
    totalRecords += 1;
    const verdict = classifyFixAttemptRecord(parsed);
    if (verdict.polluted) {
      pollutedCount += 1;
      bumpCount(keys, verdict.key);
      bumpCount(byReason, verdict.reason);
    } else keptLines.push(trimmed);
  }

  if (totalRecords === 0 && malformedLines === 0) return buildResult(storePath, apply, { reason: 'fix-attempts store is empty (no records to inspect)' });
  if (malformedLines > 0) {
    return buildResult(storePath, apply, {
      totalRecords, keptCount: keptLines.length, malformedLines,
      reason: `fix-attempts store contains ${malformedLines} malformed JSONL line(s); refusing to rewrite corrupt store`,
    });
  }

  const fixtureRecordsExcluded = { count: pollutedCount, keys: { ...keys }, byReason: { ...byReason } };
  if (pollutedCount === 0) return buildResult(storePath, apply, { status: 'CLEAN', totalRecords, keptCount: keptLines.length, fixtureRecordsExcluded });
  if (!apply) {
    return buildResult(storePath, apply, {
      status: 'POLLUTED', totalRecords, keptCount: keptLines.length, wouldPurgeCount: pollutedCount, fixtureRecordsExcluded,
      reason: `dry-run found ${pollutedCount} fixture-polluted record(s); re-run with --apply to purge`,
    });
  }
  const write = writeAtomic(storePath, keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '');
  if (!write.ok) {
    return buildResult(storePath, apply, {
      totalRecords, keptCount: keptLines.length, fixtureRecordsExcluded,
      reason: `fix-attempts store could not be rewritten (${write.error})`,
    });
  }
  return buildResult(storePath, apply, {
    status: 'CLEANED', applied: true, totalRecords, keptCount: keptLines.length, purgedCount: pollutedCount, fixtureRecordsExcluded,
  });
}

module.exports = { KNOWN_FIXTURE_RULE_KEYS, MAX_STORE_BYTES, classifyFixAttemptRecord, splitFixtureAttempts, cleanFixAttemptsStore };
