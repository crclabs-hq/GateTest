#!/usr/bin/env node
'use strict';

/**
 * Stale-doc CLI (GT-F.150): checks living docs for date/STATUS lag and dead references.
 *   node scripts/ops/stale-doc-check.js [--json] [--root <dir>] [--manifest <path>]
 *   Exit codes: 0 passed, 1 stale findings found, 2 not checked / bad usage.
 */

const fs = require('fs');
const path = require('path');
const { DEFAULT_MANIFEST, checkStaleDocs } = require('../../src/core/stale-doc-checker');
const docTruth = require('./doc-truth');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const STANDARD_INFRA_PORTS = ['22', '80', '443', '5432', '6379'];

function parseArgs(argv) {
  const opts = { json: false, root: REPO_ROOT, manifestPath: DEFAULT_MANIFEST, graceDays: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (arg.startsWith('--root=')) opts.root = path.resolve(arg.slice(7));
    else if (arg === '--manifest' && argv[i + 1]) opts.manifestPath = argv[++i];
    else if (arg.startsWith('--manifest=')) opts.manifestPath = arg.slice(11);
    else if (arg === '--grace-days' && argv[i + 1]) opts.graceDays = Number(argv[++i]);
    else if (arg.startsWith('--grace-days=')) opts.graceDays = Number(arg.slice(13));
    else return { error: `Unknown argument: ${arg}` };
  }
  return !Number.isFinite(opts.graceDays) || opts.graceDays < 0 ? { error: 'Invalid --grace-days value' } : opts;
}

function loadRepoEnvVars(root) {
  const known = new Set();
  const catPath = path.join(root, 'website/app/lib/env-catalogue.js');
  if (fs.existsSync(catPath)) {
    try {
      const cat = require(catPath);
      for (const v of [...(cat.REQUIRED || []), ...(cat.IMPORTANT || [])]) if (v && v.name) known.add(v.name);
      for (const n of cat.OPTIONAL || []) known.add(n);
      for (const list of Object.values(cat.ALIASES || {})) for (const n of list) known.add(n);
      for (const g of cat.IGNORED || []) for (const n of g.names || []) known.add(n);
    } catch (err) { if (err) return null; } // error-ok — skip env catalogue if unreadable
  }
  for (const rel of ['.env.example', 'website/.env.example']) {
    const file = path.join(root, rel);
    if (fs.existsSync(file)) for (const m of fs.readFileSync(file, 'utf8').matchAll(/^([A-Z][A-Z0-9_]+)=/gm)) known.add(m[1]);
  }
  const deployDir = path.join(root, 'scripts/deploy');
  if (fs.existsSync(deployDir)) {
    for (const f of fs.readdirSync(deployDir).filter((n) => /\.(?:sh|js)$/.test(n))) {
      const src = fs.readFileSync(path.join(deployDir, f), 'utf8');
      for (const m of src.matchAll(/\$\{([A-Z][A-Z0-9_]+)(?::[-=?+])?/g)) known.add(m[1]);
      for (const m of src.matchAll(/\b(?:process\.)?env\.([A-Z][A-Z0-9_]+)\b/g)) known.add(m[1]);
    }
  }
  return known.size > 0 ? known : null;
}

function loadRepoPorts(root) {
  if (!fs.existsSync(path.join(root, 'infra/systemd/gatetest-web.service')) || !fs.existsSync(path.join(root, 'scripts/deploy/tick.sh'))) return null;
  try {
    const truth = docTruth.bindTruth(root);
    const ports = new Set(STANDARD_INFRA_PORTS);
    if (truth && truth.tickPort) ports.add(String(truth.tickPort));
    return ports;
  } catch (err) { return err ? null : null; } // error-ok — skip port check if deploy layout differs
}

const loadAllowReferences = (root) => (path.resolve(root) === REPO_ROOT
  ? new Set((docTruth.NOT_IN_THIS_TREE || []).map((e) => `${e.doc}|${e.cited}`)) : null);

function formatHuman(result) {
  const head = result.status === 'passed' ? `STALE-DOC CHECK: PASSED (checkedDocs=${result.checkedDocs})`
    : result.status === 'found' ? `STALE-DOC CHECK: FOUND (${result.findings.length} finding(s), checkedDocs=${result.checkedDocs})`
      : `STALE-DOC CHECK: NOT CHECKED (checkedDocs=${result.checkedDocs})`;
  const lines = [head, ...result.findings.map((f) => `  [${f.rule}] ${f.message}`), ...result.notChecked.map((n) => `  [not_checked] ${n.doc}: ${n.reason}`)];
  return `${lines.join('\n')}\n`;
}

function runCli(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`${opts.error}\nusage: node scripts/ops/stale-doc-check.js [--json] [--root <dir>] [--manifest <path>]\n`); return 2; }
  const result = checkStaleDocs({
    root: opts.root, manifestPath: opts.manifestPath, graceDays: opts.graceDays,
    knownEnvVars: loadRepoEnvVars(opts.root), knownPorts: loadRepoPorts(opts.root), allowReferences: loadAllowReferences(opts.root),
  });
  process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatHuman(result));
  return result.status === 'passed' ? 0 : result.status === 'found' ? 1 : 2;
}

if (require.main === module) process.exitCode = runCli(process.argv.slice(2));

module.exports = { parseArgs, loadRepoEnvVars, loadRepoPorts, loadAllowReferences, formatHuman, runCli };
