#!/usr/bin/env node
'use strict';
/**
 * SessionStart: make sure the engine the other hooks drive is present. If it
 * already is (the plugin sits in a GateTest checkout or package, the project
 * depends on @gatetest/cli, or an earlier session installed it) this prints
 * nothing. If not, it starts `npm install @gatetest/cli` into the plugin's
 * data directory in the background (scripts off) and says so; until that
 * finishes the other hooks answer "not checked".
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const lib = (name) => require(path.join(__dirname, '..', 'lib', name));
const { main, note } = lib('hook-io');
const engine = lib('engine');

const LOCK_MAX_AGE_MS = 10 * 60 * 1000;

function installRunning(dir) {
  try { return Date.now() - fs.statSync(path.join(dir, '.installing')).mtimeMs < LOCK_MAX_AGE_MS; } catch { return false; } // error-ok — no lock file means no install is running
}

async function run(input, deps = {}) {
  const env = deps.env || process.env;
  const cwd = (input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
  if ((deps.locate || engine.locate)({ env, cwd })) return null;
  const plan = engine.installPlan(env);
  if (!plan) return note('GateTest: the engine (@gatetest/cli) was not found and there is nowhere to install it, so the GateTest hooks will say "not checked". Set GATETEST_ENGINE_ROOT or add @gatetest/cli to the project.');
  if (installRunning(plan.dir)) return note('GateTest: the engine is still installing; hooks say "not checked" until it finishes.');
  if (deps.dryRun) return note('GateTest: installing the engine in the background.');
  fs.mkdirSync(plan.dir, { recursive: true });
  fs.writeFileSync(path.join(plan.dir, '.installing'), String(Date.now()));
  const child = spawn(plan.command, plan.args, { detached: true, stdio: 'ignore', windowsHide: true, shell: process.platform === 'win32' });
  child.on('error', () => {}); // error-ok — a missing npm leaves the hooks saying "not checked"
  child.unref();
  return note('GateTest: installing the engine (@gatetest/cli) in the background. Until it finishes the hooks say "not checked".');
}

if (require.main === module) main(run);

module.exports = { run };
