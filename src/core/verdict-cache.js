'use strict';

/**
 * Instant re-checks (GT-C.33): an unchanged tree returns its previous verdict.
 *
 * Key = tree content hash + engine version + suite/config hash + rule-standing
 * ledger hash, built by the one key contract in content-addressed-cache.js.
 * Any component change is a miss. Only complete verdicts (PASSED / BLOCKED)
 * are stored, so a NOT CHECKED or partial run is always re-run and can never
 * be served as a pass. An unreadable or corrupt cache is a miss, never an
 * error. State lives on disk under the scanned project (no in-memory state).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cas = require('./content-addressed-cache');

const TENANT = 'local';
const MAX_FILES = 60000;
const { isExcludedDirAt, SECRET_SCAN_INCLUDES } = require('./walk-excludes');
// Walk-excluded dirs hold nothing a module reads, except the agent dirs the secret modules read: those stay in the hash.
const skipDir = (rel, name) => isExcludedDirAt(path.dirname(rel) === '.' ? [] : path.dirname(rel).split(path.sep), name) && !SECRET_SCAN_INCLUDES.dirs.includes(name) && name !== '.gatetest';
const CACHE_SUBDIR = path.join('.gatetest', 'cache', 'verdicts');
// Everything GateTest itself writes under .gatetest (reports, cache, memory, .eslintcache) is output, not input; only custom modules are read back.
const OWN_DIR = '.gatetest';
const OWN_INPUT = path.join(OWN_DIR, 'modules');
const isOwnOutput = (rel) => (rel === OWN_DIR || rel.startsWith(OWN_DIR + path.sep)) && rel !== OWN_DIR && rel !== OWN_INPUT && !rel.startsWith(OWN_INPUT + path.sep);

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Content hash of every file under root (null when the tree is too large to hash). */
function hashTree(root) {
  const entries = [];
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    let dirents;
    try { dirents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return null; }
    for (const d of dirents) {
      const childRel = rel ? path.join(rel, d.name) : d.name;
      if (d.isDirectory()) {
        if (!skipDir(childRel, d.name) && !isOwnOutput(childRel)) stack.push(childRel);
      } else if (d.isFile() || d.isSymbolicLink()) {
        if (isOwnOutput(childRel)) continue;
        let content;
        // A symlink is hashed by its target string, never followed.
        try { content = d.isSymbolicLink() ? Buffer.from(fs.readlinkSync(path.join(root, childRel))) : fs.readFileSync(path.join(root, childRel)); } catch { return null; }
        entries.push(`${childRel.split(path.sep).join('/')}\0${sha(content)}`);
        if (entries.length > MAX_FILES) return null;
      }
    }
  }
  return sha(entries.sort().join('\n'));
}

function rulesetHash(ledgerPath) {
  try { return sha(fs.readFileSync(ledgerPath)); } catch { return sha('no-ledger'); }
}

/** Build the result key, or null when any component cannot be established. */
function buildKey({ projectRoot, engineVersion, suite, config, ledgerPath, treeHash }) {
  try {
    const tree = treeHash || hashTree(projectRoot);
    if (!tree) return null;
    const snap = cas.buildSnapshotCacheKey({ tenantId: TENANT, repoDigestSha256: sha(path.resolve(projectRoot)), treeHashSha256: tree });
    if (!snap.ok) return null;
    const res = cas.buildResultCacheKey({
      tenantId: TENANT, snapshotKey: snap.key, engineVersion: String(engineVersion), suite: String(suite),
      rulesetSha256: rulesetHash(ledgerPath), configSha256: cas.hashPayload(config === undefined ? {} : config),
    });
    return res.ok ? res.key : null;
  } catch { return null; }
}

const fileFor = (root, key) => path.join(root, CACHE_SUBDIR, `${key.split('/').pop()}.json`);

/** The stored summary labelled as cached, or null (miss, stale, corrupt, unreadable). */
function lookup(projectRoot, key, engineVersion, nowMs = Date.now()) {
  if (!key) return null;
  try {
    const entry = JSON.parse(fs.readFileSync(fileFor(projectRoot, key), 'utf8'));
    const ok = cas.verifyCachedEntryIntegrity(entry, { expectedTenantId: TENANT, expectedKey: key, expectedEngineVersion: engineVersion, nowMs });
    if (!ok.ok) return null;
    return { ...entry.payload, cached: { cached: true, originalScanAt: new Date(entry.createdAtMs).toISOString(), key } };
  } catch { return null; }
}

/** Store a complete verdict; returns true when written. Never throws. */
function store(projectRoot, key, engineVersion, summary, nowMs = Date.now()) {
  if (!key || !summary) return false;
  try {
    const payload = JSON.parse(JSON.stringify(summary));
    delete payload.cached;
    const verdict = payload.gateStatus;
    if (!cas.isCacheableResult({ verdict, partial: payload.partial === true }).ok) return false;
    const tenantHash = cas.deriveTenantHash(TENANT);
    const entry = { key, tenantId: TENANT, tenantHash, engineVersion: String(engineVersion), verdict, payload, payloadSha256: cas.hashPayload(payload), createdAtMs: nowMs };
    const file = fileFor(projectRoot, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry));
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

module.exports = { hashTree, rulesetHash, buildKey, lookup, store };
