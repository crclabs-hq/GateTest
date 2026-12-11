'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const FINISH_URL = pathToFileURL(path.join(ROOT, 'scripts', 'bakeoff-finish.mjs')).href;
const SCOREBOARD = JSON.parse(fs.readFileSync(path.join(ROOT, 'artifacts', 'bakeoff-scoreboard.json'), 'utf8'));
const EXPECTED_TOOLS = ['gatetest', 'semgrep', 'opengrep', 'bandit', 'gosec'];

describe('bake-off scoreboard shape (GT-S.32): CHECKED + command, or NOT_CHECKED + reason', () => {
  it('the committed scoreboard passes validateScoreboardShape and lists every tool', async () => {
    const { validateScoreboardShape } = await import(FINISH_URL);
    assert.deepEqual(validateScoreboardShape(SCOREBOARD), []);
    assert.deepEqual(SCOREBOARD.tools.map((t) => t.tool), EXPECTED_TOOLS);
  });

  it('every tool row carries the command that measured it, and every NOT_CHECKED row a reason', () => {
    for (const t of SCOREBOARD.tools) {
      assert.ok(String(t.command || '').trim(), `${t.tool}: no command`);
      for (const r of t.perRepo || []) {
        if (r.status === 'NOT_CHECKED') assert.ok(String(r.reason || '').trim(), `${t.tool}/${r.repo}: empty reason`);
      }
      if (t.status === 'NOT_CHECKED') assert.ok(String(t.reason || '').trim(), `${t.tool}: empty reason`);
    }
  });

  it('the blocking rate is labelled as a repo-block rate and matches its inputs', () => {
    for (const t of SCOREBOARD.tools) {
      if (t.blockingFalsePositiveRate === null || t.blockingFalsePositiveRate === undefined) continue;
      assert.match(t.blockingFalsePositiveRateBasis, /not a judged false-positive rate/);
      const clean = t.perRepo.filter((r) => r.status === 'CHECKED' && r.category === 'clean-control');
      const blocked = clean.filter((r) => r.blockingFindings > 0).length;
      assert.equal(t.blockingFalsePositiveRate, Number((blocked / clean.length).toFixed(4)), `${t.tool} rate`);
    }
  });

  it('control: a row with no command, or NOT_CHECKED with an empty reason, is rejected', async () => {
    const { validateScoreboardShape } = await import(FINISH_URL);
    const bad = { tools: [
      { tool: 'a', status: 'CHECKED' },
      { tool: 'b', status: 'NOT_CHECKED', command: 'b --x', reason: '  ' },
      { tool: 'c', status: 'CHECKED', command: 'c', perRepo: [{ repo: 'r', status: 'NOT_CHECKED' }] },
    ] };
    const problems = validateScoreboardShape(bad);
    assert.equal(problems.length, 3);
  });

  it('control: a tool that analysed 0 files is NOT_CHECKED, one that analysed files stays CHECKED', async () => {
    const { markZeroCoverage } = await import(FINISH_URL);
    const row = (repo, filesScanned) => ({ repo, category: 'clean-control', language: 'js', status: 'CHECKED', verdict: 'PASSED', wallClockMs: 1, filesScanned, phpFilesScanned: 0, blockingFindings: 0, advisoryFindings: 0, totalFindings: 0, notCheckedCount: 0, crashes: 0 });
    const board = markZeroCoverage({ tools: [
      { tool: 'gosec', status: 'CHECKED', version: '2', perRepo: [row('a', 0), row('b', 0)] },
      { tool: 'bandit', status: 'CHECKED', version: '1', perRepo: [row('a', 0), row('b', 5)] },
    ] });
    const [gosec, bandit] = board.tools;
    assert.equal(gosec.status, 'NOT_CHECKED');
    assert.match(gosec.reason, /analysed 0 files/);
    assert.equal(bandit.status, 'CHECKED');
    assert.deepEqual(bandit.perRepo.map((r) => r.status), ['NOT_CHECKED', 'CHECKED']);
  });

  it('control: a carried row keeps its old numbers and is stamped with when it was measured', async () => {
    const { carryToolRow } = await import(FINISH_URL);
    const prior = { generatedAt: '2026-11-27T00:00:00.000Z', tools: [{ tool: 'gatetest', status: 'CHECKED', reposChecked: 8, perRepo: [] }] };
    const board = carryToolRow({ tools: [{ tool: 'gatetest', status: 'CHECKED', reposChecked: 4, perRepo: [] }, { tool: 'bandit', status: 'NOT_CHECKED', reason: 'x', perRepo: [] }] }, prior, 'gatetest');
    assert.equal(board.tools[0].reposChecked, 8);
    assert.equal(board.tools[0].measuredAt, '2026-11-27T00:00:00.000Z');
    assert.equal(board.tools[1].tool, 'bandit');
    assert.throws(() => carryToolRow({ tools: [] }, prior, 'nope'), /not in the prior/);
  });
});
