'use strict';

/**
 * Dependency reachability — turn "N vulnerabilities" into "which of these
 * can actually hurt you".
 *
 * Why (2026-08-18, Craig: "nailing the sore points matters most"): the
 * second-loudest complaint about every incumbent — Dependabot, Snyk, GHAS,
 * npm audit — is alert fatigue: CVEs in dev-only tooling, in packages that
 * are installed but never imported, in transitive deps of a build script.
 * Filippo Valsorda's "Dependabot is a noise machine" is exactly this. A
 * gate that blocks on them teaches the team to bypass the gate.
 *
 * Classification per vulnerable package (npm audit v7+ JSON):
 *   dev-only         every direct root that pulls it in is a devDependency
 *   installed-unused production dependency, but no non-test source file
 *                    imports it (or its direct root)
 *   reachable        production dependency AND imported from source
 *   workspace        the advisory names a package this repository PUBLISHES
 *                    (a workspace member): its source is the tree under scan,
 *                    so "upgrade it" is meaningless — the fix is a commit
 *                    here and a release. nest @ 39fbddae, 2026-09-30: new
 *                    advisories against @nestjs/microservices 12.0.0–12.0.2
 *                    and @nestjs/platform-fastify 12.0.0–12.0.1 (the repo's
 *                    own packages/*, at 12.0.1) blocked nest's gate overnight
 *                    with no change on either side.
 *
 * Only `reachable` critical/high advisories should BLOCK. The others are
 * shown — as warning (installed-unused, workspace) or info (dev-only / low) — with the
 * reason stated, never hidden. Pure functions + a tiny fs adapter so it is
 * testable on fixture JSON.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { isTestPath } = require('./test-paths');
const { buildImportGraph, collectSourceFiles } = require('./import-graph');
const { workspacePackageNames } = require('./workspaces');
const { buildSymbolReachabilityIndex, classifySymbolReachability } = require('./sca-reachability');
const { extractProjectImports, classifyDependencyReachability, analyzeNpmReachability } = require('./npm-export-reachability');

// "Is this a test path" comes from the one definition (src/core/test-paths.js).
// This walker asks a BROADER question — is the file SHIPPED production source?
// — so it also excludes what the test predicate deliberately does not: build
// and maintenance scripts, tooling, benchmarks, docs, cypress trees, and
// tool config files. A CVE reachable only from a script never runs in prod.
// A tool config may carry a variant segment — nest's `vitest.config.coverage.mts`
// and `vitest.config.integration.mts` are still vitest configs, not shipped code.
const NOT_SHIPPED_RE = /(^|\/)(cypress|scripts?|tools?|bench(marks?)?|docs?)\/|\.bench\.[a-z]+$|\.config(?:\.[\w-]+)*\.[cm]?[jt]s$/i;

/**
 * Collect the set of package names imported from PRODUCTION source.
 *
 * JavaScript / TypeScript is read through the one import graph
 * (src/core/import-graph.js — the same statements, the same masked text, no
 * file cap): a package named in a comment or a string is not an import, and
 * a repository with more than 4,000 source files is read whole (prisma has
 * 4,551; the private walker this replaced stopped at 4,000). Vue and Svelte
 * single-file components are not JavaScript files, so their script blocks
 * still go through the regex harvester below.
 */
function collectImportedPackages(projectRoot) {
  const imported = new Set();
  const production = (abs) => {
    const rel = repoRelative(projectRoot, abs);
    return !isTestPath(rel) && !NOT_SHIPPED_RE.test(rel);
  };
  const files = collectSourceFiles(projectRoot).filter(production);
  const graph = buildImportGraph({ projectRoot, files });
  for (const specs of graph.externals.values()) for (const spec of specs.keys()) imported.add(barePackage(spec));
  for (const file of sfcFiles(projectRoot).filter(production)) {
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch { continue; } // error-ok — unreadable component
    for (const name of extractImports(src)) imported.add(name);
  }
  return imported;
}

const SFC_EXTS = new Set(['.vue', '.svelte']);
const { WALK_EXCLUDE_SET: SKIP_DIRS } = require('./walk-excludes');

/** Vue / Svelte single-file components under the project (the graph walks only JS/TS). */
function sfcFiles(projectRoot) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 12) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } // error-ok — unreadable dir
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1); continue; }
      if (SFC_EXTS.has(path.extname(e.name).toLowerCase())) out.push(full);
    }
  };
  walk(projectRoot, 0);
  return out;
}

/** `@scope/pkg/sub` → `@scope/pkg`; `lodash/fp` → `lodash`. */
function barePackage(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Package names from require()/import/import()/export-from specifiers. */
function extractImports(src) {
  const out = new Set();
  const re = /(?:require\s*\(\s*|import\s*\(\s*|from\s+|import\s+)['"]([^'"\n]+)['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const spec = m[1];
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('#')) continue;
    out.add(barePackage(spec));
  }
  return out;
}

function readManifest(projectRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    return {
      prod: new Set(Object.keys(pkg.dependencies || {})),
      dev: new Set([...Object.keys(pkg.devDependencies || {}), ...Object.keys(pkg.optionalDependencies || {})]),
    };
  } catch {
    return { prod: new Set(), dev: new Set() };
  }
}

/**
 * Walk `via` chains up to the DIRECT roots (packages named in package.json).
 * npm audit v7+: vulnerabilities[name].via = [advisory objects | parent names];
 * `effects` lists packages that depend on this one. A root is direct when
 * `isDirect` is true or the name is in the manifest.
 */
function directRootsOf(name, vulns, manifest, seen = new Set()) {
  if (seen.has(name)) return new Set();
  seen.add(name);
  const v = vulns[name];
  const roots = new Set();
  const isDirect = (v && v.isDirect) || manifest.prod.has(name) || manifest.dev.has(name);
  if (isDirect) roots.add(name);
  const parents = new Set([...(v && Array.isArray(v.effects) ? v.effects : [])]);
  for (const p of parents) for (const r of directRootsOf(p, vulns, manifest, seen)) roots.add(r);
  if (roots.size === 0 && !isDirect) roots.add(name); // orphan chain — treat itself as the root (unknown provenance)
  return roots;
}

/**
 * @param {object} audit          parsed `npm audit --json`
 * @param {object} ctx            { manifest: {prod,dev}, imported: Set<string>, workspaces?: Set<string> }
 * @returns {Array<{name, severity, class, roots, reason, fixAvailable, direct}>}
 */
function classifyAdvisories(audit, ctx) {
  const vulns = (audit && audit.vulnerabilities) || {};
  const manifest = ctx.manifest || { prod: new Set(), dev: new Set() };
  const imported = ctx.imported || new Set();
  const workspaces = ctx.workspaces || new Set();
  const out = [];
  for (const [name, v] of Object.entries(vulns)) {
    const severity = String(v.severity || 'info').toLowerCase();
    const roots = [...directRootsOf(name, vulns, manifest)];
    const prodRoots = roots.filter((r) => manifest.prod.has(r) || !manifest.dev.has(r));
    const devOnly = roots.length > 0 && prodRoots.length === 0;
    const anyImported = [name, ...roots].some((r) => imported.has(r));
    let cls;
    let reason;
    if (workspaces.has(name)) {
      cls = 'workspace';
      reason = `${name} is published from this repository (a workspace member) — the advisory is against its own released version; the fix is a release from this tree, not a dependency upgrade`;
    } else if (devOnly) {
      cls = 'dev-only';
      reason = `pulled in only by devDependencies (${roots.join(', ')}) — never ships to production`;
    } else if (!anyImported) {
      cls = 'installed-unused';
      reason = `a production dependency${roots.length && roots[0] !== name ? ` (via ${prodRoots.join(', ')})` : ''} that no non-test source file imports — installed, not used`;
    } else {
      cls = 'reachable';
      reason = `imported from production source${roots.length && roots[0] !== name ? ` via ${prodRoots.join(', ')}` : ''}`;
    }
    const affectedSymbols = (Array.isArray(v.affectedSymbols) ? v.affectedSymbols : (ctx.affectedSymbols && ctx.affectedSymbols[name]) || []).filter((x) => typeof x === 'string' && x);
    out.push({ name, severity, class: cls, affectedSymbols, roots, reason, fixAvailable: v.fixAvailable !== false && v.fixAvailable !== undefined ? v.fixAvailable : false, direct: Boolean(v.isDirect), range: v.range || null });
  }
  return out;
}

/** Severity a gate should apply: only reachable critical/high blocks. */
function gateSeverity(item) {
  const hi = item.severity === 'critical' || item.severity === 'high';
  if (item.class === 'not-affected') return hi ? 'warning' : 'info';
  if (item.class === 'reachable') return hi ? 'error' : 'warning';
  if (item.class === 'installed-unused' || item.class === 'workspace') return hi ? 'warning' : 'info';
  return 'info';
}

/**
 * VEX reachability for one classified advisory (GT-C.21), on the one call-graph
 * definition (sca-reachability.js). States: affected (a vulnerable symbol, or the
 * package, is called from shipped source), not_affected (call-graph evidence of
 * absence), not_checked (the call graph could not decide). Unknown is never
 * not_affected: only never-imported, or imported with the advisory's named
 * symbols provably uncalled, earns not_affected.
 */
function vexForItem(item, index) {
  if (item.class === 'workspace') return { state: 'not_checked', evidence: 'advisory is against a package published from this repository' };
  if (item.class === 'dev-only') return { state: 'not_affected', evidence: item.reason };
  const direct = classifySymbolReachability(item.name, item.affectedSymbols, index);
  if (direct.status === 'not_checked') return { state: 'not_checked', evidence: direct.reason };
  if (direct.status === 'symbol_reachable' || direct.status === 'package_reachable') {
    return { state: 'affected', evidence: direct.reason, callSites: direct.callSites.slice(0, 5) };
  }
  if (direct.status === 'imported_symbol_unused') return { state: 'not_affected', evidence: direct.reason };
  if (direct.status === 'not_imported' && item.class === 'installed-unused') return { state: 'not_affected', evidence: direct.reason };
  // not_imported but a root is imported (transitive), or imported with no named symbol: absence is unproven.
  return { state: 'not_checked', evidence: `${direct.reason}; no vulnerable-symbol call-graph proof of absence` };
}

/** Attach `vex` to every item; a reachable critical/high item proven not_affected is demoted (class `not-affected`). */
function applyVex(items, index) {
  for (const item of items) {
    item.vex = vexForItem(item, index);
    if (item.vex.state === 'not_affected' && item.class === 'reachable') {
      item.importClass = item.class;
      item.class = 'not-affected';
      item.reason = `${item.reason}; VEX not_affected, advisory only — ${item.vex.evidence}`;
    }
  }
  return items;
}

function analyseProject(audit, projectRoot, opts = {}) {
  const manifest = readManifest(projectRoot);
  const imported = collectImportedPackages(projectRoot);
  const workspaces = workspacePackageNames(projectRoot);
  const items = classifyAdvisories(audit, { manifest, imported, workspaces, affectedSymbols: opts.affectedSymbols });
  let index = null;
  try { index = buildSymbolReachabilityIndex(projectRoot, opts); } catch { index = null; } // error-ok — index failure is reported as vex not_checked
  applyVex(items, index);
  const counts = { reachable: 0, 'installed-unused': 0, 'dev-only': 0, workspace: 0 };
  for (const i of items) counts[i.class] = (counts[i.class] || 0) + 1; // `not-affected` appears only when VEX demoted something
  return { items, counts, imported, manifest };
}

module.exports = {
  classifyAdvisories,
  gateSeverity,
  analyseProject,
  applyVex,
  vexForItem,
  collectImportedPackages,
  extractImports,
  buildSymbolReachabilityIndex,
  classifySymbolReachability,
  extractProjectImports,
  classifyDependencyReachability,
  analyzeNpmReachability,
};
