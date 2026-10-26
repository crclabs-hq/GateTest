#!/usr/bin/env node
'use strict';

/**
 * Doc impact: a living doc changes with the code it covers.
 *
 *   node scripts/ops/doc-impact.js --base origin/main
 *   exit 0 ok (or "not checked", printed loudly), 1 a covered doc is missing, 2 bad usage
 *
 * docs/LIVING-DOCS.json lists each living doc and the globs of code it
 * describes. A change that touches a covered file must also touch the doc, or
 * some commit in the range must carry
 *
 *     Docs-Reviewed: <doc path> - <reason>
 *
 * naming that doc with a non-empty reason (a reviewed "nothing to say" is a
 * legitimate answer; a silent skip is not). Craig, 2026-10-26, decision D-7:
 * doc hygiene is a hard gate plus a session-end hook, not a habit.
 *
 * Three states, never a silent pass (Doctrine #1): ok, missing, not checked.
 * The globs are matched by path segment (Doctrine #5): `scripts/deploy/**`
 * does not match `scripts/deploy-tools/x`. Node builtins only.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const LIVING_DOCS_REL = 'docs/LIVING-DOCS.json';
const TRAILER_RE = /^Docs-Reviewed:[ \t]*(\S+)[ \t]+(?:-|–|—)[ \t]+(\S.*?)[ \t]*$/;

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

/** One path segment against one glob segment (`*` and `?` stay inside a segment). */
function segmentMatches(patternSeg, seg) {
  if (!/[*?]/.test(patternSeg)) return patternSeg === seg;
  const src = patternSeg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${src}$`).test(seg);
}

/** `**` is zero or more whole segments; everything else is one segment. */
function matchSegments(pat, segs, pi = 0, si = 0) {
  if (pi === pat.length) return si === segs.length;
  if (pat[pi] === '**') {
    for (let k = si; k <= segs.length; k++) if (matchSegments(pat, segs, pi + 1, k)) return true;
    return false;
  }
  if (si === segs.length || !segmentMatches(pat[pi], segs[si])) return false;
  return matchSegments(pat, segs, pi + 1, si + 1);
}

function globMatches(glob, file) {
  // A trailing `/` names a directory: `dir/` means `dir/**`, never the bare file `dir`.
  const g = norm(glob);
  const pat = (/\/$/.test(g) ? `${g.replace(/\/+$/, '')}/**` : g).split('/');
  return matchSegments(pat, norm(file).split('/'));
}

/** Docs-Reviewed trailers out of raw commit text: [{ doc, reason }]. Empty reasons are not trailers. */
function parseTrailers(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = TRAILER_RE.exec(line);
    if (m) out.push({ doc: norm(m[1]), reason: m[2] });
  }
  return out;
}

/**
 * @param {{changedFiles: string[], livingDocs: {path: string, covers: string[]}[], trailers?: (string|{doc: string, reason: string})[]}} input
 *   trailers: raw "Docs-Reviewed: doc - reason" lines, or already-parsed objects
 * @returns {{ok: boolean, missing: {doc: string, because: string[]}[]}}
 */
function checkDocImpact({ changedFiles, livingDocs, trailers = [] }) {
  const changed = [...new Set((changedFiles || []).map(norm))];
  const reviewed = new Set(
    trailers
      .flatMap((t) => (typeof t === 'string' ? parseTrailers(t) : [{ doc: norm(t.doc || ''), reason: String(t.reason || '').trim() }]))
      .filter((t) => t.doc && t.reason)
      .map((t) => t.doc),
  );
  const missing = [];
  for (const doc of livingDocs || []) {
    const docPath = norm(doc.path);
    if (changed.includes(docPath) || reviewed.has(docPath)) continue;
    const because = changed.filter((f) => (doc.covers || []).some((g) => globMatches(g, f)));
    if (because.length) missing.push({ doc: docPath, because });
  }
  return { ok: missing.length === 0, missing };
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

/** The merge-base of `base` and HEAD, or null when it cannot be resolved. */
function mergeBase(base, cwd = ROOT) {
  try { return git(['merge-base', base, 'HEAD'], cwd).trim() || null; } catch { return null; } // error-ok — reported as "not checked" by the caller
}

/**
 * Files changed since the merge-base: committed (`mb...HEAD`) and, with
 * `workingTree`, uncommitted and untracked too (the session-end hook judges
 * the tree as it stands; CI judges the commits).
 */
function changedFilesSince(mb, { cwd = ROOT, workingTree = false } = {}) {
  if (!workingTree) return lines(git(['diff', '--name-only', '--no-renames', `${mb}...HEAD`], cwd));
  const tracked = lines(git(['diff', '--name-only', '--no-renames', mb], cwd));
  const untracked = lines(git(['ls-files', '--others', '--exclude-standard'], cwd));
  return [...new Set([...tracked, ...untracked])];
}

function readLivingDocs(cwd = ROOT) {
  const data = JSON.parse(fs.readFileSync(path.join(cwd, LIVING_DOCS_REL), 'utf8'));
  if (!data || !Array.isArray(data.docs)) throw new Error(`${LIVING_DOCS_REL} has no "docs" array`);
  return data.docs;
}

/**
 * The whole check against a git range.
 * @returns {{state: 'ok'|'missing'|'not_checked', missing: object[], reason?: string, files?: string[]}}
 */
function runDocImpact({ base, cwd = ROOT, workingTree = false }) {
  const mb = mergeBase(base, cwd);
  if (!mb) return { state: 'not_checked', missing: [], reason: `no merge-base between ${base} and HEAD (fetch ${base}, or the checkout is too shallow)` };
  let livingDocs;
  try { livingDocs = readLivingDocs(cwd); } catch (err) {
    return { state: 'not_checked', missing: [], reason: `${LIVING_DOCS_REL} unreadable: ${err.message}` };
  }
  let files;
  let trailers;
  try {
    files = changedFilesSince(mb, { cwd, workingTree });
    trailers = parseTrailers(git(['log', `${base}..HEAD`, '--format=%B'], cwd));
  } catch (err) {
    return { state: 'not_checked', missing: [], reason: `git could not list the change: ${err.message.split('\n')[0]}` };
  }
  const res = checkDocImpact({ changedFiles: files, livingDocs, trailers });
  return { state: res.ok ? 'ok' : 'missing', missing: res.missing, files };
}

/** Printable lines for a result; `missing` ones name the doc, the files and the way out. */
function describe(result, base) {
  if (result.state === 'not_checked') return [`NOT CHECKED: doc-impact against ${base}: ${result.reason}`];
  if (result.state === 'ok') return [`doc-impact: ok (${(result.files || []).length} changed file(s) against ${base})`];
  return result.missing.flatMap((m) => [
    `doc-impact: ${m.doc} covers code that changed but the doc did not:`,
    ...m.because.map((f) => `    ${f}`),
    `    update ${m.doc}, or add a commit trailer: Docs-Reviewed: ${m.doc} - <why it needs no change>`,
  ]);
}

function main(argv) {
  const at = argv.indexOf('--base');
  const base = at >= 0 ? argv[at + 1] : undefined;
  if (!base || base.startsWith('-')) {
    process.stderr.write('usage: node scripts/ops/doc-impact.js --base <ref>\n');
    return 2;
  }
  const result = runDocImpact({ base, cwd: process.cwd() });
  process.stdout.write(`${describe(result, base).join('\n')}\n`);
  return result.state === 'missing' ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  LIVING_DOCS_REL, globMatches, parseTrailers, checkDocImpact, mergeBase, changedFilesSince,
  readLivingDocs, runDocImpact, describe, main,
};
