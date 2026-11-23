'use strict';
/**
 * One repo, one noSlop run, for a whole table of cases (the added-line gate judges every added line of every
 * added file in one pass, so a table of 500 cases costs one git repo and one module run, not 500).
 * `scanFiles([[rel, text], ...])` commits the files on top of a base commit and returns Map<rel, banned-line findings>.
 * `rel` must be unique within a table.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./tmp-dir');
const NoSlopModule = require('../../src/modules/no-slop');
const { GateTestConfig } = require('../../src/core/config');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

/** A JSDoc block holding `lines`, then a statement, so the lines are comment text to the masker. */
const doc = (...lines) => `/**\n${lines.map((l) => ` * ${l}`).join('\n')}\n */\nexport const x = 1;\n`;

async function scanFiles(files) {
  const root = makeTempDir('gt-noslop-table-');
  git(root, 'init', '-q', '-b', 'trunk');
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
  for (const [rel, text] of files) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  const cfg = Object.assign(new GateTestConfig(root), { _runnerOptions: { against: 'base' } });
  await new NoSlopModule().run(result, cfg);
  const byFile = new Map(files.map(([rel]) => [rel, []]));
  for (const c of result.checks) if (c.name.startsWith('noSlop:banned-line:') && byFile.has(c.file)) byFile.get(c.file).push(c);
  return byFile;
}

module.exports = { git, doc, scanFiles };
