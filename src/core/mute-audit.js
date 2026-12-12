'use strict';
/**
 * GT-C.15 — the audit log of mutes: who muted what, why, until when.
 *
 * Each distinct mute line in `.gatetestignore` (one carrying `until=` or `reason=`)
 * is appended once, as a `mute-set` entry, and once more as `mute-expired` when its
 * day has passed and it stopped suppressing. Entries go through the ONE hash chain
 * (pentest-audit-chain.js `appendChained` / `verifyChain`, Doctrine #4): editing,
 * deleting or reordering any entry is reported by `verify`.
 *
 * "Who" is the git author of the line (`git blame`), with the commit id. An
 * uncommitted line, a non-git directory, or a line from `.gatetest.json` has no
 * evidence, and the entry says `not recorded` with the reason. Never a guess.
 *
 * The blame runs inside the scanned repository, which we do not trust, so it goes through safeGitSync
 * (no core.fsmonitor, no hooksPath) plus the blame-specific closes below: `--no-textconv` (a diff driver's
 * textconv command), blame of the committed HEAD blob rather than the working-tree file (so no
 * `filter.*.clean/process` command runs; the line maps to HEAD only when every line up to it is
 * byte-identical to HEAD, else the entry says `not recorded`), `--ignore-revs-file ''` (clears a blame.ignoreRevsFile from the repo's config; `-c blame.ignoreRevsFile=` does NOT) (a config
 * could otherwise rewrite who is blamed), replace refs and lazy fetches off (a promisor remote would run
 * a transport command). tests/gt-c15-mute-audit-log.test.js plants each and asserts no marker appears.
 *
 * Tamper evidence is limited to editing, deleting or reordering ENTRIES in the middle of the log.
 * Deleting the whole log or truncating its tail is NOT detectable from the log itself (the chain only
 * proves the entries present); an off-box copy is the remedy (ADR-005 stage 5).
 *
 * Known limit: the already-recorded check reads the log before the append lock is taken, so two scans of
 * one project racing at the same moment can each append the same new mute once. Each append is atomic and
 * the chain stays valid; the duplicate is harmless and the next scan reads both. Not closed here because
 * the chain's lock (pentest-audit-chain.js) is not re-entrant and that file is out of scope.
 *
 * Entries hold the rule pattern, reason, dates, author name and commit id: never
 * file contents, never the author's e-mail. A log that cannot be verified or written
 * is returned as `{ok:false, error}` for the caller to print: nothing is swallowed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { safeGitSync } = require('./safe-git');
const { appendChained, verifyChain, CHAIN_FILE } = require('./pentest-audit-chain');

const LOG_DIR = path.join('.gatetest', 'mute-audit');
const IGNORE_FILENAME = '.gatetestignore';

const NOT_RECORDED = (why) => ({ status: 'not recorded', reason: why });

/** Git config and environment that close blame's other doors (see the header). */
const BLAME_FLAGS = ['-c', 'blame.markIgnoredLines=false', '-c', 'blame.markUnblamableLines=false'];
const BLAME_ENV = { GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };

/** True when the first `line` lines of the working file are byte-identical to the HEAD blob's. */
function samePrefixAsHead(head, work, line) {
  const h = head.split('\n');
  const w = work.split('\n');
  if (h.length < line || w.length < line) return false;
  for (let i = 0; i < line; i += 1) if (h[i] !== w[i]) return false;
  return true;
}

/** The git author of one line of a tracked file, or why it is unknown. */
function blameLine(projectRoot, file, line) {
  if (file !== IGNORE_FILENAME) return NOT_RECORDED(`line comes from ${file}, which is not blamed`);
  const git = (args) => safeGitSync([...BLAME_FLAGS, ...args], projectRoot, { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...BLAME_ENV } });
  let out;
  try {
    const head = git(['cat-file', 'blob', `HEAD:${file}`]);
    const work = fs.readFileSync(path.join(projectRoot, file), 'utf8');
    if (!samePrefixAsHead(head, work, line)) return NOT_RECORDED('the line is not committed yet (the working file differs from HEAD up to this line)');
    out = git(['blame', '--no-textconv', '--ignore-revs-file', '', '--porcelain', '-L', `${line},${line}`, 'HEAD', '--', file]);
  } catch { return NOT_RECORDED('no git history for this line (not a git checkout, or not committed)'); }
  const commit = /^([0-9a-f]{40})\s/.exec(out);
  const author = /^author (.*)$/m.exec(out);
  if (!commit || !author || /^0+$/.test(commit[1])) return NOT_RECORDED('the line is not committed yet');
  return { status: 'git-blame', name: author[1], commit: commit[1] };
}

const muteId = (r) => crypto.createHash('sha256')
  .update([r.source.file, r.mute.spec, r.mute.until || '', r.mute.reason || ''].join('\n')).digest('hex');

function readEntries(dir) {
  const raw = fs.readFileSync(path.join(dir, CHAIN_FILE), 'utf8');
  return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Record the mutes of a loaded matcher. Idempotent: a mute already in the log is not added again.
 * @param {object} matcher  from ignore-file.load()/parse()
 * @param {string} projectRoot
 * @param {{now?:number, blame?:Function}} [opts]
 * @returns {{ok:boolean, appended:number, mutes:number, error?:string}}
 */
function recordMutes(matcher, projectRoot, opts = {}) {
  const rules = ((matcher && matcher.rules) || []).filter((r) => r.mute && r.source);
  if (!rules.length) return { ok: true, appended: 0, mutes: 0 };
  const dir = path.join(projectRoot, LOG_DIR);
  const blame = opts.blame || blameLine;
  const at = new Date(typeof opts.now === 'number' ? opts.now : Date.now()).toISOString();
  try {
    const v = verifyChain(dir);
    if (!v.ok) return { ok: false, appended: 0, mutes: rules.length, error: `mute audit log failed verification at line ${v.line}: ${v.reason}` };
    const seen = new Set(v.entries ? readEntries(dir).map((e) => `${e.kind}:${e.id}`) : []);
    let appended = 0;
    for (const r of rules) {
      const id = muteId(r);
      const base = { id, file: r.source.file, line: r.source.line, spec: r.mute.spec, until: r.mute.until, reason: r.mute.reason, at };
      if (!seen.has(`mute-set:${id}`)) {
        appendChained({ kind: 'mute-set', ...base, who: blame(projectRoot, r.source.file, r.source.line) }, dir);
        appended += 1;
      }
      if (matcher.isExpired && matcher.isExpired(r) && !seen.has(`mute-expired:${id}`)) {
        appendChained({ kind: 'mute-expired', ...base, who: NOT_RECORDED('expiry is the clock, not a person') }, dir);
        appended += 1;
      }
    }
    return { ok: true, appended, mutes: rules.length };
  } catch (e) {
    return { ok: false, appended: 0, mutes: rules.length, error: `mute audit log could not be written: ${e.message}` };
  }
}

/** The scan's call: record, and say a failure on stderr (the result also rides in the report). Never throws. */
function recordForScan(matcher, projectRoot) {
  let res;
  try { res = recordMutes(matcher, projectRoot); } catch (e) { res = { ok: false, appended: 0, mutes: 0, error: `mute audit log unavailable: ${e.message}` }; }
  if (!res.ok) process.stderr.write(`gatetest: ${res.error}\n`);
  return res;
}

/** Verify the chain of a project's mute log (entries 0 and ok when none yet). */
const verifyMuteLog = (projectRoot) => verifyChain(path.join(projectRoot, LOG_DIR));

module.exports = { recordMutes, recordForScan, verifyMuteLog, blameLine, LOG_DIR };
