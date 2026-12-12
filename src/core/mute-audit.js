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
 * The blame runs inside the scanned repository, which we do not trust: one cat-file and one blame for the whole
 * file, through untrusted-git.js (fsmonitor, hooks, every transport and lazy fetch closed on any git version) and
 * mute-blame.js (textconv, clean filters, ignore-revs, shallow cut-off commits). The tests plant each and assert
 * no marker appears. A mute whose author could not be recorded (shallow clone, uncommitted, a limit) gets a
 * `mute-attributed` entry on a LATER scan that can name the author (the chain only appends, never edits).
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
const os = require('os');
const path = require('path');
const { blameLines, DEFAULT_LIMITS, NOT_RECORDED } = require('./mute-blame');
const { appendChained, verifyChain, CHAIN_FILE } = require('./pentest-audit-chain');

const LOG_DIR = path.join('.gatetest', 'mute-audit');

/**
 * A reason is free text from a repo file and may carry an absolute path (a username, a directory layout) into a log
 * that gets committed or shared: the project root becomes `<project>` and the home directory `~`. Applied when the
 * entry is written and again when it is listed (older logs).
 */
function redactPaths(text, projectRoot) {
  let out = String(text);
  for (const [prefix, token] of [[path.resolve(projectRoot), '<project>'], [os.homedir(), '~']]) {
    if (prefix && prefix.length > 1) out = out.split(prefix).join(token);
  }
  return out;
}

/** The git author of one line of a tracked file, or why it is unknown (a one-line view of blameLines). */
const blameLine = (projectRoot, file, line, limits) => blameLines(projectRoot, file, [line], limits).get(line);

const muteId = (r) => crypto.createHash('sha256')
  .update([r.source.file, r.mute.spec, r.mute.until || '', r.mute.reason || ''].join('\n')).digest('hex');

function readEntries(dir) {
  const raw = fs.readFileSync(path.join(dir, CHAIN_FILE), 'utf8');
  return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Ids whose mute-set has no named author yet (and no later mute-attributed). */
function unattributed(entries) {
  const open = new Set();
  for (const e of entries) {
    if (e.kind === 'mute-set' && !(e.who && e.who.status === 'git-blame')) open.add(e.id);
    else if (e.kind === 'mute-attributed') open.delete(e.id);
  }
  return open;
}

/** line -> who for the rules, one blame per source file, the first `maxMutes` only (the rest: over the cap). */
function whoFor(rules, projectRoot, limits) {
  const who = new Map();
  const byFile = new Map();
  rules.forEach((r, i) => {
    if (i >= limits.maxMutes) { who.set(r, NOT_RECORDED(`over the cap of ${limits.maxMutes} mutes audited per scan`)); return; }
    byFile.set(r.source.file, [...(byFile.get(r.source.file) || []), r]);
  });
  for (const [file, rs] of byFile) {
    const found = blameLines(projectRoot, file, rs.map((r) => r.source.line), limits);
    rs.forEach((r) => who.set(r, found.get(r.source.line)));
  }
  return who;
}

/**
 * Refuse to write the log outside the project: a symlinked log directory or log file
 * (a hostile repo can commit one) would redirect a trusted scan's append anywhere the
 * scanning user can write. The root itself may be reached through a symlink (macOS /tmp):
 * it is resolved first, only the log path below it is held to "no symlink".
 */
function assertLogInsideProject(dir, projectRoot) {
  const realRoot = fs.realpathSync(projectRoot);
  const check = (p, what) => {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    if (st.isSymbolicLink()) throw new Error(`${what} is a symlink; refusing to write outside the project (mute log NOT written)`);
    return true;
  };
  const parent = path.dirname(dir);
  if (!check(parent, `${path.relative(projectRoot, parent)} directory`)) return;
  if (!check(dir, `${LOG_DIR} directory`)) return;
  const realDir = fs.realpathSync(dir);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
    throw new Error(`${LOG_DIR} resolves outside the project; refusing to write (mute log NOT written)`);
  }
  check(path.join(dir, CHAIN_FILE), 'mute log file');
}

/**
 * Record the mutes of a loaded matcher. Idempotent: a mute already in the log is not added again; one recorded
 * without an author gets one `mute-attributed` entry when a later scan can name it.
 * @param {object} matcher  from ignore-file.load()/parse()
 * @param {string} projectRoot
 * @param {{now?:number, limits?:{maxMutes?:number,timeoutMs?:number,maxBytes?:number}}} [opts]
 * @returns {{ok:boolean, appended:number, mutes:number, notRecorded?:number, error?:string}}
 */
function recordMutes(matcher, projectRoot, opts = {}) {
  const rules = ((matcher && matcher.rules) || []).filter((r) => r.mute && r.source);
  if (!rules.length) return { ok: true, appended: 0, mutes: 0 };
  const dir = path.join(projectRoot, LOG_DIR);
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits || {}) };
  const at = new Date(typeof opts.now === 'number' ? opts.now : Date.now()).toISOString();
  try {
    assertLogInsideProject(dir, projectRoot);
    const v = verifyChain(dir);
    if (!v.ok) return { ok: false, appended: 0, mutes: rules.length, error: `mute audit log failed verification at line ${v.line}: ${v.reason}${v.recoverable ? ' (a torn last line: run gatetest mute-log --recover)' : ''}` };
    const entries = v.entries ? readEntries(dir) : [];
    const seen = new Set(entries.map((e) => `${e.kind}:${e.id}`));
    const open = unattributed(entries);
    const ids = new Map(rules.map((r) => [r, muteId(r)]));
    const need = [];
    const needIds = new Set();
    for (const r of rules) {
      const id = ids.get(r);
      if ((!seen.has(`mute-set:${id}`) || open.has(id)) && !needIds.has(id)) { needIds.add(id); need.push(r); }
    }
    const found = whoFor(need, projectRoot, limits);
    const whoById = new Map(need.map((r) => [ids.get(r), found.get(r)]));
    let appended = 0;
    let notRecorded = 0;
    const put = (entry) => { appendChained(entry, dir); seen.add(`${entry.kind}:${entry.id}`); appended += 1; };
    for (const r of rules) {
      const id = ids.get(r);
      const base = { id, file: r.source.file, line: r.source.line, spec: r.mute.spec, until: r.mute.until, reason: r.mute.reason ? redactPaths(r.mute.reason, projectRoot) : r.mute.reason, at };
      const w = whoById.get(id);
      if (!seen.has(`mute-set:${id}`)) {
        put({ kind: 'mute-set', ...base, who: w });
        if (w.status !== 'git-blame' && /limit|cap/.test(w.reason)) notRecorded += 1;
      } else if (open.has(id) && w && w.status === 'git-blame') { put({ kind: 'mute-attributed', ...base, who: w }); open.delete(id); }
      if (matcher.isExpired && matcher.isExpired(r) && !seen.has(`mute-expired:${id}`)) put({ kind: 'mute-expired', ...base, who: NOT_RECORDED('expiry is the clock, not a person') });
    }
    return { ok: true, appended, mutes: rules.length, notRecorded };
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

module.exports = { recordMutes, recordForScan, verifyMuteLog, blameLine, redactPaths, LOG_DIR };
