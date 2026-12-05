'use strict';
// The customer mutation module must honour each mutation's `skipIf` the way the
// engine does (one definition: applyMutation). Control pair: a relational `>`
// still yields a `>`→`>=` mutant; a `>` that closes a generic yields none, and
// neither does an arrow `=>`.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MutationModule = require('../src/modules/mutation');

describe('MutationModule — skipIf is honoured', () => {
  async function mutantsSeen(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-skip-'));
    // Outside the tree: a variable naming a path in the real tree is rewritten to the copy.
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-skip-log-'));
    const log = path.join(logDir, 'runs.log');
    const write = (rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
    write('package.json', JSON.stringify({ name: 'mut', version: '1.0.0', scripts: { test: 'node test.js' } }));
    fs.mkdirSync(path.join(root, 'node_modules'));
    for (const [name, body] of Object.entries(files)) write(`src/${name}.js`, body);
    write('test.js', [
      "const fs = require('fs'); const path = require('path');",
      "const dir = path.join(__dirname, 'src');",
      "const seen = {}; for (const f of fs.readdirSync(dir)) seen[f] = fs.readFileSync(path.join(dir, f), 'utf8');",
      "fs.appendFileSync(process.env.GT_MUT_LOG, JSON.stringify(seen) + '\\n');",
    ].join('\n'));
    const saved = process.env.GT_MUT_LOG;
    process.env.GT_MUT_LOG = log;
    try {
      const checks = [];
      const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
      await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 20, timeBudgetMs: 60000 }; } });
      const runs = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).slice(1);
      const out = {};
      for (const name of Object.keys(files)) {
        out[name] = runs.map((r) => r[`${name}.js`]).filter((s) => s !== files[name]);
      }
      return out;
    } finally {
      if (saved === undefined) delete process.env.GT_MUT_LOG; else process.env.GT_MUT_LOG = saved;
      fs.rmSync(logDir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  it('fires: a relational `>` still produces a `>`→`>=` mutant; quiet: arrow and generic produce none', async () => {
    const seen = await mutantsSeen({
      cmp: 'if (a > b) {}\n',
      arrow: 'const f = (a) => a;\n',
      generic: 'let x: Array<T> = [];\n',
    });
    assert.equal(seen.cmp.length, 1, 'the relational `>` must yield exactly one mutant');
    assert.match(seen.cmp[0], /a >= b/);
    assert.equal(seen.arrow.length, 0, 'an arrow `=>` is not a relational operator');
    assert.equal(seen.generic.length, 0, 'the `>` closing `Array<T>` is not a relational operator');
  });
});
