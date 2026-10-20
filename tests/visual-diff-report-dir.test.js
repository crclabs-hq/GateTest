'use strict';

/**
 * `get_visual_diff` reads where the visualRegression module writes.
 *
 * Independent review of Gluecron #6511 (2026-10-16), blocking item 4: the
 * module resolves its storage through report-paths.js `resolveVisualStorage`
 * and, under `GATETEST_REPORT_DIR`, records baselines and the per-run
 * current/diff PNGs in `<report-dir>/visual-baselines`. The MCP tool
 * hardcoded `<project>/.gatetest/visual-baselines`, so after a regression it
 * answered "No visual baselines found ... Run the visualRegression module
 * first" — a false "nothing recorded" for a recorded regression.
 *
 * Every case runs the real module (browser double) and then the real tool.
 * The default case is the control: the tool answered it before this fix and
 * must still answer it, so the report-dir cases are not a probe that is blind.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const paths = require('../src/core/report-paths');
const { solidPng, twoVisualRuns } = require('./helpers/visual-regression-doubles');

let mcp;
before(async () => { mcp = await import('../bin/gatetest-mcp.mjs'); });

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rm = (...dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); };

async function withEnv(vars, fn) {
  const keys = [paths.ENV_REPORT_DIR, paths.ENV_NO_ARTIFACTS];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const textOf = (res) => res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const hasImage = (res) => res.content.some((c) => c.type === 'image');
const commit = (root, level) => {
  const dir = path.join(root, '.gatetest', 'visual-baselines', 'example', 'desktop');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.png'), solidPng(level));
};
const ask = (root, extra = {}) => mcp.handleGetVisualDiff({ path: root, route: '/', ...extra });

describe('resolveVisualStorage — the one definition', () => {
  it('default: baseline and artifacts are the same dir; a report dir moves only the artifacts', async () => {
    const root = tmp('gt-vd-def-');
    const out = tmp('gt-vd-defout-');
    try {
      await withEnv({}, () => {
        const s = paths.resolveVisualStorage(root);
        assert.equal(s.baselineDir, path.join(root, '.gatetest', 'visual-baselines'));
        assert.equal(s.artifactDir, s.baselineDir);
        assert.equal(paths.resolveVisualStorage(root, { baselineDir: '/x/b' }).baselineDir, '/x/b');
      });
      await withEnv({ GATETEST_REPORT_DIR: out }, () => {
        const s = paths.resolveVisualStorage(root);
        assert.equal(s.baselineDir, path.join(root, '.gatetest', 'visual-baselines'), 'committed input never moves');
        assert.equal(s.artifactDir, path.join(out, 'visual-baselines'));
      });
    } finally { rm(root, out); }
  });
});

describe('get_visual_diff follows the module’s storage', () => {
  it('default (control): the tool shows the regression the module just recorded', async () => {
    const root = tmp('gt-vd-ctl-');
    try {
      await withEnv({}, async () => {
        const checks = await twoVisualRuns(root);
        assert.equal(checks[1].passed, false, 'control: the module really diffed');
        const res = await ask(root);
        assert.ok(hasImage(res), textOf(res));
        assert.match(textOf(res), /composite/);
        assert.ok(hasImage(await ask(root, { panel: 'diff' })));
      });
    } finally { rm(root); }
  });

  it('GATETEST_REPORT_DIR=OUT: the module records in OUT and the tool finds baseline, current and diff there', async () => {
    const root = tmp('gt-vd-rd-');
    const out = tmp('gt-vd-rdout-');
    try {
      await withEnv({ GATETEST_REPORT_DIR: out }, async () => {
        const checks = await twoVisualRuns(root);
        assert.equal(checks[1].passed, false, 'the module reported the regression');
        assert.ok(fs.existsSync(path.join(out, 'visual-baselines', 'example', 'desktop', 'diff', 'index.png')), 'and recorded it in OUT');
        const res = await ask(root);
        assert.doesNotMatch(textOf(res), /No visual baselines found/);
        assert.ok(hasImage(res), textOf(res));
        assert.match(textOf(res), /composite/, 'baseline | current | diff, not the baseline alone');
        for (const panel of ['baseline', 'current', 'diff']) {
          assert.ok(hasImage(await ask(root, { panel })), `${panel} panel`);
        }
        assert.deepEqual(fs.readdirSync(root), [], 'nothing written into the checkout');
      });
    } finally { rm(root, out); }
  });

  it('a baseline committed in the project plus current/diff in OUT are both found', async () => {
    const root = tmp('gt-vd-commit-');
    const out = tmp('gt-vd-commitout-');
    try {
      commit(root, 0);
      await withEnv({ GATETEST_REPORT_DIR: out }, async () => {
        await twoVisualRuns(root);
        const res = await ask(root);
        assert.ok(hasImage(res), textOf(res));
        assert.match(textOf(res), /composite/);
        assert.equal(fs.existsSync(path.join(out, 'visual-baselines', 'example', 'desktop', 'index.png')), false, 'no second baseline was made');
      });
    } finally { rm(root, out); }
  });

  it('GATETEST_NO_ARTIFACTS=1 and nothing committed: Not checked, said — not a bare "run the module first"', async () => {
    const root = tmp('gt-vd-none-');
    try {
      await withEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => {
        await twoVisualRuns(root);
        const res = await ask(root);
        assert.equal(hasImage(res), false);
        assert.match(textOf(res), /Not checked: artifacts are off in this process/);
      });
    } finally { rm(root); }
  });

  it('GATETEST_NO_ARTIFACTS=1 with a committed baseline: the baseline, plus "Not recorded" — never a silent "no change"', async () => {
    const root = tmp('gt-vd-nonebase-');
    try {
      commit(root, 255);
      await withEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => {
        const res = await ask(root);
        assert.ok(hasImage(res), textOf(res));
        assert.match(textOf(res), /Not recorded: artifacts are off in this process/);
        assert.match(textOf(res), /NOT a "no change" result/);
        const diff = await ask(root, { panel: 'diff' });
        assert.equal(hasImage(diff), false);
        assert.match(textOf(diff), /does not exist yet.*Not recorded/s);
      });
    } finally { rm(root); }
  });
});
