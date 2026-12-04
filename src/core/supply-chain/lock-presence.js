'use strict';

/**
 * What a run that judged no lockfile must say: which lockfiles ARE there and were
 * not read, or that there is none, or that nothing is declared so there is nothing
 * to lock. "No lockfile found" is only ever said when the tree holds none. The
 * lockfile names and what each manifest declares come from lockfile-coverage.js.
 */

const path = require('path');
const { READ_LOCKFILES, UNREAD_LOCKFILES, lockfileCoverage } = require('./lockfile-coverage');

const KNOWN_LOCKFILES = new Set([...READ_LOCKFILES, ...UNREAD_LOCKFILES].filter((n) => n !== 'requirements.txt'));
/** Read for hosts, integrity or module pins by supply-chain-lock-audit.js. */
const JUDGED_LOCKFILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
const MAX_NAMED = 3;

/** A lockfile this auditor does not read: seen and named, never silently skipped. */
function isUnreadLockfile(name) { return KNOWN_LOCKFILES.has(name) && !JUDGED_LOCKFILES.has(name); }

/** One requirement per entry: continuation lines joined, comments and blanks dropped. */
function requirementLines(content) {
  return String(content || '').replace(/^\uFEFF/, '').replace(/\\\r?\n/g, ' ').split(/\r?\n/)
    .map((l) => l.trim().startsWith('#') ? '' : l.replace(/\s#.*$/, '').trim()).filter(Boolean);
}

/**
 * `requirements.txt` is a lockfile only in pip's hash-checking mode: every entry
 * pinned with `==` AND carrying `--hash`, which pip then also requires of every
 * transitive dependency. Pins alone fix the version asked for, not the artifact
 * that arrives, and say nothing about transitive packages.
 * @returns {'hash-locked'|'pinned'|'unpinned'|'empty'}
 */
function requirementsLock(content) {
  const lines = requirementLines(content);
  const reqs = lines.filter((l) => !l.startsWith('-'));
  if (lines.some((l) => /^(?:-r|-c|-e|--requirement|--constraint|--editable)\b/.test(l))) return 'unpinned';
  if (reqs.length === 0) return 'empty';
  if (!reqs.every((l) => /^[A-Za-z0-9._-]+(?:\[[^\]]*\])?\s*===?\s*[^\s*;,]+(?=[\s;]|$)/.test(l))) return 'unpinned';
  return reqs.every((l) => /--hash[=\s]+sha(?:256|384|512):[0-9a-f]{64,}/i.test(l)) ? 'hash-locked' : 'pinned';
}

const nameSome = (list) => `${list.slice(0, MAX_NAMED).join(', ')}${list.length > MAX_NAMED ? ` (+${list.length - MAX_NAMED} more)` : ''}`;

/**
 * @param {Map<string,{name:string,content:string}>} files  files read, by relative path
 * @param {string[]} present  lockfiles seen but not read by the auditor (relative paths)
 * @param {{file:string}[]} notChecked  entries already recorded (an unreadable lockfile is one)
 * @param {number} manifestsScanned
 * @returns {{ ok: true } | { ok: false, reason: string }} ok when there is nothing to lock
 */
function unlockedReason(files, present, notChecked, manifestsScanned) {
  const unreadable = notChecked.map((n) => n.file).filter((f) => KNOWN_LOCKFILES.has(path.posix.basename(f)));
  const unread = [...new Set([...present, ...unreadable])].sort();
  const tail = `; ${manifestsScanned} manifests scanned`;
  if (unread.length > 0) return { ok: false, reason: `0 lockfiles read: ${nameSome(unread)} present and not read by this auditor${tail}` };
  const coverage = lockfileCoverage('.', [...files.keys()], [], (f) => {
    const entry = files.get(f);
    return entry ? entry.content.replace(/^\uFEFF/, '') : null;
  });
  if (!coverage.hasManifest) return { ok: true };
  const pinned = [...files].filter(([, f]) => f.name === 'requirements.txt' && requirementsLock(f.content) === 'pinned').map(([rel]) => rel);
  if (pinned.length > 0) return { ok: false, reason: `0 lockfiles read: ${nameSome(pinned)} pins versions without --hash, so the artifacts and the transitive packages are not locked${tail}` };
  return { ok: false, reason: `0 lockfiles read: no lockfile found${tail}` };
}

module.exports = { isUnreadLockfile, requirementsLock, unlockedReason };
