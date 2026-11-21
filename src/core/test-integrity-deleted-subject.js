'use strict';
/**
 * assertion-removed, one more way a removal is settled: the assertion's SUBJECT was a file this same diff
 * deletes outright (a test that survives, its assertion about a file that no longer exists). Evidence is the
 * finding's own, read from the diff, never a path or a name carve-out:
 *   (a) the file is deleted, not renamed, emptied or moved: no file this diff adds repeats half of its lines;
 *   (b) the assertion's first argument (or the binding it reads from) reaches that file: a path literal that
 *       resolves to it (import-graph `resolveImport` from the test's directory, or whole trailing path
 *       segments), or a binding imported from it whose import line is removed in the same file;
 *   (c) nothing that remains defines what was asserted: a symbol the deleted file DEFINES and the assertion
 *       names must be defined nowhere else (added lines, and the tree: unreadable = not checked = fires).
 * An assertion that a file EXISTS is never settled by deleting it: that is how a tripwire is removed.
 * JS and TS only (the assertion's parts are read by test-integrity-ownership.js); every other language fires.
 */
const path = require('path');
const { resolveImport } = require('./import-graph');
const { tokensOf } = require('./test-integrity-lang');

const ROOT = path.resolve('/__tree__');
const abs = (rel) => path.resolve(ROOT, rel);
const EXISTENCE_RE = /exist|\bstat(?:Sync)?\b|\baccess(?:Sync)?\b|\bisFile\b|\bpathExists\b|\bglob(?:Sync)?\b|\breaddir(?:Sync)?\b/i;
const QUOTED_RE = /(["'`])((?:(?!\1)[^\\\n]|\\.)*)\1/g;
const REGEX_ARG_RE = /^\/((?:[^/\\\n]|\\.)+)\/[a-z]*$/;
const BIND_RE = /(?:^|\s)(?:(?:const|let|var)\s+(.+?)\s*=\s*(?:await\s+)?require\(\s*['"]([^'"]+)['"]\s*\)|import\s+(.+?)\s+from\s+['"]([^'"]+)['"])/;
const DEFINE_RE = /(?:\bfunction\*?\s+|\bclass\s+|\b(?:const|let|var)\s+|\bexports\.)([A-Za-z_$][\w$]*)/g;
const JOIN_RE = /\bpath\s*\.\s*(?:join|resolve)\s*\(([^()]*)\)/g;
const MIN_TERM = 4;
const MOVED_SHARE = 0.5;

const keyOf = (s) => s.trim();
const lineSet = (p, sign) => new Set(p.raw.filter((_, i) => p.sign[i] === sign).map(keyOf).filter(Boolean));

/** Is `tok` (a path string) F by whole trailing segments, extension and index resolution included? Never a substring. */
function tailMatches(tok, file) {
  const t = tok.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.' && s !== '..');
  const f = file.split('/');
  if (t.length < 2 || t.length > f.length) return false;
  const base = f[f.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  const last = t[t.length - 1];
  const tail = f.slice(f.length - t.length);
  const head = t.slice(0, -1);
  const lastOk = last === f[f.length - 1] || last === base;
  if (lastOk) return head.every((s, k) => s === tail[k]);
  if (base !== 'index' || f.length < t.length + 1) return false;
  return t.every((s, k) => s === f[f.length - 1 - t.length + k]);
}

/** Does the path string `tok`, written in `testFile`, name `file`? */
function reaches(tok, file, testFile) {
  const from = abs(path.posix.dirname(testFile));
  return resolveImport(from, tok, new Set([abs(file)])) === abs(file) || tailMatches(tok, file);
}

const literalsOf = (text) => [...text.matchAll(QUOTED_RE)].map((m) => m[2]);

/** The text a subject reads from: its own line, plus the declaration of the identifier it starts with (same hunk). */
function subjectText(p, i, subject) {
  const id = /^[A-Za-z_$][\w$]*/.exec(subject.replace(/^await/, ''));
  if (!id) return subject;
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${id[0].replace(/\$/g, '\\$')}\\s*=([^\\n]*)`);
  for (let k = i - 1; k >= 0; k -= 1) {
    const m = p.sign[k] !== '+' ? decl.exec(p.raw[k]) : null;
    if (m) return `${subject} ${m[1]}`;
  }
  return subject;
}

/** Names bound by a require/import the same file REMOVES in this diff, with the specifier they came from. */
function removedBindings(group) {
  const out = [];
  for (const q of group) q.sign.forEach((s, k) => {
    const m = s === '-' ? BIND_RE.exec(q.raw[k]) : null;
    if (m) out.push({ names: tokensOf(m[1] || m[3]), spec: m[2] || m[4] });
  });
  return out;
}
const addedNames = (group) => new Set(group.flatMap((q) => q.raw.filter((_, k) => q.sign[k] === '+' && BIND_RE.test(q.raw[k])).flatMap((l) => tokensOf(l))));

/** What F defines (function, class, const, export names): the symbols a "still defined elsewhere" check is about. */
function definedBy(p) {
  const names = new Set();
  for (const line of p.raw) {
    for (const m of line.matchAll(DEFINE_RE)) names.add(m[1]);
    if (/module\.exports|\bexport\s*\{/.test(line)) tokensOf(line).forEach((t) => names.add(t));
  }
  return names;
}

/** Content terms the assertion names: identifiers in its first matcher argument (a regex or a string), never the message. */
function termsOf(arg) {
  const first = arg.split(',')[0];
  const body = REGEX_ARG_RE.exec(first)?.[1] ?? (QUOTED_RE.test(first) ? literalsOf(first)[0] : '');
  QUOTED_RE.lastIndex = 0;
  return (body || '').match(/[A-Za-z_$][\w$]*/g)?.filter((t) => t.length >= MIN_TERM) ?? [];
}

/** F was deleted for real: no file this diff adds repeats at least half of its lines. */
function reallyDeleted(prepared, f) {
  const mine = lineSet(f, '-');
  if (!mine.size) return false;
  return !prepared.some((q) => q !== f && q.file !== f.file && !q.sign.includes('-') && !q.sign.includes(' ')
    && [...lineSet(q, '+')].filter((l) => mine.has(l)).length >= mine.size * MOVED_SHARE);
}

/** Is `name` defined or used by code this diff adds outside the test, or by the tree? true / false / null (tree unreadable). */
function livesElsewhere(out, prepared, f, name) {
  const added = prepared.some((q) => q.file !== f.file && !q.testLike && q.sign.some((s, k) => s === '+' && tokensOf(q.raw[k]).includes(name)));
  if (added) return true;
  return out.treeHas ? out.treeHas(name) : null;
}

/** 'deleted' when the removed assertion p[i] was about a file this diff deletes; 'not-checked' when only the tree could not say; else 'none'. */
function subjectDeleted(out, prepared, p, i, parts) {
  const got = parts(p, i);
  if (!got || !p.lang || EXISTENCE_RE.test(p.raw[i])) return 'none';
  const group = prepared.filter((q) => q.file === p.file);
  const text = subjectText(p, i, got.subject);
  const lits = literalsOf(text);
  const joined = [...text.matchAll(JOIN_RE)].map((m) => literalsOf(m[1]).join('/'));
  const binds = removedBindings(group);
  const redone = addedNames(group);
  const terms = termsOf(got.arg);
  let unread = false;
  for (const f of prepared.filter((q) => q.deletedFile && q.lang === 'js')) {
    const viaPath = [...lits, ...joined].some((t) => reaches(t, f.file, p.file));
    const own = binds.filter((b) => reaches(b.spec, f.file, p.file) && b.names.some((n) => tokensOf(text).includes(n) && !redone.has(n)));
    if ((!viaPath && !own.length) || !reallyDeleted(prepared, f)) continue;
    const defs = definedBy(f);
    const asked = new Set([...own.flatMap((b) => b.names.filter((n) => tokensOf(text).includes(n))), ...terms.filter((t) => defs.has(t)), ...tokensOf(text).filter((t) => viaPath && defs.has(t) && t.length >= MIN_TERM)]);
    if (!asked.size && !terms.length) continue;
    const states = [...asked].map((n) => livesElsewhere(out, prepared, f, n));
    if (states.includes(true)) continue;
    if (states.includes(null)) { unread = true; continue; }
    return 'deleted';
  }
  return unread ? 'not-checked' : 'none';
}

module.exports = { subjectDeleted, tailMatches };
