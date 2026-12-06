'use strict';

const fs = require('fs');
const path = require('path');
const { stripShellLiterals, literalKindAt } = require('./source-strip');

const HEAVY_PREFIX = 'tests/heavy/';
const DEFAULT_WORKFLOW_DIRS = ['.merjax/workflows', '.gluecron/workflows']; // retired-ok: compatibility workflow directory fallback
const FALLBACK_WORKFLOW_DIRS = ['.github/workflows'];

const EXPLICIT_HEAVY_RE = /(?:^|[\s"'`(=,:])(?:\.\/)?(tests\/heavy\/[A-Za-z0-9._/-]+\.test\.js)(?=$|[\s"'`),;|&])/g;
const GLOB_OR_DIR_RE = /(?:^|[\s"'`(=,:])(?:\.\/)?(tests\/heavy\/(?:[A-Za-z0-9._/-]*\*[A-Za-z0-9._/*-]*|(?=$|[\s"'`),;|&])))(?=$|[\s"'`),;|&])/g;
const NPM_RUN_RE = /\b(?:npm|pnpm|yarn)\s+run(?:\s+--[a-z-]+)*\s+([A-Za-z0-9:._-]+)/g;
const NPM_TEST_RE = /\bnpm\s+test(?=$|[\s"'`),;|&])/g;
const SCRIPT_REF_RE = /(?:^|[\s"'`(=,:])(?:\.\/)?(scripts\/[A-Za-z0-9._/-]+\.m?js)(?=$|[\s"'`),;|&])/g;
const YAML_NAME_LINE_RE = /^\s*(?:-\s*)?name\s*:/;

const sortedUnique = (items) => Array.from(new Set(items)).sort();

function normalizeHeavyTestPath(entry) {
  if (typeof entry !== 'string') return null;
  const cleaned = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('*') || !cleaned.endsWith('.test.js')) return null;
  if (cleaned.startsWith(HEAVY_PREFIX)) return cleaned.length > HEAVY_PREFIX.length ? cleaned : null;
  return `${HEAVY_PREFIX}${cleaned}`;
}

function stripLineComment(line) {
  if (!line.includes('#')) return line;
  const masked = stripShellLiterals(line);
  const rawLines = [line];
  const maskedLines = [masked];
  for (let i = line.indexOf('#'); i !== -1; i = line.indexOf('#', i + 1)) {
    const kind = literalKindAt(rawLines, maskedLines, 0, i);
    if (kind !== 'code' && kind !== 'string') return line.slice(0, i);
  }
  return line;
}

function collectMatches(text, regex, rejectDotDot) {
  const found = [];
  regex.lastIndex = 0;
  for (let m = regex.exec(text); m !== null; m = regex.exec(text)) {
    if (m[1] && (!rejectDotDot || !m[1].includes('..'))) found.push(m[1]);
  }
  return found;
}

function extractRefsFromText(text) {
  const cleaned = text.split(/\r?\n/).map(stripLineComment).filter((l) => !YAML_NAME_LINE_RE.test(l)).join('\n');
  const npmScripts = collectMatches(cleaned, NPM_RUN_RE, false);
  NPM_TEST_RE.lastIndex = 0;
  if (NPM_TEST_RE.test(cleaned)) npmScripts.push('test');
  return {
    explicitTests: sortedUnique(collectMatches(cleaned, EXPLICIT_HEAVY_RE, true)),
    globTriggers: sortedUnique(collectMatches(cleaned, GLOB_OR_DIR_RE, true)),
    npmScripts: sortedUnique(npmScripts),
    scriptRefs: sortedUnique(collectMatches(cleaned, SCRIPT_REF_RE, true)),
  };
}

function extractWorkflowTestReferences(workflowFiles) {
  if (!Array.isArray(workflowFiles)) {
    return { workflows: [], explicitTests: [], globTriggers: [], npmScripts: [], scriptRefs: [], unreadableWorkflows: ['invalid workflowFiles input'] };
  }
  const workflows = [];
  const all = { explicitTests: [], globTriggers: [], npmScripts: [], scriptRefs: [] };
  const unreadableWorkflows = [];
  for (let i = 0; i < workflowFiles.length; i += 1) {
    const wf = workflowFiles[i];
    const wfPath = wf && typeof wf.path === 'string' && wf.path.trim() ? wf.path.trim().replace(/\\/g, '/') : `workflow[${i}]`;
    if (!wf || typeof wf.content !== 'string') { unreadableWorkflows.push(wfPath); continue; }
    const refs = extractRefsFromText(wf.content);
    workflows.push({ path: wfPath, ...refs, hasHeavyGlob: refs.globTriggers.length > 0 });
    for (const key of Object.keys(all)) all[key].push(...refs[key]);
  }
  workflows.sort((a, b) => a.path.localeCompare(b.path));
  return {
    workflows, explicitTests: sortedUnique(all.explicitTests), globTriggers: sortedUnique(all.globTriggers),
    npmScripts: sortedUnique(all.npmScripts), scriptRefs: sortedUnique(all.scriptRefs), unreadableWorkflows: sortedUnique(unreadableWorkflows),
  };
}

function globMatchesHeavyFile(globPattern, heavyFile) {
  if (globPattern === HEAVY_PREFIX) return heavyFile.startsWith(HEAVY_PREFIX);
  if (!globPattern.includes('*')) return globPattern === heavyFile;
  const parts = globPattern.replace(/\*{2,}/g, '*').split('*');
  const last = parts[parts.length - 1];
  if (!heavyFile.startsWith(parts[0]) || !heavyFile.endsWith(last)) return false;
  let pos = parts[0].length;
  const limit = heavyFile.length - last.length;
  if (pos > limit) return false;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const idx = heavyFile.indexOf(parts[i], pos);
    if (idx === -1 || idx + parts[i].length > limit) return false;
    pos = idx + parts[i].length;
  }
  return true;
}

function expandWorkflowRefsWithScripts(wf, packageScripts) {
  const explicitEntries = wf.explicitTests.map((testFile) => ({ testFile, via: 'direct' }));
  const globs = [...wf.globTriggers];
  const scriptRefs = [...wf.scriptRefs];
  const visited = new Set();
  const queue = [...wf.npmScripts];
  while (queue.length > 0) {
    const scriptName = queue.shift();
    if (visited.has(scriptName)) continue;
    visited.add(scriptName);
    const cmd = packageScripts && typeof packageScripts[scriptName] === 'string' ? packageScripts[scriptName] : null;
    if (!cmd) continue;
    const refs = extractRefsFromText(cmd);
    for (const testFile of refs.explicitTests) explicitEntries.push({ testFile, via: `npm:${scriptName}` });
    globs.push(...refs.globTriggers);
    scriptRefs.push(...refs.scriptRefs);
    for (const next of refs.npmScripts) { if (!visited.has(next)) queue.push(next); }
  }
  return { explicitEntries, globTriggers: sortedUnique(globs), scriptRefs: sortedUnique(scriptRefs) };
}

function evaluateWorkflowCoverage(wf, normalizedHeavy, heavySet, packageScripts) {
  const expanded = expandWorkflowRefsWithScripts(wf, packageScripts);
  const covered = new Set();
  const stale = [];
  const staleKeys = new Set();
  for (const entry of expanded.explicitEntries) {
    if (heavySet.has(entry.testFile)) covered.add(entry.testFile);
    else if (!staleKeys.has(`${entry.testFile}\0${entry.via}`)) {
      staleKeys.add(`${entry.testFile}\0${entry.via}`);
      stale.push({ workflow: wf.path, testFile: entry.testFile, via: entry.via });
    }
  }
  for (const glob of expanded.globTriggers) {
    for (const heavyFile of normalizedHeavy) {
      if (globMatchesHeavyFile(glob, heavyFile)) covered.add(heavyFile);
    }
  }
  return {
    explicitTests: sortedUnique(expanded.explicitEntries.map((e) => e.testFile)), globTriggers: expanded.globTriggers,
    npmScripts: wf.npmScripts, scriptRefs: expanded.scriptRefs, coveredTests: sortedUnique(Array.from(covered)), staleRefs: stale,
  };
}

function notCheckedReport(reason) {
  return {
    status: 'NOT CHECKED', reason, totalHeavyTests: 0,
    coveredTests: [], orphanedTests: [], staleWorkflowRefs: [], coverageByWorkflow: {},
  };
}

function auditHeavyTestCoverage(options) {
  if (!options || typeof options !== 'object') return notCheckedReport('missing audit inputs');
  const { heavyTestFiles, workflowFiles, packageScripts = {} } = options;
  if (!Array.isArray(heavyTestFiles) || !Array.isArray(workflowFiles)) {
    return notCheckedReport('heavyTestFiles and workflowFiles must be arrays');
  }
  const normalizedHeavy = sortedUnique(heavyTestFiles.map(normalizeHeavyTestPath).filter(Boolean));
  if (normalizedHeavy.length === 0) return notCheckedReport('no heavy test files provided');
  if (workflowFiles.length === 0) return notCheckedReport('no workflow files provided');
  const extracted = extractWorkflowTestReferences(workflowFiles);
  if (extracted.unreadableWorkflows.length > 0) {
    return notCheckedReport(`unreadable workflow files: ${extracted.unreadableWorkflows.join(', ')}`);
  }
  const heavySet = new Set(normalizedHeavy);
  const coveredSet = new Set();
  const staleWorkflowRefs = [];
  const coverageByWorkflow = {};
  for (const wf of extracted.workflows) {
    const summary = evaluateWorkflowCoverage(wf, normalizedHeavy, heavySet, packageScripts);
    coverageByWorkflow[wf.path] = summary;
    for (const f of summary.coveredTests) coveredSet.add(f);
    staleWorkflowRefs.push(...summary.staleRefs);
  }
  const coveredTests = sortedUnique(Array.from(coveredSet));
  const orphanedTests = normalizedHeavy.filter((f) => !coveredSet.has(f));
  staleWorkflowRefs.sort((a, b) => a.workflow.localeCompare(b.workflow) || a.testFile.localeCompare(b.testFile));
  const blocked = orphanedTests.length > 0 || staleWorkflowRefs.length > 0;
  return {
    status: blocked ? 'BLOCKED' : 'PASSED',
    reason: blocked ? `${orphanedTests.length} orphaned heavy test(s), ${staleWorkflowRefs.length} stale workflow ref(s)` : null,
    totalHeavyTests: normalizedHeavy.length, coveredTests, orphanedTests, staleWorkflowRefs, coverageByWorkflow,
  };
}

function readHeavyTestFiles(repoRoot) {
  const heavyDir = path.join(repoRoot, 'tests', 'heavy');
  if (!fs.existsSync(heavyDir)) return { error: 'tests/heavy directory not found', files: [] };
  const files = [];
  const walk = (dir, relBase) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.isFile() && e.name.endsWith('.test.js')) files.push(`${HEAVY_PREFIX}${rel}`);
    }
  };
  try { walk(heavyDir, ''); } catch (err) { return { error: `failed reading tests/heavy: ${err.message}`, files: [] }; }
  return { error: null, files: sortedUnique(files) };
}

function readWorkflowFiles(repoRoot, workflowDirs) {
  const primary = Array.isArray(workflowDirs) && workflowDirs.length > 0
    ? workflowDirs : DEFAULT_WORKFLOW_DIRS.filter((d) => fs.existsSync(path.join(repoRoot, d)));
  const activeDirs = primary.length > 0 ? primary : FALLBACK_WORKFLOW_DIRS.filter((d) => fs.existsSync(path.join(repoRoot, d)));
  if (activeDirs.length === 0) return { error: 'no workflow directory found', files: [] };
  const files = [];
  for (const relDir of activeDirs) {
    const absDir = path.join(repoRoot, relDir);
    if (!fs.existsSync(absDir)) continue;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
    catch (err) { return { error: `failed reading ${relDir}: ${err.message}`, files: [] }; }
    for (const e of entries) {
      if (!e.isFile() || !/\.ya?ml$/i.test(e.name)) continue;
      const relPath = `${relDir.replace(/\\/g, '/')}/${e.name}`;
      try { files.push({ path: relPath, content: fs.readFileSync(path.join(absDir, e.name), 'utf8') }); }
      catch (_err) { files.push({ path: relPath, content: null }); }
    }
  }
  return { error: null, files };
}

function readPackageScripts(repoRoot) {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return { error: null, scripts: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return { error: null, scripts: parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : {} };
  } catch (err) { return { error: `failed parsing package.json: ${err.message}`, scripts: {} }; }
}

function auditRepoHeavyTestCoverage(repoRoot, options = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || !fs.existsSync(repoRoot)) {
    return notCheckedReport('repository root not found');
  }
  const heavy = readHeavyTestFiles(repoRoot);
  if (heavy.error) return notCheckedReport(heavy.error);
  const workflows = readWorkflowFiles(repoRoot, options.workflowDirs);
  if (workflows.error) return notCheckedReport(workflows.error);
  const pkg = readPackageScripts(repoRoot);
  if (pkg.error) return notCheckedReport(pkg.error);
  return auditHeavyTestCoverage({ heavyTestFiles: heavy.files, workflowFiles: workflows.files, packageScripts: pkg.scripts });
}

module.exports = { extractWorkflowTestReferences, auditHeavyTestCoverage, auditRepoHeavyTestCoverage };
