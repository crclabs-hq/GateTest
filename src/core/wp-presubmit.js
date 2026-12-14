'use strict';

/**
 * WordPress.org pre-submit validator, the self-serve front door (GT-C.20).
 *
 * One definition, imported: every check is `certifyWordPressPlugin`
 * (wp-release-certifier.js). This file only resolves the input (a plugin
 * directory or a .zip), maps the result onto the four honest verdicts and
 * produces the stable JSON shape the CLI prints. It adds no rules.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { certifyWordPressPlugin, collectPluginFiles } = require('./wp-release-certifier');
const { presubmitFindings, GUIDELINES } = require('./wp-presubmit-rules');

// Confirmed published sources for findings owned by the certifier and the AST engine.
const ENGINE_GUIDELINES = {
  'wp-cert:license-gpl-compatibility': GUIDELINES.license,
  'wp-cert:missing-abspath-guard': GUIDELINES.direct,
  'wp-php:xss-echo': GUIDELINES.escape,
};

const PRESUBMIT_SCHEMA = 'gatetest/wp-presubmit/v1';
const EXIT_CODES = { PASSED: 0, ADVISORY: 0, BLOCKED: 1, 'NOT CHECKED': 2 };

function notChecked(target, reason) {
  return {
    schema: PRESUBMIT_SCHEMA, verdict: 'NOT CHECKED', reason, target: String(target || ''),
    headers: null, blocking: [], advisory: [], notChecked: [{ path: String(target || '.'), reason }],
    summary: { phpFiles: 0, blocking: 0, advisory: 0, notChecked: 1 },
  };
}

// Zip-bomb limits. Enforced on the bytes unzip actually produces, not on the sizes the archive declares.
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;
const ZIP_LINE = /^(\S{7,10})\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.*)$/;

/**
 * Parse `unzip -Z` fail closed: every listing line must parse (any creator: Unix 10-char or FAT 7-char
 * permissions) and the parsed count must equal the listing's own "number of entries: N", so a name
 * holding a newline can neither fake nor hide an entry. Returns { entries } or { reason }.
 */
function parseZipListing(stdout) {
  const lines = stdout.split('\n');
  const head = /number of entries: (\d+)\s*$/.exec(lines[1] || '');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  if (!head || end < 3 || !/^\d+ files?, /.test(lines[end - 1])) return { reason: 'zip-unreadable' };
  const entries = [];
  for (const line of lines.slice(2, end - 1)) {
    const m = ZIP_LINE.exec(line);
    if (!m) return { reason: 'zip-unreadable' };
    entries.push(m);
  }
  return entries.length === Number(head[1]) && entries.length > 0 ? { entries } : { reason: 'zip-unreadable' };
}

/** Inspect the central directory: entry count, declared size, traversal and non-regular entries. Returns a reason or null. */
function vetZipListing(zipPath, maxBytes, maxEntries) {
  const list = spawnSync('unzip', ['-Z', zipPath], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (list.error || list.status !== 0) return 'zip-unreadable';
  const parsed = parseZipListing(list.stdout);
  if (parsed.reason) return parsed.reason;
  const { entries } = parsed;
  if (entries.length > maxEntries) return 'zip-too-many-entries';
  let declared = 0;
  for (const [, perms, size, name] of entries) {
    const parts = name.split(/[\\/]/);
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || parts.includes('..')) return 'zip-path-traversal';
    if (perms[0] === '?') return 'zip-entry-attributes-unreadable';
    if (perms[0] !== '-' && perms[0] !== 'd') return 'zip-special-entry-rejected';
    declared += Number(size);
  }
  return declared > maxBytes ? 'zip-too-large-unpacked' : null;
}

/** Decompress to a bounded buffer and discard it: proves the real unpacked size stays under the cap. */
function measureUnpacked(zipPath, maxBytes) {
  const run = spawnSync('unzip', ['-p', zipPath], { timeout: 120000, maxBuffer: maxBytes });
  if (run.error && run.error.code === 'ENOBUFS') return 'zip-too-large-unpacked';
  return run.error || run.status > 1 ? 'zip-unreadable' : null;
}

/** Unpack a zip into a fresh private dir. Returns { dir, cleanup } or { reason }. */
function unpackZip(zipPath, limits = {}) {
  const maxBytes = limits.maxUnpackedBytes || MAX_UNPACKED_BYTES;
  const maxEntries = limits.maxEntries || MAX_ZIP_ENTRIES;
  const probe = spawnSync('unzip', ['-v'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return { reason: 'tool-missing:unzip' };
  const refused = vetZipListing(zipPath, maxBytes, maxEntries) || measureUnpacked(zipPath, maxBytes);
  if (refused) return { reason: refused };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wp-presubmit-'));
  const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* error-ok: temp cleanup */ } };
  const run = spawnSync('unzip', ['-q', '-o', zipPath, '-d', dir], { encoding: 'utf8', timeout: 60000 });
  if (run.error || run.status !== 0) { cleanup(); return { reason: 'zip-unreadable' }; }
  // A wp.org zip holds one top-level plugin folder; descend into it.
  const entries = fs.readdirSync(dir).filter((n) => n !== '__MACOSX');
  const only = entries.length === 1 ? path.join(dir, entries[0]) : dir;
  const root = fs.lstatSync(only).isDirectory() ? only : dir;
  return { dir: root, cleanup, slug: root === dir ? null : path.basename(root) };
}

function toResult(target, cert, extra = []) {
  const pick = (f) => ({ ruleId: f.ruleId, file: f.file, line: f.line, message: f.message, remediation: f.remediation, guideline: f.guideline || ENGINE_GUIDELINES[f.ruleId] || null });
  const reason = cert.verdict === 'NOT CHECKED' ? (cert.reason || 'nothing-checked') : null;
  return {
    schema: PRESUBMIT_SCHEMA, verdict: cert.verdict === 'PASSED' && extra.length ? 'ADVISORY' : cert.verdict, reason, target: String(target),
    headers: cert.headers || null,
    blocking: (cert.blockingFindings || []).map(pick),
    advisory: [...(cert.advisoryFindings || []), ...extra].map(pick),
    notChecked: cert.notChecked || [],
    summary: extra.length ? { ...cert.summary, advisory: cert.summary.advisory + extra.length } : cert.summary,
    inventoryDigest: cert.inventoryDigest || null,
  };
}

/** The plugin slug when it is certain: a directory name that is not a version or branch label, or the zip's one top-level folder. */
function certainSlug(target, zipSlug, isZip) {
  const name = isZip ? zipSlug : path.basename(path.resolve(String(target)));
  if (!name || /-v?\d+(?:\.\d+)+$|^(?:trunk|tags|branches|master|main|src|dist|build|plugin|release)$|-(?:trunk|master|main)$/i.test(name)) return null;
  return name;
}

/** Review-team checks the engine lacks: advisory only, skipped when nothing was read. */
function reviewTeamFindings(target, dir, cert, zipSlug) {
  if (cert.verdict === 'NOT CHECKED') return [];
  const files = collectPluginFiles(dir, {});
  if (!files.ok) return [];
  const slug = certainSlug(target, zipSlug, /\.zip$/i.test(String(target)));
  return presubmitFindings({ root: files.realRoot, slug, phpFiles: files.phpFiles, manifestFiles: files.manifestFiles, version: cert.headers && cert.headers.version, mainFile: cert.headers && cert.headers.mainFile });
}

function runWpPresubmit(target, opts = {}) {
  if (typeof target !== 'string' || !target.trim()) return notChecked('', 'no-target');
  let stat;
  try { stat = fs.lstatSync(target); } catch { return notChecked(target, 'target-unreadable'); }
  if (stat.isSymbolicLink()) return notChecked(target, 'target-symlink-rejected');
  let dir = target; let cleanup = null; let zipSlug = null;
  if (stat.isFile()) {
    if (!/\.zip$/i.test(target)) return notChecked(target, 'unsupported-file-type');
    const unpacked = unpackZip(target, opts);
    if (!unpacked.dir) return notChecked(target, unpacked.reason);
    dir = unpacked.dir; cleanup = unpacked.cleanup; zipSlug = unpacked.slug;
  } else if (!stat.isDirectory()) return notChecked(target, 'target-not-directory-or-zip');
  try {
    const cert = certifyWordPressPlugin(dir, { previousDir: opts.previousDir, ledger: opts.ledger });
    return toResult(target, cert, reviewTeamFindings(target, dir, cert, zipSlug));
  } catch (err) {
    return notChecked(target, `certifier-failed:${err && err.code ? err.code : 'error'}`);
  } finally { if (cleanup) cleanup(); }
}

const USAGE = [
  'Usage: gatetest wp-presubmit <plugin-dir|plugin.zip> [--prev <previous-release-dir>] [--json]',
  'Verdicts: PASSED | ADVISORY | BLOCKED | NOT CHECKED. Exit: 0 PASSED/ADVISORY, 1 BLOCKED, 2 NOT CHECKED.',
  '',
].join('\n');

function renderText(res) {
  const lines = [`WordPress.org pre-submit: ${res.verdict}${res.reason ? ` (${res.reason})` : ''}`];
  for (const [label, list] of [['BLOCKED', res.blocking], ['ADVISORY', res.advisory]]) {
    for (const f of list) {
      lines.push(`  ${label} ${f.ruleId} ${f.file}:${f.line} ${f.message}`);
      if (f.guideline) lines.push(`    Guideline: ${f.guideline}`);
      if (f.remediation) lines.push(`    Fix: ${f.remediation}`);
    }
  }
  for (const n of res.notChecked) lines.push(`  NOT CHECKED ${n.path}: ${n.reason}`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const args = Array.isArray(argv) ? argv : [];
  let json = false; let prev; let target;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--help' || a === '-h') { process.stdout.write(USAGE); return 0; }
    if (a === '--json') json = true;
    else if (a === '--prev') { prev = args[++i]; if (!prev) { process.stderr.write(`Error: --prev needs a value\n${USAGE}`); return 2; } }
    else if (a.startsWith('--') || target) { process.stderr.write(`Error: unexpected argument "${a}"\n${USAGE}`); return 2; }
    else target = a;
  }
  if (!target) { process.stderr.write(USAGE); return 2; }
  const res = runWpPresubmit(target, { previousDir: prev });
  process.stdout.write(json ? `${JSON.stringify(res, null, 2)}\n` : renderText(res));
  return EXIT_CODES[res.verdict];
}

module.exports = { parseZipListing, vetZipListing, PRESUBMIT_SCHEMA, MAX_UNPACKED_BYTES, MAX_ZIP_ENTRIES, EXIT_CODES, runWpPresubmit, main };
