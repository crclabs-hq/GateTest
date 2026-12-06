'use strict';

/**
 * Affected-only selection for the real-world precision corpus (GT-F.311 / KI 254).
 * Classifies changed files into full_corpus_required, module_scoped, or non_engine.
 * Three-state honesty: skipped repos are recorded as NOT_CHECKED, never PASSED.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { BUILT_IN_MODULES } = require('../../src/core/registry');
const { resolveDiffBase, isSafeRevision } = require('../../src/core/diff-base');

const REPO_ECOSYSTEMS = Object.freeze({
  express: ['js', 'node', 'web'], flask: ['python', 'web'], fastify: ['js', 'node', 'web'],
  got: ['ts', 'js', 'node'], hono: ['ts', 'js', 'node', 'web'],
  zod: ['ts', 'js', 'node', 'monorepo', 'zod'], django: ['python', 'sql', 'web'],
  rails: ['ruby', 'web'], 'spring-petclinic': ['java', 'web', 'kubernetes'],
  gin: ['go', 'web'], axum: ['rust', 'web'], laravel: ['php', 'web'],
  cleanarchitecture: ['csharp', 'ts', 'js', 'web'], ktor: ['kotlin', 'web'],
  vapor: ['swift', 'web'], nest: ['ts', 'js', 'node', 'monorepo', 'web'],
  trpc: ['ts', 'js', 'node', 'monorepo', 'trpc', 'web'],
  'apollo-server': ['ts', 'js', 'node', 'monorepo', 'web'],
  prisma: ['ts', 'js', 'node', 'monorepo', 'sql'], NodeGoat: ['js', 'node', 'web', 'docker'],
});

const MODULE_ECOSYSTEMS = Object.freeze({
  go: ['go'], python: ['python'], rust: ['rust'], java: ['java'], ruby: ['ruby'],
  php: ['php'], csharp: ['csharp'], kotlin: ['kotlin'], swift: ['swift'],
  terraform: ['terraform'], kubernetes: ['kubernetes'], wordpress: ['wordpress'],
  typescriptStrictness: ['ts'], trpcContract: ['trpc'], monorepoConstraints: ['monorepo'],
  nativeBundlerGuard: ['node'], sqlMigrations: ['sql'], bundleSize: ['js', 'ts'],
  zodSchemaPresence: ['js', 'ts'],
});

const FULL_CORPUS_FILES = new Set([
  'reliability-corpus/real-world.json', 'reliability-corpus/verdicts.json',
  'reliability-corpus/nodegoat-planted.json', 'scripts/real-world-precision.js',
  'scripts/corpus-verdicts.js', 'scripts/lib/precision-affected.js',
  'scripts/lib/fresh-scan-report.js', 'scripts/lib/first-party-cli.js',
  'src/index.js', 'package.json', 'package-lock.json',
]);
const FULL_CORPUS_PREFIXES = ['src/core/', 'src/reporters/', 'src/shipped-rules/', 'bin/', 'lib/', 'packs/'];
const NON_ENGINE_PREFIXES = [
  'docs/', 'website/', 'tests/', 'demos/', 'examples/', 'integrations/', 'artifacts/',
  'packages/', 'reliability-corpus/', 'scripts/',
];

const MODULE_FILE_MAP = new Map();
const MODULE_STEMS = [];
for (const [id, rel] of Object.entries(BUILT_IN_MODULES)) {
  const file = path.basename(rel);
  const stem = file.replace(/\.js$/, '');
  MODULE_FILE_MAP.set(file, id); MODULE_FILE_MAP.set(stem, id); MODULE_FILE_MAP.set(id, id);
  MODULE_STEMS.push({ stem, id });
}
MODULE_STEMS.sort((a, b) => b.stem.length - a.stem.length);

const normalizePath = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

function resolveModuleId(filePath) {
  const norm = normalizePath(filePath);
  if (!norm.startsWith('src/modules/')) return null;
  const rest = norm.slice('src/modules/'.length);
  if (rest === 'base-module.js') return null;
  const firstSeg = rest.split('/')[0];
  const stem = firstSeg.replace(/\.js$/, '');
  if (MODULE_FILE_MAP.has(firstSeg)) return MODULE_FILE_MAP.get(firstSeg);
  if (MODULE_FILE_MAP.has(stem)) return MODULE_FILE_MAP.get(stem);
  if (stem === 'wordpress') return 'wordpress';
  const camel = stem.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  if (MODULE_FILE_MAP.has(camel)) return MODULE_FILE_MAP.get(camel);
  const hit = MODULE_STEMS.find((e) => stem.startsWith(`${e.stem}-`));
  return hit ? hit.id : null;
}

const ecosystemsForModule = (id) => (Object.prototype.hasOwnProperty.call(MODULE_ECOSYSTEMS, id)
  ? MODULE_ECOSYSTEMS[id] : (/^wp[A-Z]/.test(id) ? ['wordpress'] : null));

function classifyChangedFile(filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return null;
  if (FULL_CORPUS_FILES.has(norm) || FULL_CORPUS_PREFIXES.some((p) => norm.startsWith(p))) {
    return { category: 'full_corpus_required', file: norm, moduleId: null };
  }
  if (norm.startsWith('src/modules/')) {
    const moduleId = resolveModuleId(norm);
    return { category: moduleId ? 'module_scoped' : 'full_corpus_required', file: norm, moduleId };
  }
  if (norm.startsWith('src/')) return { category: 'full_corpus_required', file: norm, moduleId: null };
  const nonEng = NON_ENGINE_PREFIXES.some((p) => norm.startsWith(p))
    || /\.(?:md|mdx|txt)$/i.test(norm) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm) || norm.startsWith('.');
  return { category: nonEng ? 'non_engine' : 'full_corpus_required', file: norm, moduleId: null };
}

function partitionByEcosystem(repos, modules, changedFiles) {
  const ecoSet = new Set(modules.flatMap((m) => ecosystemsForModule(m) || []));
  const selected = [];
  const skipped = [];
  for (const repo of repos) {
    const repoEcos = (Array.isArray(repo.ecosystems) && repo.ecosystems.length && repo.ecosystems)
      || (Array.isArray(repo.languages) && repo.languages.length && repo.languages)
      || REPO_ECOSYSTEMS[repo.name] || null;
    const modMatch = Array.isArray(repo.modules) && modules.some((m) => repo.modules.includes(m));
    const matched = repoEcos ? repoEcos.filter((e) => ecoSet.has(e)) : null;
    if (modMatch || matched === null || matched.length > 0) {
      const reason = matched === null
        ? `unknown repo ecosystem — included conservatively for module(s): ${modules.join(', ')}`
        : `matched module(s) [${modules.join(', ')}] via ecosystem [${(matched || []).join(', ') || 'module'}]`;
      selected.push({ name: repo.name, repo, reason });
    } else {
      skipped.push({
        name: repo.name, status: 'NOT_CHECKED',
        reason: `unaffected by changed files: ${changedFiles.join(', ')} (modules: ${modules.join(', ')}; repo ecosystems: ${repoEcos.join(', ')})`,
      });
    }
  }
  return { ecosystems: [...ecoSet].sort(), selected, skipped };
}

function selectAffectedRepos(manifest, rawChangedFiles) {
  const repos = Array.isArray(manifest && manifest.repos) ? manifest.repos : [];
  const changedFiles = [...new Set((rawChangedFiles || []).map(normalizePath).filter(Boolean))];
  const classified = changedFiles.map(classifyChangedFile).filter(Boolean);
  const full = classified.filter((c) => c.category === 'full_corpus_required');
  if (full.length > 0) {
    const reason = `core engine or corpus config changed (${full.map((c) => c.file).join(', ')})`;
    return { classification: 'full_corpus_required', reason, verdict: 'RUN_REQUIRED', changedFiles, modules: [], ecosystems: ['*'], selected: repos.map((repo) => ({ name: repo.name, repo, reason })), skipped: [] };
  }
  const modHits = classified.filter((c) => c.category === 'module_scoped');
  if (modHits.length === 0) {
    const label = changedFiles.length ? changedFiles.join(', ') : 'none';
    const reason = 'unaffected: no engine modules changed';
    return {
      classification: 'non_engine', reason, verdict: 'NOT_CHECKED', changedFiles, modules: [], ecosystems: [], selected: [],
      skipped: repos.map((repo) => ({ name: repo.name, status: 'NOT_CHECKED', reason: `unaffected by changed files: ${label} (no engine modules changed)` })),
    };
  }
  const modules = [...new Set(modHits.map((c) => c.moduleId))].sort();
  const cross = modules.filter((m) => ecosystemsForModule(m) === null);
  if (cross.length > 0) {
    const reason = `cross-language module(s) changed (${cross.join(', ')})`;
    return { classification: 'module_scoped', reason, verdict: 'RUN_REQUIRED', changedFiles, modules, ecosystems: ['*'], selected: repos.map((repo) => ({ name: repo.name, repo, reason })), skipped: [] };
  }
  const { ecosystems, selected, skipped } = partitionByEcosystem(repos, modules, changedFiles);
  const reason = selected.length > 0
    ? `module(s) [${modules.join(', ')}] affect ${selected.length}/${repos.length} corpus repo(s)`
    : `unaffected: 0 corpus repos match changed module(s): ${modules.join(', ')}`;
  return { classification: 'module_scoped', reason, verdict: selected.length > 0 ? 'RUN_REQUIRED' : 'NOT_CHECKED', changedFiles, modules, ecosystems, selected, skipped };
}

function tryReadListFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').split(/[\r\n,]+/).map(normalizePath).filter(Boolean);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'EISDIR' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function parseChangedFilesArg(arg, cwd = process.cwd()) {
  if (typeof arg !== 'string' || !arg.trim()) throw new Error('--changed-files requires a comma-separated list or file path');
  const trimmed = arg.trim();
  if (trimmed.startsWith('@')) {
    const list = tryReadListFile(path.resolve(cwd, trimmed.slice(1)));
    if (list === null) throw new Error(`--changed-files file not found: ${trimmed.slice(1)}`);
    return list;
  }
  if (trimmed.includes(',')) return trimmed.split(',').map(normalizePath).filter(Boolean);
  if (path.isAbsolute(trimmed) || /\.(?:txt|list|lst|files)$/i.test(trimmed)) {
    const list = tryReadListFile(path.resolve(cwd, trimmed));
    if (list !== null) return list;
  }
  return [normalizePath(trimmed)];
}

function changedFilesFromGit(baseRef, root) {
  let diffBase;
  if (baseRef) {
    if (!isSafeRevision(baseRef)) throw new Error(`unsafe --base-ref ${JSON.stringify(baseRef)}`);
    try { execFileSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { cwd: root, encoding: 'utf8', stdio: 'pipe' }); }
    catch { throw new Error(`--base-ref ${JSON.stringify(baseRef)} could not be resolved to a commit`); } // error-ok — usage error
    try { diffBase = execFileSync('git', ['merge-base', baseRef, 'HEAD'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim(); }
    catch { diffBase = baseRef; } // error-ok — fallback when no merge-base exists
  } else {
    const resolved = resolveDiffBase({ projectRoot: root });
    if (!resolved) throw new Error('--affected could not resolve a git base ref; pass --base-ref <ref> or --changed-files <paths>');
    diffBase = resolved.mergeBase;
  }
  const out = execFileSync('git', ['diff', '--name-only', diffBase], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  return out ? [...new Set(out.split(/\r?\n/).map(normalizePath).filter(Boolean))].sort() : [];
}

function resolveCliPlan(opts, manifest, root) {
  if ((opts.changedFiles !== null || opts.baseRef !== null) && !opts.affected) {
    throw new Error('--changed-files and --base-ref require --affected');
  }
  if (!opts.affected) {
    const repos = manifest.repos || [];
    const reason = 'full corpus selected (--affected not set)';
    return { classification: 'full_corpus', reason, verdict: 'RUN_REQUIRED', changedFiles: [], modules: [], ecosystems: ['*'], selected: repos.map((repo) => ({ name: repo.name, repo, reason })), skipped: [] };
  }
  if (opts.ratchet) throw new Error('--ratchet needs the whole corpus: cannot combine with --affected');
  if (opts.repo) throw new Error('--affected cannot be combined with --repo');
  if (opts.shard !== null) throw new Error('--affected cannot be combined with --shard');
  if (opts.baseRef !== null && (typeof opts.baseRef !== 'string' || !opts.baseRef.trim())) throw new Error('--base-ref requires a git ref');
  const changedFiles = opts.changedFiles !== null ? parseChangedFilesArg(opts.changedFiles, process.cwd()) : changedFilesFromGit(opts.baseRef, root);
  return selectAffectedRepos(manifest, changedFiles);
}

const planPayload = (plan) => ({
  mode: plan.classification === 'full_corpus' ? 'full' : 'affected',
  classification: plan.classification, verdict: plan.verdict, reason: plan.reason,
  changedFiles: plan.changedFiles, modules: plan.modules, ecosystems: plan.ecosystems,
  selected: plan.selected.map((s) => ({ name: s.name, reason: s.reason })), skipped: plan.skipped,
});

function formatAffectedPlan(plan, { json = false } = {}) {
  if (json) return JSON.stringify(planPayload(plan), null, 2);
  const lines = [
    `Affected corpus plan (${plan.classification}): ${plan.selected.length} selected, ${plan.skipped.length} NOT_CHECKED`,
    `Reason: ${plan.reason}`,
    `Changed files (${plan.changedFiles.length}): ${plan.changedFiles.join(', ') || '(none)'}`,
  ];
  if (plan.selected.length) lines.push('Selected repos:', ...plan.selected.map((s) => `  - ${s.name}: ${s.reason}`));
  if (plan.skipped.length) lines.push('Skipped repos (NOT_CHECKED):', ...plan.skipped.map((s) => `  - ${s.name} [NOT_CHECKED]: ${s.reason}`));
  lines.push(plan.selected.length === 0
    ? `REAL-WORLD PRECISION GATE: NOT CHECKED (${plan.reason})`
    : `REAL-WORLD PRECISION PLAN: ${plan.selected.length} repo(s) selected, ${plan.skipped.length} NOT CHECKED`);
  return lines.join('\n');
}

function buildAffectedJson(plan, meta, measured, failures) {
  const verdict = plan.selected.length === 0 ? 'NOT_CHECKED'
    : (failures.length ? 'FAILED' : (plan.skipped.length > 0 ? 'PASSED_PARTIAL' : 'PASSED'));
  return {
    generatedAt: new Date().toISOString(), source: 'scripts/real-world-precision.js',
    ...planPayload(plan), verdict, engineVersion: meta.engineVersion,
    engineCommit: meta.engineCommit, repos: measured, notCheckedCount: plan.skipped.length, failures,
  };
}

module.exports = {
  REPO_ECOSYSTEMS, MODULE_ECOSYSTEMS, normalizePath, resolveModuleId, ecosystemsForModule,
  classifyChangedFile, selectAffectedRepos, parseChangedFilesArg, changedFilesFromGit,
  resolveCliPlan, planPayload, formatAffectedPlan, buildAffectedJson,
};
