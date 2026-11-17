'use strict';
// PR #8622, review f12ff098: the published list of everything the redos rewrite still reports below main.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Redos = require('../src/modules/redos');

async function scan(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rdd-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', rel), code);
    const out = { hits: [] };
    await new Redos().run({
      addCheck: (n, p, d = {}) => {
        if (p === false && !d.notChecked && /^redos:(?:nested-quantifier|overlapping-alternation):/.test(n)) out.hits.push(d.severity);
      },
    }, { projectRoot: root });
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The complete list of what head still reports below main (review f12ff098 asked for it published): 72 from
// probes redos-diff.js (25,116 cases) and 4 from the reviewer's gen.json (2,192 cases), all bare repeats with nothing
// after them. Each was timed linear at n=30, 1,000 and 10,000 in V8 and CPython (PR body); they are pinned here so the list
// a reviewer times is the list the code drops.
describe('round 8: the published downgrade list is exactly what head drops', () => {
  const DOWNGRADES = [
    [".js", "const r = new RegExp(\"(\\\\w+)+\");"],
    [".ts", "const r = new RegExp(\"(\\\\w+)+\");"],
    [".js", "const r = new RegExp(\"^(\\\\w+)+\");"],
    [".ts", "const r = new RegExp(\"^(\\\\w+)+\");"],
    [".js", "const r = new RegExp(\"(\\\\d+)*\");"],
    [".ts", "const r = new RegExp(\"(\\\\d+)*\");"],
    [".js", "const r = new RegExp(\"^(\\\\d+)*\");"],
    [".ts", "const r = new RegExp(\"^(\\\\d+)*\");"],
    [".js", "const r = new RegExp(\"([a-z]+)+\");"],
    [".ts", "const r = new RegExp(\"([a-z]+)+\");"],
    [".py", "re.match(r\"([a-z]+)+\", s)"],
    [".py", "re.match(\"([a-z]+)+\", s)"],
    [".py", "re.search(r\"([a-z]+)+\", s)"],
    [".py", "re.search(\"([a-z]+)+\", s)"],
    [".py", "re.findall(r\"([a-z]+)+\", s)"],
    [".py", "re.findall(\"([a-z]+)+\", s)"],
    [".py", "re.sub(r\"([a-z]+)+\", \"\", s)"],
    [".py", "re.sub(\"([a-z]+)+\", \"\", s)"],
    [".js", "const r = new RegExp(\"^([a-z]+)+\");"],
    [".ts", "const r = new RegExp(\"^([a-z]+)+\");"],
    [".py", "re.match(r\"^([a-z]+)+\", s)"],
    [".py", "re.match(\"^([a-z]+)+\", s)"],
    [".py", "re.search(r\"^([a-z]+)+\", s)"],
    [".py", "re.search(\"^([a-z]+)+\", s)"],
    [".py", "re.findall(r\"^([a-z]+)+\", s)"],
    [".py", "re.findall(\"^([a-z]+)+\", s)"],
    [".py", "re.sub(r\"^([a-z]+)+\", \"\", s)"],
    [".py", "re.sub(\"^([a-z]+)+\", \"\", s)"],
    [".js", "const r = new RegExp(\"(?:[abc]+)*\");"],
    [".ts", "const r = new RegExp(\"(?:[abc]+)*\");"],
    [".py", "re.match(r\"(?:[abc]+)*\", s)"],
    [".py", "re.match(\"(?:[abc]+)*\", s)"],
    [".py", "re.search(r\"(?:[abc]+)*\", s)"],
    [".py", "re.search(\"(?:[abc]+)*\", s)"],
    [".py", "re.findall(r\"(?:[abc]+)*\", s)"],
    [".py", "re.findall(\"(?:[abc]+)*\", s)"],
    [".py", "re.sub(r\"(?:[abc]+)*\", \"\", s)"],
    [".py", "re.sub(\"(?:[abc]+)*\", \"\", s)"],
    [".js", "const r = new RegExp(\"^(?:[abc]+)*\");"],
    [".ts", "const r = new RegExp(\"^(?:[abc]+)*\");"],
    [".py", "re.match(r\"^(?:[abc]+)*\", s)"],
    [".py", "re.match(\"^(?:[abc]+)*\", s)"],
    [".py", "re.search(r\"^(?:[abc]+)*\", s)"],
    [".py", "re.search(\"^(?:[abc]+)*\", s)"],
    [".py", "re.findall(r\"^(?:[abc]+)*\", s)"],
    [".py", "re.findall(\"^(?:[abc]+)*\", s)"],
    [".py", "re.sub(r\"^(?:[abc]+)*\", \"\", s)"],
    [".py", "re.sub(\"^(?:[abc]+)*\", \"\", s)"],
    [".js", "const r = new RegExp(\"(a|a)*\");"],
    [".ts", "const r = new RegExp(\"(a|a)*\");"],
    [".py", "re.match(r\"(a|a)*\", s)"],
    [".py", "re.match(\"(a|a)*\", s)"],
    [".py", "re.search(r\"(a|a)*\", s)"],
    [".py", "re.search(\"(a|a)*\", s)"],
    [".py", "re.findall(r\"(a|a)*\", s)"],
    [".py", "re.findall(\"(a|a)*\", s)"],
    [".py", "re.sub(r\"(a|a)*\", \"\", s)"],
    [".py", "re.sub(\"(a|a)*\", \"\", s)"],
    [".js", "const r = new RegExp(\"^(a|a)*\");"],
    [".ts", "const r = new RegExp(\"^(a|a)*\");"],
    [".py", "re.match(r\"^(a|a)*\", s)"],
    [".py", "re.match(\"^(a|a)*\", s)"],
    [".py", "re.search(r\"^(a|a)*\", s)"],
    [".py", "re.search(\"^(a|a)*\", s)"],
    [".py", "re.findall(r\"^(a|a)*\", s)"],
    [".py", "re.findall(\"^(a|a)*\", s)"],
    [".py", "re.sub(r\"^(a|a)*\", \"\", s)"],
    [".py", "re.sub(\"^(a|a)*\", \"\", s)"],
    [".js", "const r = new RegExp(\"(\\\\d|\\\\d+)*\");"],
    [".ts", "const r = new RegExp(\"(\\\\d|\\\\d+)*\");"],
    [".js", "const r = new RegExp(\"^(\\\\d|\\\\d+)*\");"],
    [".ts", "const r = new RegExp(\"^(\\\\d|\\\\d+)*\");"],
    [".py", "re.search(r'(?:[a-z]+)+', s)"],
    [".py", "re.search(r'(?:[0-9]+)+', s)"],
    [".py", "re.search(r'(?:[a-z0-9_]+)+', s)"],
    [".py", "re.search(r'(?:[A-Za-z]+)+', s)"],
  ];
  for (const [ext, code] of DOWNGRADES) {
    it(`drops ${ext} ${code}`, async () => {
      const pre = ext === '.py' ? 'import re\n' : '\n';
      assert.deepStrictEqual((await scan(`a${ext}`, `${pre}${code}\n`)).hits, []);
    });
  }
});
