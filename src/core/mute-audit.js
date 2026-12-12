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
 * Entries hold the rule pattern, reason, dates, author name and commit id: never
 * file contents, never the author's e-mail. A log that cannot be verified or written
 * is returned as `{ok:false, error}` for the caller to print: nothing is swallowed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { appendChained, verifyChain, CHAIN_FILE } = require('./pentest-audit-chain');

const LOG_DIR = path.join('.gatetest', 'mute-audit');
const IGNORE_FILENAME = '.gatetestignore';

const NOT_RECORDED = (why) => ({ status: 'not recorded', reason: why });

/** The git author of one line of a tracked file, or why it is unknown. */
function blameLine(projectRoot, file, line) {
  if (file !== IGNORE_FILENAME) return NOT_RECORDED(`line comes from ${file}, which is not blamed`);
  let out;
  try {
    out = execFileSync('git', ['blame', '--porcelain', '-L', `${line},${line}`, '--', file],
      { cwd: projectRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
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
