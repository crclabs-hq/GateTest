'use strict';

const fs = require('node:fs');
const path = require('node:path');

const WAL_SEGMENT_RE = /^[0-9A-F]{24}$/;
const META_WAL_RE = /^(?:[0-9A-F]{24}\.[0-9A-F]{8}\.backup|[0-9A-F]{8}\.history)$/;
const SAFE_ABS_PATH_RE = /^\/[A-Za-z0-9._/@:+-]+(?:\/[A-Za-z0-9._/@:+-]+)*$/;
const SAFE_TARGET_NAME_RE = /^[A-Za-z0-9_.-]{1,63}$/;
const SAFE_TARGET_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|z|[+-]\d{2}:?\d{2})$/;
const LSN_RE = /^[0-9A-F]+\/[0-9A-F]+$/i;
const DEFAULT_MAX_AGE_HOURS = 168; const DEFAULT_WAL_SEGMENT_BYTES = 16 * 1024 * 1024;
const WAL_HEADER_BYTES = 24; const DRILL_RECORD_FILE = 'LAST_PITR_DRILL.json';

const isValidWalSegmentName = (name) => typeof name === 'string' && WAL_SEGMENT_RE.test(name);

function parseWalSegment(name) {
  if (!isValidWalSegmentName(name)) return null;
  const timeline = parseInt(name.slice(0, 8), 16); const logId = parseInt(name.slice(8, 16), 16); const seg = parseInt(name.slice(16, 24), 16);
  return seg > 0xff ? null : { name, timeline, logId, seg, seq: logId * 256 + seg };
}

function hasNonZeroHeader(filePath, byteLen) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(byteLen);
    return fs.readSync(fd, buf, 0, byteLen, 0) >= byteLen && buf.some((b) => b !== 0);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function checkContiguity(segments) {
  const byTl = new Map();
  for (const s of segments) (byTl.get(s.timeline) || byTl.set(s.timeline, []).get(s.timeline)).push(s);
  const gaps = [];
  for (const [timeline, list] of byTl.entries()) {
    list.sort((a, b) => a.seq - b.seq);
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].seq !== list[i - 1].seq + 1) gaps.push({ timeline, after: list[i - 1].name, before: list[i].name });
    }
  }
  return { timelines: [...byTl.keys()].sort((a, b) => a - b), gaps };
}

function inspectBaseBackup(dir) {
  try {
    if (!fs.lstatSync(dir).isDirectory()) return { valid: false, mtimeMs: 0 };
    const verPath = path.join(dir, 'PG_VERSION');
    if (!/^\d+(?:\.\d+)?$/.test(fs.readFileSync(verPath, 'utf8').trim())) return { valid: false, mtimeMs: 0 };
    let mtimeMs = fs.lstatSync(verPath).mtimeMs;
    for (const entry of fs.readdirSync(dir)) mtimeMs = Math.max(mtimeMs, fs.lstatSync(path.join(dir, entry)).mtimeMs);
    return { valid: true, mtimeMs };
  } catch (err) { return { valid: !err, mtimeMs: 0 }; }
}

function readDrillRecord(recordPath) {
  if (!recordPath) return { state: 'missing' };
  let st;
  try { st = fs.lstatSync(recordPath); } catch (err) {
    return err && err.code === 'ENOENT' ? { state: 'missing' } : { state: 'corrupt', reason: `unreadable_drill_record:${err.code || 'err'}` };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { state: 'corrupt', reason: 'drill_record_not_regular_file' };
  try {
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    return record && typeof record === 'object' && !Array.isArray(record) ? { state: 'present', record } : { state: 'corrupt', reason: 'drill_record_invalid_shape' };
  } catch (err) { return { state: 'corrupt', reason: `drill_record_invalid_json:${err.message}` }; }
}

function normalizeIsoTargetTime(raw) {
  if (typeof raw !== 'string') return null;
  const m = SAFE_TARGET_TIME_RE.exec(raw);
  if (!m) return null;
  const [y, mo, da, hh, mi, ss] = m.slice(1, 7).map(Number);
  const d = new Date(Date.UTC(y, mo - 1, da, hh, mi, ss));
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== da || hh > 23 || mi > 59 || ss > 59) return null;
  if (m[7] !== 'Z' && m[7] !== 'z') {
    const [tzH, tzM] = m[7].slice(1).replace(':', '').match(/(\d{2})(\d{2})/).slice(1).map(Number);
    if (tzH > 14 || tzM > 59) return null;
  }
  const normalized = raw.replace(/[Zz]$/, '+00:00');
  return Number.isFinite(Date.parse(normalized)) ? normalized : null;
}

function inspectWalArchive(archiveDir, opts = {}) {
  const maxAgeHours = Number.isFinite(opts.maxAgeHours) && opts.maxAgeHours > 0 ? opts.maxAgeHours : DEFAULT_MAX_AGE_HOURS;
  const walSize = Number.isInteger(opts.walSegmentSize) && opts.walSegmentSize >= WAL_HEADER_BYTES ? opts.walSegmentSize : DEFAULT_WAL_SEGMENT_BYTES;
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (typeof archiveDir !== 'string' || !archiveDir.trim()) return { status: 'not_checked', reason: 'archive_dir_unset', walCount: 0, baseBackupPresent: false };
  let entries;
  try {
    if (!fs.lstatSync(archiveDir).isDirectory()) return { status: 'not_checked', reason: 'archive_dir_not_directory', walCount: 0, baseBackupPresent: false };
    entries = fs.readdirSync(archiveDir);
  } catch (err) { return { status: 'not_checked', reason: `archive_unreadable:${err.code || 'err'}`, walCount: 0, baseBackupPresent: false }; }
  const bb = inspectBaseBackup(opts.baseBackupDir || path.join(archiveDir, 'basebackup'));
  const segments = []; const corrupt = []; let newestWalMtimeMs = 0;
  for (const name of entries) {
    const isWal = isValidWalSegmentName(name);
    if (!isWal && !META_WAL_RE.test(name)) continue;
    const full = path.join(archiveDir, name);
    let st;
    try { st = fs.lstatSync(full); } catch (err) { corrupt.push(`${name}:${err.code || 'stat'}`); continue; }
    if (isWal) {
      const parsed = parseWalSegment(name);
      if (!parsed || !st.isFile() || st.isSymbolicLink() || st.size !== walSize || !hasNonZeroHeader(full, WAL_HEADER_BYTES)) {
        corrupt.push(st.size !== walSize ? `${name}:size=${st.size}:expected=${walSize}` : name);
      } else { segments.push(parsed); newestWalMtimeMs = Math.max(newestWalMtimeMs, st.mtimeMs); }
    } else if (!st.isFile() || st.size === 0) corrupt.push(name);
  }
  if (corrupt.length) return { status: 'failed', reason: 'corrupt_wal_segment', corrupt, walCount: segments.length, baseBackupPresent: bb.valid };
  const { timelines, gaps } = checkContiguity(segments);
  const base = { walCount: segments.length, timelines, baseBackupPresent: bb.valid };
  if (gaps.length) return { status: 'failed', reason: 'non_contiguous_wal', gaps, ...base };
  const drill = readDrillRecord(opts.drillRecordPath === null ? null : (opts.drillRecordPath || path.join(archiveDir, DRILL_RECORD_FILE)));
  if (drill.state === 'corrupt') return { status: 'failed', reason: drill.reason, ...base };
  if (drill.state === 'present' && (drill.record.status === 'failed' || drill.record.verified === false)) return { status: 'failed', reason: `drill_failed:${drill.record.reason || 'unverified'}`, ...base };
  if (!bb.valid || !segments.length) return { status: 'not_checked', reason: !bb.valid ? 'missing_basebackup' : 'no_wal_segments', ...base };
  if (drill.state === 'missing') return { status: 'degraded', reason: 'no_drill_record', ...base };
  const rec = drill.record; const completedMs = Date.parse(rec.completedAt || '');
  if (rec.status !== 'ok' || rec.verified !== true || !rec.target || !LSN_RE.test(String(rec.recoveredLsn || '')) || !Number.isFinite(completedMs)) return { status: 'failed', reason: 'invalid_drill_record', ...base };
  const ageMs = nowMs - completedMs;
  if (ageMs < -60000) return { status: 'failed', reason: 'future_drill_timestamp', ...base };
  const drillAgeHours = Number((Math.max(0, ageMs) / 3600000).toFixed(2));
  if (bb.mtimeMs > completedMs) return { status: 'degraded', reason: 'basebackup_newer_than_drill', ...base, drillAgeHours };
  if (ageMs > maxAgeHours * 3600000) return { status: 'degraded', reason: 'drill_stale', ...base, drillAgeHours };
  return { status: 'ok', reason: 'verified_pitr_drill', ...base, drillAgeHours, recoveryPointAgeMinutes: Number((Math.max(0, nowMs - newestWalMtimeMs) / 60000).toFixed(1)), target: rec.target, recoveredLsn: rec.recoveredLsn };
}

function buildPitrRecoveryConf({ archiveDir, targetName, targetTime } = {}) {
  if (typeof archiveDir !== 'string' || !path.isAbsolute(archiveDir) || !SAFE_ABS_PATH_RE.test(archiveDir) || archiveDir.split('/').includes('..')) throw new Error('Unsafe or non-absolute archiveDir refused');
  const hasName = Boolean(targetName); const hasTime = Boolean(targetTime);
  if (hasName === hasTime) throw new Error('Specify exactly one of targetName or targetTime');
  const lines = [`restore_command = 'cp -- ${archiveDir}/%f "%p"'`];
  if (hasName) {
    if (typeof targetName !== 'string' || !SAFE_TARGET_NAME_RE.test(targetName)) throw new Error('Unsafe recovery targetName refused');
    lines.push(`recovery_target_name = '${targetName}'`);
  } else {
    const normalized = normalizeIsoTargetTime(targetTime);
    if (!normalized) throw new Error('Invalid or unsafe recovery targetTime refused');
    lines.push(`recovery_target_time = '${normalized}'`);
  }
  return [...lines, "recovery_target_timeline = 'latest'", "recovery_target_action = 'promote'"];
}

module.exports = { SAFE_ABS_PATH_RE, WAL_SEGMENT_RE, DRILL_RECORD_FILE, DEFAULT_MAX_AGE_HOURS, DEFAULT_WAL_SEGMENT_BYTES, isValidWalSegmentName, parseWalSegment, inspectWalArchive, buildPitrRecoveryConf };
