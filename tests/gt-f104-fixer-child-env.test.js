'use strict';

/** GT-F.104: the AI CI fixer's children run the repository's own code, so they never get our credentials. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('the fixer\'s gate and git children never see the AI key or a token', () => {
  const core = require('../lib/ai-ci-fixer-core');
  const SECRETS = { ANTHROPIC_API_KEY: 'sk-x', GITHUB_TOKEN: 'ghs_x', GH_TOKEN: 'g', CRON_SECRET: 'c', CI_FIX_RECONCILE_TOKEN: 'r', GATETEST_GITHUB_TOKEN: 't' };
  it('every spawn path passes childEnv: secrets gone, PATH still arrives', () => {
    const saved = { ...process.env };
    Object.assign(process.env, SECRETS);
    const seen = [];
    const runner = (cmd, args, opts) => { seen.push(opts.env); return { status: 1, stdout: '', stderr: '' }; };
    try {
      core.runGate('.', { runner }); core.git(['status'], '.', { runner }); core.runReportGate('.', { runner, files: ['a.js'] });
    } finally { for (const k of Object.keys(SECRETS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    assert.equal(seen.length, 3);
    for (const env of seen) {
      for (const k of Object.keys(SECRETS)) assert.equal(env[k], undefined, `${k} must not reach a child`);
      assert.equal(env.PATH, process.env.PATH, 'control: PATH still arrives');
    }
  });
  it('control: an ordinary variable passes through and a real child sees neither the key nor PATH loss', () => {
    const { spawnSync } = require('node:child_process');
    const env = core.childEnv({ ...process.env, ANTHROPIC_API_KEY: 'sk-x', FOO: 'bar' });
    const out = spawnSync(process.execPath, ['-e', 'process.stdout.write([process.env.ANTHROPIC_API_KEY, process.env.FOO, !!process.env.PATH].join(","))'], { encoding: 'utf-8', env }).stdout;
    assert.equal(out, ',bar,true');
  });
});
