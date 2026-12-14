'use strict';
/**
 * Answer-Key Harness Stage 2 Dataset Loaders (GT-F.316 / ADR-034):
 * CodeQL MIT query tests, OpenSSF CVE Benchmark, and GHSA/OSV CleanVul filter.
 * Fail-closed: missing/corrupt `.expected`, unpinned SHAs, non-MIT licenses, or
 * malformed/unreadable metadata always return `NOT CHECKED`, never a quiet pass.
 */

const fs = require('fs');
const path = require('path');
const { CLEANVUL_LIMITS } = require('../../src/core/answer-key-stage2');

const SHA40_RE = /^[0-9a-f]{40}$/i;
const CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const MIT_RE = /MIT License|Permission is hereby granted, free of charge/i;
const POS_INT_RE = /^[1-9]\d*$/;
const NON_NEG_INT_RE = /^\d+$/;
const SECTION_HDR_RE = /^#?[A-Za-z_][A-Za-z0-9_-]*$/;
const CWE_RE = /^(?:cwe-)?0*([1-9]\d*)$/i;
const PATH_CWE_RE = /^cwe-0*([1-9]\d*)(?:$|[-_])/i;
const GOOD_RE = /(?:\/\/|#)\s*GOOD\b/;
const CODEQL_LANG = Object.freeze({ '.js': 'javascript', '.ts': 'typescript', '.py': 'python', '.go': 'go', '.java': 'java' });
const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.java', '.rb', '.php', '.cs', '.rs', '.c', '.cc', '.cpp', '.h', '.hpp', '.kt', '.scala', '.swift']);
const MANIFEST_NAMES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'setup.py', 'setup.cfg', 'pyproject.toml', 'pipfile', 'pipfile.lock', 'poetry.lock', 'uv.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'go.mod', 'go.sum', 'cargo.toml', 'cargo.lock', 'composer.json', 'composer.lock', 'gemfile', 'gemfile.lock', 'packages.lock.json', 'flake.lock', 'version']);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.csv', '.snap']);
const DOC_DIRS = new Set(['doc', 'docs', 'test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', '__mocks__']);
const DOC_BASES = new Set(['readme', 'changelog', 'license', 'contributing', 'security']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const isHttpUrl = (u) => typeof u === 'string' && (u.startsWith('https://') || u.startsWith('http://')) && u.length > 10 && !/\s/.test(u);
const readTextSafe = (p) => { try { return { ok: true, text: fs.readFileSync(p, 'utf8') }; } catch (e) { return { ok: false, code: e && e.code, error: e && e.message ? e.message : String(e) }; } };
const readDirSafe = (p) => { try { return { ok: true, entries: fs.readdirSync(p, { withFileTypes: true }) }; } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; } };

function normalizeCwe(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return String(raw);
  const m = CWE_RE.exec(String(raw || '').trim());
  return m ? m[1] : null;
}
function extractCwes(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const raw = [];
  for (const k of ['cwe', 'cwes', 'CWEs', 'cwe_ids']) {
    if (Array.isArray(obj[k])) raw.push(...obj[k]);
    else if (obj[k] !== undefined && obj[k] !== null) raw.push(obj[k]);
  }
  if (obj.database_specific && Array.isArray(obj.database_specific.cwe_ids)) raw.push(...obj.database_specific.cwe_ids);
  return [...new Set(raw.map(normalizeCwe).filter(Boolean))].sort((a, b) => Number(a) - Number(b));
}
function verifyMitLicense(rootDir, opts = {}) {
  if (opts.license !== undefined && String(opts.license).trim().toUpperCase() !== 'MIT') return { ok: false, reason: `MIT license required, got "${opts.license}"` };
  if (typeof opts.licenseText === 'string') return MIT_RE.test(opts.licenseText) ? { ok: true } : { ok: false, reason: 'license text does not match MIT' };
  const base = opts.licenseDir || rootDir;
  let r = readTextSafe(path.join(base, 'LICENSE'));
  if (!r.ok && r.code === 'ENOENT') r = readTextSafe(path.join(base, 'LICENSE.md'));
  if (!r.ok) return { ok: false, reason: `missing LICENSE file (MIT required): ${r.error}` };
  return MIT_RE.test(r.text) ? { ok: true } : { ok: false, reason: 'LICENSE file does not contain MIT license text' };
}
function walkDirs(rootDir, maxDepth = 10) {
  const dirs = []; const stack = [{ abs: rootDir, rel: '', depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop();
    const rd = readDirSafe(cur.abs);
    if (!rd.ok) { if (cur.depth === 0) return { ok: false, error: rd.error, dirs: [] }; continue; }
    const files = []; const subdirs = [];
    for (const ent of rd.entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && !SKIP_DIRS.has(ent.name) && cur.depth < maxDepth) subdirs.push(ent.name);
      else if (ent.isFile()) files.push(ent.name);
    }
    files.sort(); subdirs.sort().reverse();
    dirs.push({ abs: cur.abs, rel: cur.rel, files });
    for (const n of subdirs) stack.push({ abs: path.join(cur.abs, n), rel: cur.rel ? `${cur.rel}/${n}` : n, depth: cur.depth + 1 });
  }
  return { ok: true, dirs };
}

function parseCodeqlExpected(text) {
  const rawLines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length === 0) return { ok: true, hits: [], errors: [] };
  const hasSelect = rawLines.includes('#select');
  let inSection = !hasSelect;
  const hits = []; const seen = new Set(); const errors = [];
  for (const line of rawLines) {
    if (!line.startsWith('|')) {
      if (!SECTION_HDR_RE.test(line)) errors.push(`malformed non-table line in .expected: "${line.slice(0, 60)}"`);
      else if (hasSelect) inSection = line === '#select';
      continue;
    }
    if (!inSection) continue;
    const cell = line.split('|').map((c) => c.trim()).find(Boolean) || '';
    const parts = cell.split(':');
    const rawFile = (parts[0] || '').trim();
    const filePart = normPath(rawFile);
    if (!rawFile || rawFile.startsWith('/') || rawFile.startsWith('\\') || filePart.split('/').includes('..')) { errors.push(`unsafe file path in .expected: "${rawFile}"`); continue; }
    const lang = CODEQL_LANG[path.posix.extname(filePart).toLowerCase()];
    if (parts.length < 2 || !lang || !POS_INT_RE.test(parts[1])) { errors.push(`unparseable .expected location: "${cell.slice(0, 60)}"`); continue; }
    const startLine = Number(parts[1]);
    const hasEnd = parts.length >= 4 && parts[3] !== '';
    if (hasEnd && (!POS_INT_RE.test(parts[3]) || Number(parts[3]) < startLine)) { errors.push(`invalid endLine in .expected: "${cell.slice(0, 60)}"`); continue; }
    if ((parts[2] && !NON_NEG_INT_RE.test(parts[2])) || (parts[4] && !NON_NEG_INT_RE.test(parts[4]))) { errors.push(`invalid column in .expected: "${cell.slice(0, 60)}"`); continue; }
    const endLine = hasEnd ? Number(parts[3]) : startLine;
    const key = `${filePart}:${startLine}:${endLine}`;
    if (!seen.has(key)) { seen.add(key); hits.push({ file: filePart, line: startLine, endLine, language: lang }); }
  }
  if (hits.length === 0 && errors.length === 0) errors.push('non-empty .expected produced zero valid alert rows');
  return { ok: errors.length === 0, hits, errors };
}

function loadCodeqlQueryTests(rootDir, opts = {}) {
  const sha = typeof opts.sha === 'string' ? opts.sha.trim() : '';
  const fail = (reason) => ({ status: 'NOT CHECKED', reason, sha: sha || null, license: opts.license || null, cases: [], badCases: [], goodCases: [], pairs: [], unchecked: [] });
  if (!SHA40_RE.test(sha)) return fail('unpinned CodeQL repository: 40-char hex sha required');
  const lic = verifyMitLicense(rootDir, opts);
  if (!lic.ok) return fail(lic.reason);
  const walked = walkDirs(rootDir);
  if (!walked.ok) return fail(`unreadable CodeQL test directory: ${walked.error}`);
  const badCases = []; const goodCases = []; const pairs = []; const unchecked = [];
  const explicitCwe = opts.cwe !== undefined ? normalizeCwe(opts.cwe) : null;
  for (const d of walked.dirs) {
    const codeFiles = d.files.filter((f) => Boolean(CODEQL_LANG[path.extname(f).toLowerCase()]));
    const expectedFiles = d.files.filter((f) => f.endsWith('.expected'));
    if (codeFiles.length === 0) continue;
    const relLabel = d.rel || '.';
    let dirFailed = false;
    const markBad = (file, reason) => { unchecked.push({ dir: relLabel, ...(file ? { file } : {}), status: 'NOT CHECKED', reason }); dirFailed = true; };
    if (expectedFiles.length === 0) { markBad(null, 'missing .expected table file'); continue; }
    const pathCwe = normPath(relLabel).split('/').map((s) => PATH_CWE_RE.exec(s)).find(Boolean);
    const cwe = explicitCwe || (opts.cweMap && normalizeCwe(opts.cweMap[relLabel])) || (pathCwe ? pathCwe[1] : null);
    if (!cwe) { markBad(null, 'missing CWE mapping for CodeQL query test directory'); continue; }
    const fileSet = new Set(d.files); const hits = [];
    for (const ef of expectedFiles) {
      const r = readTextSafe(path.join(d.abs, ef));
      if (!r.ok) { markBad(ef, r.error); continue; }
      const parsed = parseCodeqlExpected(r.text);
      if (!parsed.ok) { markBad(ef, parsed.errors.join('; ')); continue; }
      for (const h of parsed.hits) { if (!fileSet.has(h.file)) markBad(h.file, `referenced file missing in test dir: ${h.file}`); else hits.push(h); }
    }
    if (dirFailed) continue;
    const badRangesByFile = new Map();
    for (const h of hits) { if (!badRangesByFile.has(h.file)) badRangesByFile.set(h.file, []); badRangesByFile.get(h.file).push({ start: h.line, end: h.endLine }); }
    const dirBad = []; const dirGood = [];
    for (const cf of codeFiles) {
      const relFile = d.rel ? normPath(`${d.rel}/${cf}`) : cf;
      const language = CODEQL_LANG[path.extname(cf).toLowerCase()];
      const ranges = badRangesByFile.get(cf);
      const src = readTextSafe(path.join(d.abs, cf));
      if (!src.ok) { markBad(relFile, src.error); continue; }
      const srcLines = src.text.split(/\r?\n/);
      if (!ranges) { dirGood.push({ id: `codeql:${relFile}:clean`, label: 'GOOD', vulnerable: false, file: relFile, line: null, endLine: null, cwe, language }); continue; }
      const oob = ranges.find((r) => r.end > srcLines.length);
      if (oob) { markBad(relFile, `endLine ${oob.end} exceeds file length (${srcLines.length})`); continue; }
      for (const r of ranges) dirBad.push({ id: `codeql:${relFile}:${r.start}`, label: 'BAD', vulnerable: true, file: relFile, line: r.start, endLine: r.end, cwe, language });
      srcLines.forEach((txt, idx) => { const ln = idx + 1; if (GOOD_RE.test(txt) && !ranges.some((r) => ln >= r.start && ln <= r.end)) dirGood.push({ id: `codeql:${relFile}:${ln}`, label: 'GOOD', vulnerable: false, file: relFile, line: ln, endLine: ln, cwe, language }); });
    }
    if (dirFailed) continue;
    badCases.push(...dirBad); goodCases.push(...dirGood);
    if (dirBad.length > 0) {
      const posFile = dirBad[0].file;
      const quiet = dirGood.find((g) => g.line === null && g.file !== posFile);
      if (quiet) pairs.push({ id: `codeql:${relLabel}`, cwe, controls: { positive: { file: posFile, changedRanges: dirBad.filter((b) => b.file === posFile).map((b) => ({ start: b.line, end: b.endLine })) }, quiet: { file: quiet.file } } });
    }
  }
  const cases = [...badCases, ...goodCases];
  const ok = unchecked.length === 0 && cases.length > 0;
  return { status: ok ? 'PASSED' : 'NOT CHECKED', reason: ok ? null : (unchecked[0] ? unchecked[0].reason : 'no CodeQL query test cases found'), sha: sha.toLowerCase(), license: 'MIT', cases, badCases, goodCases, pairs, unchecked };
}

function loadOpenssfCveBenchmark(rootDir, opts = {}) {
  if (opts.sha !== undefined && !SHA40_RE.test(String(opts.sha).trim())) return { status: 'NOT CHECKED', reason: 'unpinned OpenSSF repository: 40-char hex sha required', pairs: [], unchecked: [] };
  if (opts.license !== undefined || opts.requireLicense === true) { const lic = verifyMitLicense(rootDir, opts); if (!lic.ok) return { status: 'NOT CHECKED', reason: lic.reason, pairs: [], unchecked: [] }; }
  const walked = walkDirs(rootDir);
  if (!walked.ok) return { status: 'NOT CHECKED', reason: `unreadable OpenSSF directory: ${walked.error}`, pairs: [], unchecked: [] };
  const pairs = []; const unchecked = [];
  const shaField = (v) => (typeof v === 'string' ? v.trim() : (v && typeof v.commit === 'string' ? v.commit.trim() : ''));
  for (const d of walked.dirs) {
    for (const f of d.files) {
      if (!/^CVE-.+\.json$/i.test(f)) continue;
      const rel = d.rel ? `${d.rel}/${f}` : f; const baseId = f.replace(/\.json$/i, '');
      const raw = readTextSafe(path.join(d.abs, f));
      if (!raw.ok) { unchecked.push({ id: baseId, file: rel, status: 'NOT CHECKED', reasons: [raw.error] }); continue; }
      let doc;
      try { doc = JSON.parse(raw.text); } catch (e) { unchecked.push({ id: baseId, file: rel, status: 'NOT CHECKED', reasons: [`malformed JSON: ${e.message}`] }); continue; }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { unchecked.push({ id: baseId, file: rel, status: 'NOT CHECKED', reasons: ['metadata must be a JSON object'] }); continue; }
      const cve = String(doc.cve || doc.CVE || doc.id || baseId).trim();
      const prePatch = shaField(doc.prePatch); const postPatch = shaField(doc.postPatch);
      const cwes = extractCwes(doc); const repoUrl = String(doc.repoUrl || doc.repository || '').trim();
      const wFile = doc.prePatch && Array.isArray(doc.prePatch.weaknesses) && doc.prePatch.weaknesses[0] && doc.prePatch.weaknesses[0].location ? doc.prePatch.weaknesses[0].location.file : '';
      const language = typeof doc.language === 'string' ? doc.language.trim() : ((wFile && CODEQL_LANG[path.posix.extname(normPath(wFile)).toLowerCase()]) || (typeof opts.defaultLanguage === 'string' ? opts.defaultLanguage.trim() : ''));
      const reasons = [];
      if (!CVE_ID_RE.test(cve)) reasons.push('invalid CVE identifier');
      if (!SHA40_RE.test(prePatch)) reasons.push('missing or invalid prePatch commit SHA');
      if (!SHA40_RE.test(postPatch)) reasons.push('missing or invalid postPatch commit SHA');
      if (SHA40_RE.test(prePatch) && prePatch.toLowerCase() === postPatch.toLowerCase()) reasons.push('prePatch and postPatch SHAs must be distinct');
      if (cwes.length === 0) reasons.push('missing or invalid CWE');
      if (!isHttpUrl(repoUrl)) reasons.push('missing or invalid repoUrl');
      if (!language) reasons.push('missing language');
      if (reasons.length > 0) { unchecked.push({ id: cve || baseId, file: rel, status: 'NOT CHECKED', reasons }); continue; }
      pairs.push({ id: cve.toUpperCase(), cve: cve.toUpperCase(), prePatch: prePatch.toLowerCase(), postPatch: postPatch.toLowerCase(), preFixSha: prePatch.toLowerCase(), fixSha: postPatch.toLowerCase(), cwe: cwes[0], cwes, language: language.toLowerCase(), repoUrl, sourceFile: rel });
    }
  }
  const ok = pairs.length > 0 && unchecked.length === 0;
  return { status: ok ? 'PASSED' : 'NOT CHECKED', reason: ok ? null : (unchecked.length > 0 ? `${unchecked.length} CVE metadata file(s) failed validation: ${unchecked[0].reasons.join('; ')}` : 'no CVE-*.json metadata files found'), pairs, unchecked };
}
function isManifestFile(filePath) {
  const base = path.posix.basename(normPath(filePath)).toLowerCase();
  return MANIFEST_NAMES.has(base) || (base.startsWith('requirements') && base.endsWith('.txt'));
}
function isDocOrTestFile(filePath) {
  const rawSegs = normPath(filePath).split('/'); const rawBase = rawSegs[rawSegs.length - 1] || '';
  const segs = rawSegs.map((s) => s.toLowerCase()); const base = segs[segs.length - 1] || '';
  if (segs.slice(0, -1).some((s) => DOC_DIRS.has(s)) || DOC_EXTS.has(path.posix.extname(base)) || DOC_BASES.has(base.replace(/\.[^.]+$/, ''))) return true;
  return base.includes('.test.') || base.includes('.spec.') || base.endsWith('_test.go') || rawBase.endsWith('Test.java') || (base.startsWith('test_') && base.endsWith('.py'));
}
function parseUnifiedDiffStats(diffText) {
  const files = new Set(); let hunks = 0; let changedLines = 0;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) files.add(normPath(line.slice(6)));
    else if (line.startsWith('@@ ')) hunks += 1;
    else if ((line.startsWith('+') && !line.startsWith('+++')) || (line.startsWith('-') && !line.startsWith('---'))) changedLines += 1;
  }
  return { files: [...files], hunks, changedLines };
}

function filterCleanVulFixCommit(commit, opts = {}) {
  if (!commit || typeof commit !== 'object') return { accepted: false, reasons: ['no_code_change'], metrics: { changedCodeFiles: 0, hunks: 0, changedLines: 0 }, cwes: [] };
  const diffStats = typeof commit.diff === 'string' && commit.diff.length > 0 ? parseUnifiedDiffStats(commit.diff) : null;
  const files = Array.isArray(commit.files) ? commit.files.map(normPath).filter(Boolean) : (diffStats ? diffStats.files : []);
  const manifestFiles = files.filter(isManifestFile); const nonManifest = files.filter((f) => !isManifestFile(f));
  const docTestFiles = nonManifest.filter(isDocOrTestFile);
  const codeFiles = nonManifest.filter((f) => !isDocOrTestFile(f) && CODE_EXTS.has(path.posix.extname(f).toLowerCase()));
  const changedCodeFiles = files.length > 0 ? codeFiles.length : (Number.isInteger(commit.changedCodeFiles) ? commit.changedCodeFiles : (Number.isInteger(commit.changedFiles) ? commit.changedFiles : 0));
  const hunks = Number.isInteger(commit.hunks) ? commit.hunks : (diffStats ? diffStats.hunks : 0);
  const changedLines = Number.isInteger(commit.changedLines) ? commit.changedLines : (diffStats ? diffStats.changedLines : 0);
  let cwes = extractCwes(commit);
  if (opts.mappedCwes) {
    const allowed = opts.mappedCwes instanceof Set ? opts.mappedCwes : new Set(Array.isArray(opts.mappedCwes) ? opts.mappedCwes.map(normalizeCwe) : Object.keys(opts.mappedCwes.cweRules || opts.mappedCwes));
    cwes = cwes.filter((c) => allowed.has(c));
  }
  const reasons = [];
  if (cwes.length === 0) reasons.push('missing_cwe');
  const isVersionBump = commit.versionBumpOnly === true || (files.length > 0 && manifestFiles.length > 0 && codeFiles.length === 0);
  if (isVersionBump) reasons.push('version_bump_only');
  else if (changedCodeFiles < 1 || hunks < 1 || changedLines < 1) reasons.push('no_code_change');
  if (commit.isRefactor === true || commit.largeRefactor === true || changedCodeFiles > CLEANVUL_LIMITS.maxFiles || hunks > CLEANVUL_LIMITS.maxHunks || changedLines > CLEANVUL_LIMITS.maxChangedLines) reasons.push('large_refactor');
  const hasShas = commit.prePatch !== undefined || commit.postPatch !== undefined || commit.preFixSha !== undefined || commit.fixSha !== undefined;
  if (hasShas || opts.requireShas === true) {
    const pre = String(commit.prePatch ?? commit.preFixSha ?? '').trim(); const post = String(commit.postPatch ?? commit.fixSha ?? '').trim();
    if (!SHA40_RE.test(pre) || !SHA40_RE.test(post) || pre.toLowerCase() === post.toLowerCase()) reasons.push('invalid_sha');
  }
  return { accepted: reasons.length === 0, reasons, metrics: { changedCodeFiles, hunks, changedLines, codeFiles, manifestFiles, docTestFiles }, cwes };
}

function readAdvisoryRecords(input) {
  if (Array.isArray(input)) return { ok: true, records: input, unchecked: [] };
  if (typeof input !== 'string') return { ok: false, reason: 'advisory input must be an array or path', records: [], unchecked: [] };
  const f = readTextSafe(input);
  if (f.ok) {
    try { const p = JSON.parse(f.text); return { ok: true, records: Array.isArray(p) ? p : (Array.isArray(p && p.records) ? p.records : [p]), unchecked: [] }; }
    catch (e) { return { ok: false, reason: `malformed advisory JSON: ${e.message}`, records: [], unchecked: [{ id: path.basename(input), file: input, status: 'NOT CHECKED', reason: `malformed JSON: ${e.message}` }] }; }
  }
  const walked = walkDirs(input);
  if (!walked.ok) return { ok: false, reason: `unreadable advisory input: ${walked.error}`, records: [], unchecked: [] };
  const records = []; const unchecked = [];
  for (const d of walked.dirs) {
    for (const name of d.files) {
      if (!name.endsWith('.json')) continue;
      const rel = d.rel ? `${d.rel}/${name}` : name;
      const r = readTextSafe(path.join(d.abs, name));
      if (!r.ok) { unchecked.push({ id: name, file: rel, status: 'NOT CHECKED', reason: r.error }); continue; }
      try { records.push(JSON.parse(r.text)); } catch (e) { unchecked.push({ id: name, file: rel, status: 'NOT CHECKED', reason: `malformed JSON: ${e.message}` }); }
    }
  }
  return { ok: true, records, unchecked };
}

function loadGhsaOsvFixPairs(input, opts = {}) {
  const rejectionCounts = { version_bump_only: 0, large_refactor: 0, no_code_change: 0, missing_cwe: 0 };
  const src = readAdvisoryRecords(input);
  if (!src.ok) return { status: 'NOT CHECKED', reason: src.reason, total: src.unchecked.length, accepted: [], rejected: [], unchecked: src.unchecked, rejectionCounts };
  const accepted = []; const rejected = []; const unchecked = src.unchecked;
  for (const rec of src.records) {
    const id = rec && (rec.id || rec.advisoryId || rec.ghsa || rec.osv) ? String(rec.id || rec.advisoryId || rec.ghsa || rec.osv) : '(missing-id)';
    const res = filterCleanVulFixCommit(rec, opts);
    if (res.accepted) {
      const pre = String(rec.prePatch ?? rec.preFixSha ?? '').trim().toLowerCase() || null;
      const post = String(rec.postPatch ?? rec.fixSha ?? '').trim().toLowerCase() || null;
      accepted.push({ id, cwe: res.cwes[0], cwes: res.cwes, prePatch: pre, postPatch: post, preFixSha: pre, fixSha: post, files: res.metrics.codeFiles, changedCodeFiles: res.metrics.changedCodeFiles, hunks: res.metrics.hunks, changedLines: res.metrics.changedLines, repoUrl: rec.repoUrl || rec.repository || null });
    } else {
      for (const reason of res.reasons) rejectionCounts[reason] = (rejectionCounts[reason] || 0) + 1;
      rejected.push({ id, status: 'REJECTED', reasons: res.reasons, metrics: res.metrics });
    }
  }
  const ok = unchecked.length === 0 && accepted.length > 0;
  const reason = ok ? null : (unchecked.length > 0 ? `${unchecked.length} advisory file(s) failed to read or parse: ${unchecked[0].reason}` : 'no advisory fix commits passed CleanVul filter');
  return { status: ok ? 'PASSED' : 'NOT CHECKED', reason, total: src.records.length + unchecked.length, accepted, rejected, unchecked, rejectionCounts };
}
module.exports = { CLEANVUL_LIMITS, STAGE2_CLEANVUL_LIMITS: CLEANVUL_LIMITS, parseCodeqlExpected, loadCodeqlQueryTests, loadOpenssfCveBenchmark, parseUnifiedDiffStats, filterCleanVulFixCommit, loadGhsaOsvFixPairs };
