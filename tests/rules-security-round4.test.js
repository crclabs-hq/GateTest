'use strict';
// Fourth review: one-hop imports cannot be tricked by symlinks, special files or
// size; a list that is mutated is not closed; an async predicate is a Promise.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

function fired(method, root) {
  const checks = [];
  new SecurityModule()[method](root, { addCheck(n, p, m) { checks.push({ n, p, ...m }); } });
  return checks.filter((c) => !c.p);
}
const handler = (imp, guard) => `const fs = require('fs');\n${imp}\napp.get('/f', (req, res) => {\n  ${guard}\n  fs.readFile('/data/' + req.query.name, cb);\n});\n`;
const LIST = "const ALLOWED = ['a.txt', 'b.txt'];\nmodule.exports = { ALLOWED };\n";
const GUARD = 'if (!ALLOWED.includes(req.query.name)) return res.sendStatus(404);';
const IMPORT = "const { ALLOWED } = require('./lib');";

describe('one-hop import resolution is contained by the REAL path', () => {
  it('QUIET: a plain file, and a symlink to a file INSIDE the root', () => {
    const root = makeTempDir('gt-hop-');
    try {
      fs.writeFileSync(path.join(root, 'lib.js'), LIST);
      fs.writeFileSync(path.join(root, 'h.js'), handler(IMPORT, GUARD));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 0, 'plain');
      fs.renameSync(path.join(root, 'lib.js'), path.join(root, 'real_lib.js'));
      fs.symlinkSync(path.join(root, 'real_lib.js'), path.join(root, 'lib.js'));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 0, 'symlink inside the root');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('FIRES: a symlink to a file OUTSIDE the root is not read', () => {
    const outside = makeTempDir('gt-hop-out-');
    const root = makeTempDir('gt-hop-');
    try {
      fs.writeFileSync(path.join(outside, 'secret_list.js'), LIST);
      fs.symlinkSync(path.join(outside, 'secret_list.js'), path.join(root, 'lib.js'));
      fs.writeFileSync(path.join(root, 'h.js'), handler(IMPORT, GUARD));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  it('FIRES: a target over 200 KB, a directory, a FIFO', () => {
    const root = makeTempDir('gt-hop-');
    try {
      fs.writeFileSync(path.join(root, 'h.js'), handler(IMPORT, GUARD));
      fs.writeFileSync(path.join(root, 'lib.js'), LIST + '// pad\n'.repeat(30000));
      assert.ok(fs.statSync(path.join(root, 'lib.js')).size > 200 * 1024);
      assert.strictEqual(fired('_checkPathTraversal', root).length, 1, '201 KB+');
      fs.rmSync(path.join(root, 'lib.js'));
      fs.mkdirSync(path.join(root, 'lib.js'));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 1, 'directory');
      fs.rmSync(path.join(root, 'lib.js'), { recursive: true });
      if (os.platform() !== 'win32') {
        cp.execFileSync('mkfifo', [path.join(root, 'lib.js')]);
        assert.strictEqual(fired('_checkPathTraversal', root).length, 1, 'FIFO');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('FIRES: a relative path that climbs out of the project root', () => {
    const base = makeTempDir('gt-hop-base-');
    try {
      const root = path.join(base, 'proj');
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(base, 'lib.js'), LIST);
      fs.writeFileSync(path.join(root, 'h.js'), handler("const { ALLOWED } = require('../lib');", GUARD));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('a literal allow-list that the file later mutates is not closed', () => {
  const trial = (lib) => {
    const root = makeTempDir('gt-closed-');
    try {
      fs.writeFileSync(path.join(root, 'lib.js'), lib);
      fs.writeFileSync(path.join(root, 'h.js'), handler(IMPORT, GUARD));
      return fired('_checkPathTraversal', root).length;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  it('QUIET: read-only uses (has, includes, Object.freeze)', () => {
    assert.strictEqual(trial("const ALLOWED = ['a'];\nObject.freeze(ALLOWED);\nconsole.log(ALLOWED.includes('a'));\nmodule.exports = { ALLOWED };\n"), 0);
  });
  it('FIRES: .push, .add, .unshift, .splice, index assignment, Object.assign, reassignment, passed whole', () => {
    for (const mut of ['ALLOWED.push(process.env.X);', 'ALLOWED.unshift(x);', 'ALLOWED.splice(0, 0, x);', 'ALLOWED[ALLOWED.length] = x;',
      'Object.assign(ALLOWED, extra);', 'ALLOWED = load();', 'register(ALLOWED);', 'register(a, ALLOWED, b);']) {
      assert.strictEqual(trial(`let ALLOWED = ['a'];\n${mut}\nmodule.exports = { ALLOWED };\n`), 1, mut);
    }
    assert.strictEqual(trial("const ALLOWED = new Set(['a']);\nfunction allow(x) { ALLOWED.add(x); }\nmodule.exports = { ALLOWED };\n"), 1, '.add');
  });
  it('the same rule for a list declared in the SAME file', () => {
    const root = makeTempDir('gt-closed-');
    try {
      fs.writeFileSync(path.join(root, 'h.js'), handler("const ALLOWED = ['a.txt'];\nALLOWED.push(process.env.X);", GUARD));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 1);
      fs.writeFileSync(path.join(root, 'h.js'), handler("const ALLOWED = ['a.txt'];", GUARD));
      assert.strictEqual(fired('_checkPathTraversal', root).length, 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('an async predicate is a Promise: a guard only when awaited', () => {
  const run = (def, guard, asyncHandler = false) => {
    const root = makeTempDir('gt-async-');
    try {
      fs.writeFileSync(path.join(root, 'h.js'), `${def}\napp.get('/f', ${asyncHandler ? 'async ' : ''}(req, res) => {\n  ${guard}\n  fs.readFile('/data/' + req.query.name, cb);\n});\n`);
      return fired('_checkPathTraversal', root).length;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  const body = 'return !p.includes("..") && p.startsWith("/data/");';
  it('FIRES without await; QUIET with await', () => {
    for (const def of [`async function ok(p) { ${body} }`, `const ok = async (p) => { ${body} };`]) {
      assert.strictEqual(run(def, 'if (!ok(req.query.name)) return;'), 1, def);
      assert.strictEqual(run(def, 'if (!(await ok(req.query.name))) return;', true), 0, def);
    }
    // A function that builds a Promise by hand cannot be analysed even when awaited: it never proves anything.
    const manual = 'function ok(p) { return new Promise((r) => r(!p.includes("..") && p.startsWith("/data/"))); }';
    assert.strictEqual(run(manual, 'if (!ok(req.query.name)) return;'), 1);
    assert.strictEqual(run(manual, 'if (!(await ok(req.query.name))) return;', true), 1);
    assert.strictEqual(run(`function ok(p) { ${body} }`, 'if (!ok(req.query.name)) return;'), 0, 'a sync predicate still guards');
  });
  it('an async assert is a guard only when awaited', () => {
    const def = 'async function assertSafe(p) { if (p.includes("..")) throw new Error("x"); }';
    assert.strictEqual(run(def, 'assertSafe(req.query.name);'), 1);
    assert.strictEqual(run(def, 'await assertSafe(req.query.name);', true), 0);
  });
});

describe('smaller misses', () => {
  const run = (def, call) => {
    const root = makeTempDir('gt-small-');
    try {
      fs.writeFileSync(path.join(root, 'h.js'), `${def}\napp.get('/f', (req, res) => {\n  if (!ok(${call})) return;\n  fs.readFile('/data/' + req.query.name, cb);\n});\n`);
      return fired('_checkPathTraversal', root).length;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  it('FIRES: the checked parameter is overwritten before the check', () => {
    assert.strictEqual(run('function ok(p) { p = "/data/x"; return p.startsWith("/data/"); }', 'req.query.name'), 1);
    assert.strictEqual(run('function ok(p) { p += ""; p = p.trim(); return !p.includes(".."); }', 'req.query.name'), 1);
    assert.strictEqual(run('function ok(p) { return !p.includes(".."); }', 'req.query.name'), 0, 'control');
  });
  it('FIRES: the trusted root is a parameter supplied from the request', () => {
    const def = 'function ok(p, r) { return p.startsWith(r); }';
    assert.strictEqual(run(def, 'req.query.name, req.query.root'), 1);
    assert.strictEqual(run(def, "req.query.name, '/data/'"), 0, 'a constant root is fine');
  });
  it('FIRES: `||` of two checks that are each insufficient; `&&` keeps one sufficient conjunct', () => {
    assert.strictEqual(run('function ok(p) { return !p.includes("..") || p.startsWith("/data/"); }', 'req.query.name'), 1);
    assert.strictEqual(run('function ok(p) { return (!p.includes("..") && p.startsWith("/data/")) || (!p.includes("..") && p.startsWith("/tmp/")); }', 'req.query.name'), 0);
    assert.strictEqual(run('function ok(p) { return inside(p) && !p.includes(".."); }', 'req.query.name'), 0);
  });
});
