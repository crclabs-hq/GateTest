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
const { fixture, walk, created, withArtifactEnv, rm } = require('./helpers/report-dir-fixtures');

let mcp;
before(async () => { mcp = await import('../bin/gatetest-mcp.mjs'); });

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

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
      await withArtifactEnv({}, () => {
        const s = paths.resolveVisualStorage(root);
        assert.equal(s.baselineDir, path.join(root, '.gatetest', 'visual-baselines'));
        assert.equal(s.artifactDir, s.baselineDir);
        assert.equal(paths.resolveVisualStorage(root, { baselineDir: '/x/b' }).baselineDir, '/x/b');
      });
      await withArtifactEnv({ GATETEST_REPORT_DIR: out }, () => {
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
      await withArtifactEnv({}, async () => {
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
      await withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => {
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
      await withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => {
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
      await withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => {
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
      await withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => {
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

// ---------------------------------------------------------------------------
// visualRegression — baselines and per-run PNGs, per flag
// (independent review, 2026-10-16: at 53349124 this module still wrote its
// baseline and current/diff PNGs into <project>/.gatetest/visual-baselines
// whatever --report-dir or --no-artifacts said)
// ---------------------------------------------------------------------------

describe('visualRegression — baselines and current/diff PNGs per flag', () => {
  it('default (control): baseline, current and diff under <project>/.gatetest/visual-baselines', async () => {
    const root = fixture('gt-m17-vr-default-');
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({}, async () => { checks = await twoVisualRuns(root); }));
      for (const f of ['example/desktop/index.png', 'example/desktop/current/index.png', 'example/desktop/diff/index.png']) {
        assert.ok(files.includes(`.gatetest/visual-baselines/${f}`), `${f} (got ${files.join(', ')})`);
      }
      assert.equal(checks[1].passed, false, 'control: the second run really diffed');
    } finally { rm(root); }
  });

  it('--report-dir OUT: ZERO files in the fixture; baseline, current and diff in OUT', async () => {
    const root = fixture('gt-m17-vr-rd-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-vr-out-'));
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      const got = walk(out);
      for (const f of ['example/desktop/index.png', 'example/desktop/current/index.png', 'example/desktop/diff/index.png']) {
        assert.ok(got.includes(`visual-baselines/${f}`), `${f} in OUT (got ${got.join(', ')})`);
      }
      assert.equal(checks[1].passed, false, 'the second run compared against the baseline it wrote to OUT');
    } finally { rm(root, out); }
  });

  it('a committed baseline in the project is still the one compared against under --report-dir', async () => {
    const root = fixture('gt-m17-vr-commit-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-vr-cout-'));
    try {
      const committed = path.join(root, '.gatetest', 'visual-baselines', 'example', 'desktop');
      fs.mkdirSync(committed, { recursive: true });
      fs.writeFileSync(path.join(committed, 'index.png'), solidPng(0));
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      assert.equal(checks[0].passed, false, 'run 1 (white) differs from the committed (black) baseline');
      assert.equal(checks[1].passed, true, 'run 2 (black) matches it');
      assert.equal(walk(out).includes('visual-baselines/example/desktop/index.png'), false, 'no second baseline was made');
    } finally { rm(root, out); }
  });

  it('--no-artifacts: ZERO files anywhere, and a route with no baseline is NOT CHECKED, never a pass', async () => {
    const root = fixture('gt-m17-vr-none-');
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written under --no-artifacts: ${files.join(', ')}`);
      for (const c of checks) {
        assert.equal(c.passed, false, 'not a pass');
        assert.equal(c.notChecked, true, 'said, as not checked');
        assert.match(c.message, /^Not checked: .*no baseline/);
      }
    } finally { rm(root); }
  });
});
