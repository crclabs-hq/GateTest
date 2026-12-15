#!/usr/bin/env node
/**
 * M1.4 Website De-Bloat Auditor & Downward-Only LOC Ratchet.
 * Deterministically inventories `website/` LOC by domain/route group,
 * flags safe subtraction candidates outside zero-touch zones
 * (`app/legal/`, `app/pricing/`, `*.css`), and enforces `--max-loc`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { isExcludedDirAt } = require('../src/core/walk-excludes');

const COUNTED_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.css', '.scss', '.sass', '.less', '.sql', '.md', '.mdx', '.html',
]);
const EPHEMERAL_WEBSITE_DIRS = new Set(['.pw', 'playwright-report', 'test-results', '.next-staging', '.next-prev']);
const GENERATED_SHIM_FILES = new Set(['next-env.d.ts']);
const STYLE_EXTS = new Set(['.css', '.scss', '.sass', '.less']);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LARGE_FILE_LINES = 500;
const TOP_LARGEST_LIMIT = 15;
export const WEBSITE_LOC_RATCHET_MAX = 196680;
const cmpCodepoints = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

function countLines(text) {
  if (!text) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? lines - 1 : lines;
}

function classifyDomain(relPath) {
  if (relPath.startsWith('app/admin/')) return 'app/admin';
  if (relPath.startsWith('app/api/')) return 'app/api';
  if (relPath.startsWith('app/lib/')) return 'app/lib';
  if (relPath.startsWith('app/components/') || relPath.startsWith('components/')) return 'components';
  if (relPath.startsWith('app/')) return 'app/public';
  return 'other';
}

function isZeroTouchPath(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (STYLE_EXTS.has(ext)) return true;
  if (relPath.startsWith('app/legal/') || relPath.startsWith('legal/')) return true;
  if (relPath.startsWith('app/pricing/') || relPath.startsWith('pricing/')) return true;
  return path.basename(relPath).toLowerCase().startsWith('tailwind.config.');
}

function classifySubtractionReasons(relPath, lines, largeFileLines) {
  const reasons = [];
  const segs = relPath.split('/');
  const base = segs[segs.length - 1].toLowerCase();
  if (relPath.startsWith('app/admin/legacy/') || segs.includes('legacy')) reasons.push('legacy-route');
  if (relPath.startsWith('app/admin/hn-launch/') || segs.includes('hn-launch')) reasons.push('experimental-route');
  if (base.includes('.draft.') || base.includes('.bak.') || base.endsWith('.draft') || base.endsWith('.bak')) {
    reasons.push('draft-or-backup');
  }
  if (lines > largeFileLines) reasons.push(`oversized-file(>${largeFileLines})`);
  return reasons;
}

function resolveContainedRealpath(fullPath, rootReal, relPath, notChecked) {
  let realPath;
  try {
    realPath = fs.realpathSync(fullPath);
  } catch (err) {
    notChecked.push({ path: relPath, reason: `realpath failed: ${err.code || err.message}` });
    return null;
  }
  if (realPath !== rootReal && !realPath.startsWith(rootReal + path.sep)) {
    notChecked.push({ path: relPath, reason: 'path escapes target root' });
    return null;
  }
  return realPath;
}

function readContainedFile(fullPath, rootReal, relPath, notChecked) {
  if (!resolveContainedRealpath(fullPath, rootReal, relPath, notChecked)) return null;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, openFlags);
  } catch (err) {
    const reason = err.code === 'ELOOP' ? 'symlink refused (O_NOFOLLOW)' : `open failed: ${err.code || err.message}`;
    notChecked.push({ path: relPath, reason });
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      notChecked.push({ path: relPath, reason: 'not a regular file' });
      return null;
    }
    if (st.size > MAX_FILE_BYTES) {
      notChecked.push({ path: relPath, reason: `exceeds max file size (${st.size} bytes)` });
      return null;
    }
    const buf = fs.readFileSync(fd);
    if (buf.includes(0)) {
      notChecked.push({ path: relPath, reason: 'binary content skipped' });
      return null;
    }
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function emptyNotChecked(targetDir, maxLoc, notChecked) {
  return {
    schemaVersion: 1, verdict: 'NOT CHECKED', exitCode: 2, targetDir, maxLoc,
    totalFiles: 0, totalLines: 0, protectedZeroTouchCount: 0,
    byDomain: {}, largestFiles: [], subtractionCandidates: [], notChecked,
  };
}

export function auditWebsiteBloat(websiteDir, opts = {}) {
  const targetDir = path.resolve(websiteDir || path.join(REPO_ROOT, 'website'));
  const maxLoc = opts.maxLoc !== undefined && opts.maxLoc !== null ? opts.maxLoc : null;
  const largeFileLines = Number.isInteger(opts.largeFileLines) && opts.largeFileLines > 0
    ? opts.largeFileLines : DEFAULT_LARGE_FILE_LINES;
  const notChecked = [];

  let rootStat;
  try {
    rootStat = fs.lstatSync(targetDir);
  } catch (err) {
    notChecked.push({ path: '.', reason: `target directory unavailable: ${err.code || err.message}` });
    return emptyNotChecked(targetDir, maxLoc, notChecked);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    const reason = rootStat.isSymbolicLink() ? 'target directory symlink refused' : 'target path is not a directory';
    notChecked.push({ path: '.', reason });
    return emptyNotChecked(targetDir, maxLoc, notChecked);
  }

  const rootReal = fs.realpathSync(targetDir);
  const domainMap = new Map();
  const allFiles = [];
  const subtractionCandidates = [];
  let totalFiles = 0;
  let totalLines = 0;
  let protectedZeroTouchCount = 0;

  const walk = (curDir, ancestors) => {
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${err.code || err.message}` });
      return;
    }
    entries.sort((a, b) => cmpCodepoints(a.name, b.name));
    for (const ent of entries) {
      const segs = [...ancestors, ent.name];
      const relPath = segs.join('/');
      const fullPath = path.join(curDir, ent.name);
      if (ent.isSymbolicLink()) {
        notChecked.push({ path: relPath, reason: 'symlink refused' });
        continue;
      }
      if (ent.isDirectory()) {
        if (isExcludedDirAt(ancestors, ent.name) || EPHEMERAL_WEBSITE_DIRS.has(ent.name)) continue;
        const dirReal = resolveContainedRealpath(fullPath, rootReal, relPath, notChecked);
        if (dirReal) walk(dirReal, segs);
        continue;
      }
      if (!ent.isFile()) {
        notChecked.push({ path: relPath, reason: 'non-regular entry skipped' });
        continue;
      }
      if (GENERATED_SHIM_FILES.has(ent.name) || !COUNTED_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
      const text = readContainedFile(fullPath, rootReal, relPath, notChecked);
      if (text === null) continue;
      const lines = countLines(text);
      const domain = classifyDomain(relPath);
      const zeroTouch = isZeroTouchPath(relPath);
      totalFiles += 1;
      totalLines += lines;
      const bucket = domainMap.get(domain) || { files: 0, lines: 0 };
      bucket.files += 1;
      bucket.lines += lines;
      domainMap.set(domain, bucket);
      allFiles.push({ path: relPath, domain, lines, protected: zeroTouch });
      if (zeroTouch) {
        protectedZeroTouchCount += 1;
      } else {
        const reasons = classifySubtractionReasons(relPath, lines, largeFileLines);
        if (reasons.length > 0) subtractionCandidates.push({ path: relPath, domain, lines, reasons });
      }
    }
  };

  walk(rootReal, []);

  const byDomain = {};
  for (const key of [...domainMap.keys()].sort(cmpCodepoints)) byDomain[key] = domainMap.get(key);
  const largestFiles = [...allFiles]
    .sort((a, b) => (b.lines - a.lines) || cmpCodepoints(a.path, b.path))
    .slice(0, TOP_LARGEST_LIMIT);
  subtractionCandidates.sort((a, b) => (b.lines - a.lines) || cmpCodepoints(a.path, b.path));

  let verdict = 'PASSED';
  let exitCode = 0;
  if (totalFiles === 0) {
    verdict = 'NOT CHECKED';
    exitCode = 2;
  } else if (maxLoc !== null && totalLines > maxLoc) {
    verdict = 'BLOCKED';
    exitCode = 1;
  }
  return {
    schemaVersion: 1, verdict, exitCode, targetDir: rootReal, maxLoc,
    totalFiles, totalLines, protectedZeroTouchCount, byDomain,
    largestFiles, subtractionCandidates, notChecked,
  };
}

export function renderBloatMarkdown(report) {
  const out = [
    '# Website De-Bloat Audit Report', '',
    `- **Verdict:** ${report.verdict}`,
    `- **Total Files:** ${report.totalFiles}`,
    `- **Total Lines:** ${report.totalLines}${report.maxLoc !== null ? ` (ratchet max: ${report.maxLoc})` : ''}`,
    `- **Protected Zero-Touch Files:** ${report.protectedZeroTouchCount}`,
    `- **Subtraction Candidates:** ${report.subtractionCandidates.length}`,
    `- **Not Checked:** ${report.notChecked.length}`, '',
    '## LOC by Domain', '', '| Domain | Files | Lines |', '| --- | ---: | ---: |',
  ];
  for (const [domain, s] of Object.entries(report.byDomain)) out.push(`| ${domain} | ${s.files} | ${s.lines} |`);
  if (report.largestFiles.length > 0) {
    out.push('', '## Largest Files (Top 15)', '', '| File | Domain | Lines | Protected |', '| --- | --- | ---: | --- |');
    for (const f of report.largestFiles) out.push(`| \`${f.path}\` | ${f.domain} | ${f.lines} | ${f.protected ? 'yes' : 'no'} |`);
  }
  if (report.subtractionCandidates.length > 0) {
    out.push('', '## Safe Subtraction Candidates', '', '| File | Domain | Lines | Reasons |', '| --- | --- | ---: | --- |');
    for (const c of report.subtractionCandidates) out.push(`| \`${c.path}\` | ${c.domain} | ${c.lines} | ${c.reasons.join(', ')} |`);
  }
  if (report.notChecked.length > 0) {
    out.push('', '## Not Checked', '');
    for (const item of report.notChecked) out.push(`- \`${item.path}\`: ${item.reason}`);
  }
  return `${out.join('\n')}\n`;
}

function parseCliArgs(argv) {
  const opts = { dir: path.join(REPO_ROOT, 'website'), maxLoc: null, out: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--dir' && i + 1 < argv.length) opts.dir = argv[++i];
    else if (arg.startsWith('--dir=')) opts.dir = arg.slice(6);
    else if (arg === '--out' && i + 1 < argv.length) opts.out = argv[++i];
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg === '--max-loc' || arg.startsWith('--max-loc=')) {
      const raw = arg === '--max-loc' ? argv[++i] : arg.slice(10);
      if (!raw || !/^\d+$/.test(raw)) throw new Error(`Invalid --max-loc value: ${raw || '(missing)'}`);
      opts.maxLoc = parseInt(raw, 10);
    } else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return opts;
}

function resolveRealOrAbs(filePath) {
  const abs = path.resolve(filePath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

const invokedPath = process.argv[1] ? resolveRealOrAbs(process.argv[1]) : null;
const selfPath = resolveRealOrAbs(fileURLToPath(import.meta.url));
if (invokedPath && invokedPath === selfPath) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const report = auditWebsiteBloat(cliOpts.dir, { maxLoc: cliOpts.maxLoc });
    if (cliOpts.out) {
      const outPath = path.resolve(cliOpts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    process.stdout.write(cliOpts.json ? `${JSON.stringify(report, null, 2)}\n` : renderBloatMarkdown(report));
    process.exitCode = report.exitCode;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
}
