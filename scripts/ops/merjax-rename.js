#!/usr/bin/env node
'use strict';

/**
 * The Merjax rename ratchet (Craig 2026-11-10: the old host name goes everywhere, merjax.com is the name).
 * One home for the detector: tests/retired-names.test.js imports it. It is a DIFF ratchet: a file's
 * count on HEAD is compared with its count on the merge-base with main (a renamed file against its old
 * path), and only an INCREASE in this change's own diff fails, so a merge of main that brings in someone
 * else's mention never turns an open branch red. A line carrying `retired-ok` is a deliberate
 * compatibility identifier and is not counted. No usable git history means NOT CHECKED, never a pass.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(REPO, 'config', 'merjax-rename.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = esc.replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*');
  return new RegExp(`^${body.replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*')}$`);
}

const DATED_NAME_RE = /(?:^|[^\d])\d{4}-\d{2}-\d{2}(?:[^\d]|$)/;

function isExempt(file, config) {
  if ((config.counted || []).includes(file)) return false; // a live file inside an exempt folder
  if (config.exemptDatedNames && DATED_NAME_RE.test(path.posix.basename(file))) return true; // a dated record is evidence
  return config.exempt.some((g) => globToRegExp(g).test(file));
}

/** Occurrences in `text`, not counting lines that carry `retired-ok`. */
function countMentions(text, config) {
  const re = new RegExp(config.regex, `${config.flags || ''}g`);
  let n = 0;
  for (const line of text.split('\n')) {
    if (/retired-ok/i.test(line)) continue;
    const m = line.match(re);
    if (m) n += m.length;
  }
  return n;
}

function git(args, input, cwd = REPO) {
  return execFileSync('git', args, { cwd, maxBuffer: 1 << 28, input, stdio: ['pipe', 'pipe', 'ignore'] });
}

function trackedFiles() {
  return git(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
}

function isText(buf) {
  return !buf.subarray(0, 8000).includes(0);
}

/** { file: count } for every non-exempt tracked text file with at least one mention. */
function measure(files = trackedFiles(), config = loadConfig()) {
  const counts = {};
  for (const f of files) {
    if (isExempt(f, config)) continue;
    let buf;
    try { buf = fs.readFileSync(path.join(REPO, f)); } catch { continue; } // error-ok: a deleted tracked file has no mentions
    if (!isText(buf)) continue;
    const n = countMentions(buf.toString('utf8'), config);
    if (n > 0) counts[f] = n;
  }
  return counts;
}

/** Violations: a file whose count on HEAD is higher than at the base (a new file counts from zero). */
function compare(current, base, renames = {}) {
  const bad = [];
  for (const [f, n] of Object.entries(current)) {
    const was = base[renames[f] || f] || 0;
    if (n > was) bad.push({ file: f, was, now: n });
  }
  return bad;
}

/** { file: count } as the tree stood at `rev`, read in one `git cat-file --batch` process. */
function measureAt(rev, config = loadConfig()) {
  const candidates = git(['grep', '-I', '-i', '-l', '-z', config.regex, rev, '--']).toString('utf8')
    .split('\0').filter(Boolean).map((l) => l.slice(rev.length + 1)).filter((f) => !isExempt(f, config));
  const out = git(['cat-file', '--batch'], candidates.map((f) => `${rev}:${f}\n`).join(''));
  const counts = {};
  let at = 0;
  for (const f of candidates) {
    const nl = out.indexOf(10, at);
    const [, type, size] = out.subarray(at, nl).toString('utf8').split(' ');
    if (type !== 'blob') { at = nl + 1; continue; }
    const start = nl + 1;
    at = start + Number(size) + 1;
    const n = countMentions(out.subarray(start, start + Number(size)).toString('utf8'), config);
    if (n > 0) counts[f] = n;
  }
  return counts;
}

/** { newPath: oldPath } for files git sees as renamed between `base` and HEAD. */
function renamesSince(base) {
  const parts = git(['diff', '-M', '--name-status', '-z', base, 'HEAD']).toString('utf8').split('\0');
  const map = {};
  for (let i = 0; i < parts.length; i++) {
    if (/^R/.test(parts[i])) { map[parts[i + 2]] = parts[i + 1]; i += 2; } else if (parts[i]) i += 1;
  }
  return map;
}

function defaultBase() {
  return require('../../src/core/diff-base').resolveDiffBase({ projectRoot: REPO });
}

// The runner's own identity for a merge-train batch (Merjax src/lib/workflow-runner.ts `stepGitEnv`:
// GITHUB_EVENT_NAME is the run's event, GITHUB_REF its full ref; run #3301 was merge_group on the
// train's batch ref). Both must hold: a commit's subject or shape is the author's to choose, the
// runner's environment is not.
const TRAIN_REF_RE = /^refs\/(?:gluecron|merjax)-train\//; // retired-ok: the host's train ref keeps its old prefix

function isTrainRun(env = process.env) {
  return env.GITHUB_EVENT_NAME === 'merge_group' && TRAIN_REF_RE.test(env.GITHUB_REF || '');
}

/**
 * `head`'s first parent, on a merge-train batch run only, when `head` is a real merge (exactly two
 * parents) and that parent is newer than `mergeBase`; otherwise null.
 * Why: the train's shared checkout can carry an origin/main one merge or more behind the batch's real
 * base (run #3301, 2026-11-24: origin/main 16e1e12c4, batch base 20f9b5e0a), and every mention main gained
 * in between (#9945's ADR-030) was then charged to this change. The batch's first parent IS main, so the
 * last merge is judged against it. On any other run (a PR, a push) this never engages, whatever the
 * commit says: there the first parent is the author's own commit and would hide the author's mentions.
 */
function mainlineParentBase(mergeBase, { head = 'HEAD', env = process.env, cwd = REPO } = {}) {
  if (!isTrainRun(env)) return null;
  try {
    const parents = git(['rev-list', '--parents', '-n', '1', head], undefined, cwd).toString('utf8').trim().split(/\s+/).slice(1);
    if (parents.length !== 2) return null;
    const [first] = parents;
    if (first === mergeBase) return null;
    git(['merge-base', '--is-ancestor', mergeBase, first], undefined, cwd); // throws when the base is not older than the parent
    return first;
  } catch { return null; } // error-ok: an unreadable head or a base that is not older keeps the resolved base
}

/**
 * The verdict for this checkout: { state: 'checked', bad, base } or { state: 'not_checked', reason }.
 * `resolveBase` is injectable for the controls; the default is the gate's one base resolver.
 * `mainlineParent` is injectable for the controls; the default reads HEAD (see mainlineParentBase).
 */
function judge(resolveBase = defaultBase, mainlineParent = (mb) => mainlineParentBase(mb)) {
  let base = null;
  try { base = resolveBase(); } catch { base = null; } // error-ok: no base is reported as NOT CHECKED below
  if (!base || !base.mergeBase) return { state: 'not_checked', reason: 'no base ref or merge-base is available (shallow clone, or main not fetched)' };
  try {
    const parent = mainlineParent(base.mergeBase);
    const from = parent || base.mergeBase;
    const bad = compare(measure(), measureAt(from), renamesSince(from));
    return { state: 'checked', bad, base: parent ? `HEAD^1 (${parent.slice(0, 9)}; ${base.ref} was older)` : base.ref };
  } catch (err) {
    return { state: 'not_checked', reason: `the base could not be read: ${String(err && err.message).slice(0, 120)}` };
  }
}

function main() {
  const current = measure();
  const total = Object.values(current).reduce((a, b) => a + b, 0);
  process.stdout.write(`${total} mentions in ${Object.keys(current).length} files\n`);
  const v = judge();
  process.stdout.write(v.state === 'checked'
    ? `vs ${v.base}: ${v.bad.length} file(s) gained mentions ${JSON.stringify(v.bad)}\n`
    : `NOT CHECKED: ${v.reason}\n`);
}

if (require.main === module) main();

module.exports = { measure, measureAt, compare, judge, renamesSince, mainlineParentBase, isTrainRun, countMentions, isExempt, loadConfig };
