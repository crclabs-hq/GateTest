#!/usr/bin/env node
'use strict';

/**
 * CLI runner for the entitlement-gated No-Slop Stop hook (GT-F.143).
 * Exit codes (default / --json): 0 allowStop, 1 blocked/error, 2 usage error.
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluateNoSlopStopHook } = require('../../src/core/plugin-stop-noslop');

const USAGE = 'Usage: plugin-stop-noslop.js [--project <dir>] [--base <ref>] [--timeout <ms>] [--json | --hook] [--help]\n';

function parseArgs(argv) {
  const opts = { projectRoot: null, baseRef: null, timeoutMs: null, json: false, hook: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--hook') opts.hook = true;
    else if (a === '--project' && argv[i + 1]) opts.projectRoot = argv[++i];
    else if (a.startsWith('--project=')) opts.projectRoot = a.slice(10);
    else if (a === '--base' && argv[i + 1]) opts.baseRef = argv[++i];
    else if (a.startsWith('--base=')) opts.baseRef = a.slice(7);
    else if (a === '--timeout' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout=')) opts.timeoutMs = Number(a.slice(10));
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function readHookStdin(stdin = process.stdin) {
  if (!stdin || stdin.isTTY) return {};
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch (err) {
    return { stdinError: err.message };
  }
}

function formatHookOutput(result) {
  return result.allowStop
    ? { systemMessage: result.message }
    : { decision: 'block', reason: result.message };
}

async function main(argv = process.argv.slice(2), deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) { process.stdout.write(USAGE); return 0; }

  const hookInput = opts.hook ? (deps.hookInput || readHookStdin()) : {};
  if (opts.hook && hookInput && hookInput.stop_hook_active === true) return 0;

  const projectRoot = opts.projectRoot
    ? path.resolve(opts.projectRoot)
    : (hookInput && typeof hookInput.cwd === 'string' && hookInput.cwd ? path.resolve(hookInput.cwd) : process.cwd());

  const evaluate = deps.evaluateNoSlopStopHook || evaluateNoSlopStopHook;
  const result = await evaluate({
    projectRoot,
    baseRef: opts.baseRef || undefined,
    timeoutMs: Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : undefined,
    env: deps.env || process.env,
    entitlementCheck: deps.entitlementCheck,
    runNoSlopDiff: deps.runNoSlopDiff,
  });

  if (opts.hook) {
    process.stdout.write(`${JSON.stringify(formatHookOutput(result))}\n`);
    return 0;
  }
  process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.message}\n`);
  return result.allowStop ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`No-Slop Stop hook fatal error: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, formatHookOutput, main };
