'use strict';
/**
 * `gatetest mute-log [--project <dir>] [--json] [--recover]` — list the mute audit log (GT-C.15): who muted what, when,
 * why, until when, plus the hash chain's verification result. Exit 0 when the chain verifies, 1 when it does not,
 * 2 on a usage error, 3 NOT CHECKED (the project directory or the log file is missing: nothing was verified, which
 * is never reported as a pass). `--recover` repairs a crash-torn last line only, visibly (pentest-audit-chain.js
 * `recoverTornTail`: the bytes are kept aside and a `chain-recovered` entry says what was cut). An author the log could not record prints `not recorded`
 * with its reason, never a guess. Names, reasons and rules come from git and from a file in the scanned repo:
 * untrusted text, so control and bidi-override characters are stripped before they reach a terminal.
 */

const fs = require('fs');
const path = require('path');
const { verifyChain, recoverTornTail, CHAIN_FILE } = require('./pentest-audit-chain');
const { LOG_DIR, redactPaths } = require('./mute-audit');
const NOT_CHECKED = 3;

/** Strip C0/C1 controls (ESC, BEL, CR, newline...), DEL, bidi overrides/isolates, and line/paragraph separators. */
const clean = (v) => String(v === undefined || v === null ? '' : v)
  .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '');

/** Entries of the log (a line that is not JSON is the chain's failure to report, not ours). */
function readRows(dir) {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, CHAIN_FILE), 'utf8'); } catch { return []; } // error-ok: no log yet, or unreadable: verifyChain says which
  const rows = [];
  for (const l of raw.split('\n').filter(Boolean)) { try { rows.push(JSON.parse(l)); } catch { break; } } // error-ok: a bad line stops the listing; the chain verdict names it
  return rows;
}

/** Effective author per mute: the latest mute-attributed beats the mute-set. */
function effectiveWho(rows) {
  const who = new Map();
  for (const e of rows) if (e.kind === 'mute-set' || e.kind === 'mute-attributed') who.set(e.id, e.who);
  return who;
}

const whoText = (w) => (w && w.status === 'git-blame'
  ? `${clean(w.name)} (${clean(w.commit).slice(0, 7)})`
  : `not recorded${w && w.reason ? ` - ${clean(w.reason)}` : ''}`);

/** The log as data: { chain, rows:[{at, kind, rule, until, reason, who, file, line}] }. */
function readMuteLog(projectRoot) {
  const dir = path.join(projectRoot, LOG_DIR);
  const rows = readRows(dir);
  const who = effectiveWho(rows);
  return { chain: verifyChain(dir), rows: rows.map((e) => ({ at: e.at, kind: e.kind, rule: e.spec, until: e.until || null, reason: e.reason ? redactPaths(e.reason, projectRoot) : null, who: who.get(e.id) || e.who, file: e.file, line: e.line })) };
}

function render(log) {
  const out = log.rows.length ? [] : ['log exists, 0 entries: no mutes recorded'];
  for (const r of log.rows) {
    const bits = [clean(r.at), clean(r.kind).padEnd(15), clean(r.rule), r.until ? `until ${clean(r.until)}` : '', `by ${whoText(r.who)}`, r.reason ? `reason: ${clean(r.reason)}` : ''];
    out.push(bits.filter(Boolean).join('  '));
  }
  const c = log.chain;
  out.push(c.ok ? `chain: VERIFIED (${c.entries} entries)` : `chain: NOT VERIFIED at line ${c.line}: ${clean(c.reason)}${c.recoverable ? ' (a torn last line: gatetest mute-log --recover)' : ''}`);
  return out.join('\n');
}

/** JSON.stringify leaves C1 controls, bidi and line separators raw: escape them so no terminal or viewer acts on them. */
const escapeJson = (text) => text.replace(/[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Why nothing was checked, or null when the directory and the log exist. */
function notChecked(project) {
  let st = null;
  try { st = fs.statSync(project); } catch { /* error-ok: reported below as not checked */ }
  if (!st || !st.isDirectory()) return 'the project directory does not exist';
  if (!fs.existsSync(path.join(project, LOG_DIR, CHAIN_FILE))) return `no mute audit log at ${LOG_DIR}${path.sep}${CHAIN_FILE}`;
  return null;
}

function main(argv, io = console) {
  let project = process.cwd();
  let json = false;
  let recover = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') json = true;
    else if (argv[i] === '--recover') recover = true;
    else if (argv[i] === '--project' && argv[i + 1]) { project = path.resolve(argv[i + 1]); i += 1; } else { io.error('usage: gatetest mute-log [--project <dir>] [--json] [--recover]'); return 2; }
  }
  const why = notChecked(project);
  if (why) {
    io.log(json ? JSON.stringify({ status: 'not checked', reason: why }) : `NOT CHECKED: ${why}`);
    return NOT_CHECKED;
  }
  if (recover) {
    const r = recoverTornTail(path.join(project, LOG_DIR));
    io.log(r.ok ? (r.recovered ? `recovered: cut ${r.bytes} bytes (sha256 ${r.sha256}), kept at ${path.basename(r.preserved)}, recorded as a chain-recovered entry` : 'nothing to recover: the chain verifies') : `NOT RECOVERED: ${clean(r.reason)}`);
    if (!r.ok) return 1;
  }
  const log = readMuteLog(project);
  io.log(json ? escapeJson(JSON.stringify(log, null, 2)) : render(log));
  return log.chain.ok ? 0 : 1;
}

module.exports = { main, readMuteLog, clean };
