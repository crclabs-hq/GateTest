'use strict';

/**
 * Attack-chain correlation (GT-C.16).
 *
 * A chain links findings an attacker can walk in order, using only the
 * findings' own evidence (never co-occurrence across unrelated files):
 *
 *   entry   an unauthenticated route (auth-bypass finding in file R)
 *   sink    an SQL-injection finding in R itself, or in a file R imports
 *           (transitively, per src/core/import-graph.js)
 *   secret  a hard-coded secret in R, in the sink file, or in a file R reaches
 *
 * A chain needs the entry plus at least one linked sink or secret. Findings in
 * files with no import path from the entry produce no chain. Chains rank
 * first in the console report and the JSON `rootCause.attackChains`.
 *
 * Reuses `collectFindings` (src/core/finding-triage.js) for the finding set
 * and `buildImportGraph` (src/core/import-graph.js) for reachability.
 */

const { collectFindings } = require('./finding-triage');

const MAX_DEPTH = 4;
const MAX_CHAINS = 10;

const KIND_RULES = [
  ['entry', (f) => f.module === 'authBypass' && /^auth-bypass:[^:]+$/.test(String(f.check.name || ''))],
  ['sink', (f) => /(?<!no)sql[-\s]?injection/i.test(`${f.check.name || ''} ${f.module}`)],
  ['secret', (f) => f.module === 'secrets' && /^secrets:/.test(String(f.check.name || '')) && f.check.severity !== 'info'],
];

function norm(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function classify(finding) {
  for (const [kind, test] of KIND_RULES) if (test(finding)) return kind;
  return null;
}

function toNode(kind, f) {
  const c = f.check;
  return { kind, module: f.module, file: norm(c.file), line: c.line || null, message: c.message || c.name || '' };
}

/** Files reachable from `from` (excluding itself) within MAX_DEPTH imports. */
function reachableFrom(from, graph) {
  const seen = new Set([from]);
  let frontier = [from];
  for (let d = 0; d < MAX_DEPTH && frontier.length; d++) {
    const next = [];
    for (const f of frontier) {
      for (const t of graph.get(f) || []) if (!seen.has(t)) { seen.add(t); next.push(t); }
    }
    frontier = next;
  }
  seen.delete(from);
  return seen;
}

/** Repo-relative file -> Set of repo-relative files it imports (runtime edges). */
function loadRelGraph(projectRoot) {
  const { buildImportGraph } = require('./import-graph');
  const g = buildImportGraph({ projectRoot });
  const out = new Map();
  for (const [from, tos] of g.runtimeGraph) out.set(norm(g.rel(from)), new Set([...tos].map((t) => norm(g.rel(t)))));
  return out;
}

/**
 * @param {object} args
 * @param {Array} args.results summary.results
 * @param {string} [args.projectRoot] used to build the import graph, only when a cross-file link is needed
 * @param {Map<string,Set<string>>} [args.graph] injected repo-relative import graph (tests)
 * @returns {Array<{id:string,score:number,title:string,steps:Array}>} ranked, best first
 */
function buildAttackChains({ results, projectRoot, graph = null }) {
  const nodes = { entry: [], sink: [], secret: [] };
  for (const f of collectFindings(results)) {
    const kind = classify(f);
    if (kind && f.check.file) nodes[kind].push(toNode(kind, f));
  }
  if (nodes.entry.length === 0 || (nodes.sink.length === 0 && nodes.secret.length === 0)) return [];

  let rel = graph;
  let notChecked = null;
  const reach = (file) => {
    if (!rel) {
      try {
        rel = projectRoot ? loadRelGraph(projectRoot) : new Map();
      } catch (err) {
        rel = new Map();
        notChecked = `import graph unavailable (${err && err.message ? err.message : 'unknown error'}); cross-file links not evaluated`;
      }
    }
    return reachableFrom(file, rel);
  };

  const chains = [];
  for (const entry of nodes.entry) {
    const other = [...nodes.sink, ...nodes.secret].filter((n) => n.file !== entry.file);
    const reachable = other.length ? reach(entry.file) : new Set();
    const linked = (n) => n.file === entry.file || reachable.has(n.file);
    const sinks = nodes.sink.filter(linked);
    const secrets = nodes.secret.filter(linked);
    if (sinks.length === 0 && secrets.length === 0) continue;
    const steps = [entry, ...sinks, ...secrets];
    const score = 10 + (sinks.length ? 5 : 0) + (secrets.length ? 4 : 0) + (sinks.length && secrets.length ? 5 : 0);
    const parts = ['unauthenticated route', sinks.length && 'SQL injection', secrets.length && 'hard-coded secret'].filter(Boolean);
    chains.push({ id: `chain:${entry.file}`, score, title: `${parts.join(' -> ')} (${entry.file})`, steps });
  }
  const ranked = chains.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, MAX_CHAINS);
  // Four-state honesty: a failed import graph must read NOT CHECKED, never "no chains".
  if (notChecked) ranked.notChecked = notChecked;
  return ranked;
}

/** Console lines for the ranked chains (empty when none). */
function chainLines(rootCause, c = { bold: '', dim: '', red: '', reset: '' }) {
  const chains = rootCause && Array.isArray(rootCause.attackChains) ? rootCause.attackChains : [];
  const notChecked = chains.notChecked;
  if (chains.length === 0 && !notChecked) return [];
  const out = [`${c.bold}  Attack chains${c.reset} ${c.dim}(ranked first)${c.reset}`];
  if (notChecked) out.push(`  ${c.dim}NOT CHECKED: ${notChecked}${c.reset}`);
  for (const ch of chains) {
    out.push(`  ${c.red}!${c.reset} ${c.bold}${ch.title}${c.reset}`);
    for (const st of ch.steps) out.push(`      ${st.kind}: ${st.file}${st.line ? `:${st.line}` : ''}`);
  }
  out.push('');
  return out;
}

module.exports = { chainLines, buildAttackChains, classify, reachableFrom };
