'use strict';

/**
 * Canonical schema migration verifier, checksum drift guard, and inline DDL sprawl auditor (GT-4.3).
 * Three-state honesty: PASSED | BLOCKED | NOT CHECKED.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { maskSource, literalKindAt } = require('./source-strip');

const MIGRATION_FILE_RE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const SQL_BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const SQL_LINE_COMMENT_RE = /--[^\n]*/g;
const SQL_COMMENT_LINE_RE = /^[ \t]*--(?:[ \t].*)?$/gm;
const CANONICAL_MIGRATIONS_RE = /(?:^|\/)website\/migrations\//;
const INLINE_CREATE_TABLE_RE = /\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS(?:\s+["`]?([A-Za-z_][A-Za-z0-9_.]*)["`]?)?/gi;

const makeViolation = (code, message, extra = {}) => ({ code, message, ...extra });

/** Compute deterministic SHA-256 hex digest with LF-normalized line endings. */
function computeMigrationChecksum(content) {
  const normalized = String(content).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function hasExecutableSql(content) {
  return content.replace(SQL_BLOCK_COMMENT_RE, ' ').replace(SQL_LINE_COMMENT_RE, ' ').trim().length > 0;
}

function readMigrationDir(migrationsDir) {
  if (!migrationsDir || typeof migrationsDir !== 'string') {
    return { ok: false, violation: makeViolation('unreadable_dir', 'migrationsDir must be a non-empty string') };
  }
  try {
    return { ok: true, entries: fs.readdirSync(migrationsDir, { withFileTypes: true }) };
  } catch (err) {
    return { ok: false, violation: makeViolation('unreadable_dir', `Cannot read migrations directory: ${err.message}`) };
  }
}

function inspectMigrationFile(migrationsDir, filename, seenVersions) {
  const match = MIGRATION_FILE_RE.exec(filename);
  if (!match) {
    return { migration: null, unreadable: null, violations: [makeViolation('invalid_filename', `Migration "${filename}" must match NNNN_name.sql`, { filename })] };
  }
  const version = Number(match[1]);
  const violations = [];
  if (version < 1) violations.push(makeViolation('invalid_version', `Migration "${filename}" version must be >= 0001`, { version, filename }));
  if (seenVersions.has(version)) {
    const existingFilename = seenVersions.get(version);
    violations.push(makeViolation('duplicate_version', `Duplicate migration version ${match[1]}: "${existingFilename}" and "${filename}"`, { version, filename, existingFilename }));
  } else {
    seenVersions.set(version, filename);
  }
  const filePath = path.join(migrationsDir, filename);
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { migration: null, unreadable: makeViolation('unreadable_file', `Cannot read migration "${filename}": ${err.message}`, { filename }), violations };
  }
  if (!hasExecutableSql(content)) {
    violations.push(makeViolation('empty_migration', `Migration "${filename}" contains no executable SQL`, { version, filename }));
  }
  const migration = { version, prefix: match[1], name: match[2], filename, filePath, sha256: computeMigrationChecksum(content), bytes: Buffer.byteLength(content, 'utf8') };
  return { migration, unreadable: null, violations };
}

function checkMonotonicSequence(migrations) {
  const violations = [];
  let expected = 1;
  let prevVersion = 0;
  for (const m of migrations) {
    if (m.version < 1 || m.version === prevVersion) continue;
    prevVersion = m.version;
    if (m.version !== expected) {
      violations.push(makeViolation('version_gap', `Expected migration version ${String(expected).padStart(4, '0')}, found "${m.filename}"`, { expectedVersion: expected, actualVersion: m.version, filename: m.filename }));
      expected = m.version + 1;
    } else {
      expected += 1;
    }
  }
  return violations;
}

/** Discover and validate numbered SQL migrations in `migrationsDir`. */
function discoverSchemaMigrations(migrationsDir) {
  const dirResult = readMigrationDir(migrationsDir);
  if (!dirResult.ok) return { status: 'NOT CHECKED', migrations: [], violations: [dirResult.violation] };
  const sqlFiles = dirResult.entries
    .filter((entry) => !entry.isDirectory() && entry.name.toLowerCase().endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  if (sqlFiles.length === 0) {
    return { status: 'BLOCKED', migrations: [], violations: [makeViolation('empty_directory', `No .sql migration files found in "${migrationsDir}"`)] };
  }
  const seenVersions = new Map();
  const migrations = [];
  const violations = [];
  for (const filename of sqlFiles) {
    const inspected = inspectMigrationFile(migrationsDir, filename, seenVersions);
    if (inspected.unreadable) return { status: 'NOT CHECKED', migrations: [], violations: [inspected.unreadable] };
    violations.push(...inspected.violations);
    if (inspected.migration) migrations.push(inspected.migration);
  }
  migrations.sort((a, b) => (a.version - b.version) || a.filename.localeCompare(b.filename));
  violations.push(...checkMonotonicSequence(migrations));
  return { status: violations.length > 0 ? 'BLOCKED' : 'PASSED', migrations, violations };
}

function normalizeDiscoveredInput(discovered) {
  if (Array.isArray(discovered)) return { status: 'PASSED', migrations: discovered, violations: [] };
  if (!discovered || typeof discovered !== 'object' || !Array.isArray(discovered.migrations)) {
    return { status: 'NOT CHECKED', migrations: [], violations: [makeViolation('invalid_discovered', 'discovered must be a discovery result or migration array')] };
  }
  if (discovered.status === 'NOT CHECKED' || discovered.status === 'BLOCKED') {
    return { status: discovered.status, migrations: [], violations: Array.isArray(discovered.violations) ? discovered.violations : [] };
  }
  return { status: 'PASSED', migrations: discovered.migrations, violations: [] };
}

function indexAppliedRecords(appliedRecords) {
  const map = new Map();
  const violations = [];
  let maxVersion = 0;
  for (const rec of appliedRecords) {
    if (!rec || !Number.isInteger(rec.version) || rec.version < 1 || typeof rec.sha256 !== 'string' || !rec.sha256.trim()) {
      violations.push(makeViolation('malformed_applied_record', 'Applied record must include positive integer version and sha256'));
      continue;
    }
    if (map.has(rec.version)) {
      violations.push(makeViolation('duplicate_applied_version', `Duplicate applied ledger entry for version ${rec.version}`, { version: rec.version }));
      continue;
    }
    map.set(rec.version, rec);
    if (rec.version > maxVersion) maxVersion = rec.version;
  }
  return { map, violations, maxVersion };
}

function compareAppliedAgainstDiscovered(discoveredByVersion, appliedByVersion) {
  const applied = [];
  const drifted = [];
  const missing = [];
  const violations = [];
  for (const rec of [...appliedByVersion.values()].sort((a, b) => a.version - b.version)) {
    const disc = discoveredByVersion.get(rec.version);
    if (!disc) {
      missing.push({ version: rec.version, filename: rec.filename || null, appliedSha256: rec.sha256, appliedAt: rec.appliedAt || null });
      violations.push(makeViolation('missing_applied_migration', `Applied migration version ${rec.version} is missing from disk`, { version: rec.version, filename: rec.filename || null }));
    } else if (String(disc.sha256).toLowerCase() !== String(rec.sha256).toLowerCase()) {
      const info = { version: rec.version, filename: disc.filename, expectedSha256: rec.sha256, actualSha256: disc.sha256, appliedAt: rec.appliedAt || null };
      drifted.push(info);
      violations.push(makeViolation('checksum_drift', `Checksum drift detected for applied migration "${disc.filename}" (version ${rec.version})`, info));
    } else if (rec.filename && disc.filename && rec.filename !== disc.filename) {
      violations.push(makeViolation('filename_drift', `Applied migration version ${rec.version} renamed from "${rec.filename}" to "${disc.filename}"`, { version: rec.version, expectedFilename: rec.filename, actualFilename: disc.filename }));
    } else {
      applied.push({ version: disc.version, filename: disc.filename, sha256: disc.sha256, appliedAt: rec.appliedAt || null });
    }
  }
  return { applied, drifted, missing, violations };
}

/** Compare discovered SQL migrations against applied DB records, refusing drift or missing history. */
function planPendingMigrations(options = {}) {
  const { discovered, appliedRecords } = options;
  const empty = { upToDate: false, currentVersion: 0, targetVersion: 0, pending: [], applied: [], drifted: [], missing: [] };
  const norm = normalizeDiscoveredInput(discovered);
  if (norm.status !== 'PASSED') return { ...empty, status: norm.status, violations: norm.violations };
  if (!Array.isArray(appliedRecords)) {
    return { ...empty, status: 'NOT CHECKED', violations: [makeViolation('invalid_applied_records', 'appliedRecords must be an array')] };
  }
  const sortedDiscovered = [...norm.migrations].sort((a, b) => a.version - b.version);
  const discoveredByVersion = new Map(sortedDiscovered.map((m) => [m.version, m]));
  const indexed = indexAppliedRecords(appliedRecords);
  const compared = compareAppliedAgainstDiscovered(discoveredByVersion, indexed.map);
  const violations = [...indexed.violations, ...compared.violations];
  const pending = sortedDiscovered.filter((m) => !indexed.map.has(m.version));
  for (const m of pending) {
    if (indexed.maxVersion > 0 && m.version < indexed.maxVersion) {
      violations.push(makeViolation('out_of_order_pending', `Pending migration "${m.filename}" (v${m.version}) precedes applied version ${indexed.maxVersion}`, { version: m.version, filename: m.filename }));
    }
  }
  const targetVersion = sortedDiscovered.length > 0 ? sortedDiscovered[sortedDiscovered.length - 1].version : 0;
  if (violations.length > 0) {
    return { status: 'BLOCKED', upToDate: false, currentVersion: indexed.maxVersion, targetVersion, pending: [], applied: compared.applied, drifted: compared.drifted, missing: compared.missing, violations };
  }
  return { status: 'PASSED', upToDate: pending.length === 0, currentVersion: indexed.maxVersion, targetVersion, pending, applied: compared.applied, drifted: [], missing: [], violations: [] };
}

function normalizePosixPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Scan JS/TS store source entries for scattered inline table creation outside `website/migrations/`. */
function auditInlineDdlSprawl(sourceFiles) {
  if (!Array.isArray(sourceFiles)) {
    return { status: 'NOT CHECKED', sprawlSites: [], scannedCount: 0, violations: [makeViolation('invalid_input', 'sourceFiles must be an array')] };
  }
  const sprawlSites = [];
  let scannedCount = 0;
  for (const entry of sourceFiles) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.content !== 'string') {
      return { status: 'NOT CHECKED', sprawlSites: [], scannedCount, violations: [makeViolation('invalid_source_entry', 'Each sourceFiles entry must have string path and content')] };
    }
    const normalizedPath = normalizePosixPath(entry.path);
    if (CANONICAL_MIGRATIONS_RE.test(normalizedPath)) continue;
    scannedCount += 1;
    const rawLines = entry.content.split(/\r?\n/);
    const maskedLines = maskSource(entry.content, normalizedPath).split(/\r?\n/);
    const sqlCleaned = entry.content.replace(SQL_COMMENT_LINE_RE, (m) => m.replace(/[^\n\r]/g, ' '));
    INLINE_CREATE_TABLE_RE.lastIndex = 0;
    for (let match = INLINE_CREATE_TABLE_RE.exec(sqlCleaned); match !== null; match = INLINE_CREATE_TABLE_RE.exec(sqlCleaned)) {
      const prevNl = match.index > 0 ? sqlCleaned.lastIndexOf('\n', match.index - 1) : -1;
      const line = sqlCleaned.slice(0, match.index).split('\n').length;
      const col = match.index - (prevNl + 1);
      const kind = literalKindAt(rawLines, maskedLines, line - 1, col);
      if (kind === 'comment' || kind === 'regex') continue;
      const snippet = (rawLines[line - 1] || '').trim().slice(0, 120);
      sprawlSites.push({ path: normalizedPath, line, table: match[1] || null, snippet });
    }
  }
  return { status: sprawlSites.length > 0 ? 'BLOCKED' : 'PASSED', sprawlSites, scannedCount };
}

module.exports = { computeMigrationChecksum, discoverSchemaMigrations, planPendingMigrations, auditInlineDdlSprawl };
