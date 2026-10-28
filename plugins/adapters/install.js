#!/usr/bin/env node
'use strict';
/**
 * One-command install of the GateTest hooks into another AI agent.
 *
 *   node plugins/adapters/install.js <cursor|codex|gemini|windsurf> [--user] [--dir <project>] [--dry-run] [--uninstall]
 *   npx gatetest-agent-hooks <agent> ...        (from a project that has @gatetest/cli installed)
 *
 * It writes the agent's own hook config (e.g. .cursor/hooks.json) pointing at
 * that agent's adapter. It MERGES: anything already in the file stays as it is,
 * only GateTest's own entries are added, replaced or (--uninstall) removed.
 * Running it twice changes nothing. A file it cannot parse is left untouched
 * and reported, never overwritten.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mergeHooks } = require('./lib/merge');

const AGENTS = ['cursor', 'codex', 'gemini', 'windsurf'];
const loadConfig = (agent) => require(`./${agent}/config`);

function readExisting(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { raw: null, value: {} };
    throw new Error(`cannot read ${file} (${e.code || e.message}); not modified`);
  }
  const bom = raw.charCodeAt(0) === 0xfeff;
  const text = bom ? raw.slice(1) : raw;
  let value;
  try { value = text.trim() ? JSON.parse(text) : {}; } catch (e) {
    throw new Error(`cannot parse ${file} as JSON (${e.message}); not modified. Fix the file or merge the hooks by hand (see plugins/adapters/README.md).`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} does not hold a JSON object; not modified`);
  return { raw, value, bom, crlf: text.includes('\r\n') };
}

/** Write next to the target then rename, so a crash never leaves half a config. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.gatetest-${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * @returns {{ agent, file, action: 'created'|'updated'|'unchanged'|'removed'|'absent', notes: string[] }}
 */
function install(agent, { dir = process.cwd(), user = false, home = os.homedir(), dryRun = false, uninstall = false, hookJs } = {}) {
  if (!AGENTS.includes(agent)) throw new Error(`unknown agent "${agent}"; choose one of ${AGENTS.join(', ')}`);
  const cfg = loadConfig(agent);
  const file = cfg.file({ dir: path.resolve(dir), user, home });
  const current = readExisting(file);
  const ours = uninstall ? {} : cfg.table(hookJs);
  const hooks = mergeHooks(current.value.hooks, ours, cfg);
  const next = { ...current.value };
  if (!uninstall) for (const [k, v] of Object.entries(cfg.defaults)) if (!(k in next)) next[k] = v;
  if (Object.keys(hooks).length || 'hooks' in current.value) next.hooks = hooks;
  if (JSON.stringify(next) === JSON.stringify(current.value) && current.raw !== null) {
    return { agent, file, action: uninstall ? 'absent' : 'unchanged', notes: uninstall ? [] : cfg.after() };
  }
  if (uninstall && current.raw === null) return { agent, file, action: 'absent', notes: [] };
  let text = `${JSON.stringify(next, null, 2)}\n`;
  if (current.crlf) text = text.replace(/\n/g, '\r\n');
  if (current.bom) text = `﻿${text}`;
  if (!dryRun) writeAtomic(file, text);
  const action = uninstall ? 'removed' : current.raw === null ? 'created' : 'updated';
  return { agent, file, action, notes: uninstall ? [] : cfg.after(), dryRun };
}

function parseArgs(argv) {
  const opts = { agent: null, user: false, dryRun: false, uninstall: false, dir: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--user') opts.user = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--uninstall') opts.uninstall = true;
    else if (a === '--dir') { opts.dir = argv[i + 1]; i += 1; if (!opts.dir) throw new Error('--dir needs a path'); }
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (!opts.agent) opts.agent = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return opts;
}

const USAGE = `Usage: gatetest-agent-hooks <${AGENTS.join('|')}> [--user] [--dir <project>] [--dry-run] [--uninstall]

Writes the agent's hook config (project level, or --user for your own) so the agent
is blocked from finishing with a stub, a skipped test or a secret, and from committing
or pushing one. Merges with what is already there; running it twice changes nothing.
`;

function cli(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { process.stdout.write(USAGE); return 0; }
  try {
    const opts = parseArgs(argv);
    if (!opts.agent) { process.stderr.write(USAGE); return 1; }
    const hookJs = require(`./${opts.agent}/protocol`).HOOK;
    if (!opts.uninstall && /[\\/]_npx[\\/]/.test(hookJs)) {
      throw new Error(`this copy of GateTest lives in a temporary npx cache (${hookJs}), which is cleaned up and would leave the hooks pointing at nothing. Install it first (npm install --save-dev @gatetest/cli) and run: npx gatetest-agent-hooks ${opts.agent}`);
    }
    const r = install(opts.agent, opts);
    const verb = { created: 'Created', updated: 'Updated', unchanged: 'Already up to date:', removed: 'Removed GateTest hooks from', absent: 'Nothing to remove in' }[r.action];
    process.stdout.write(`${r.dryRun ? '[dry run, nothing written] ' : ''}${verb} ${r.file}\n`);
    for (const n of r.notes) process.stdout.write(`  ${n}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`GateTest: ${err.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = cli(process.argv.slice(2));

module.exports = { install, cli, parseArgs, AGENTS };
