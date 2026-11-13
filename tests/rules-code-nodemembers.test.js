'use strict';
// Item 11: aiHallucination flags a call to a member a Node built-in does not have (checked against the running Node).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const AiHallucination = require('../src/modules/ai-hallucination');

async function methodFindings(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-ah-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x' }));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const names = [];
    await new AiHallucination().run({ addCheck: (n, p) => { if (p === false && n.includes(':method:')) names.push(n.replace(/^.*:(L\d+)$/, '$1')); } }, { projectRoot: root });
    return names;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('aiHallucination Node built-in members (item 11)', () => {
  it('flags a member the module does not have', async () => {
    assert.deepStrictEqual(await methodFindings("const fs = require('fs');\nfs.readFileAsync('x');\n"), ['L2']);
    assert.deepStrictEqual(await methodFindings("import path from 'node:path';\nconst p = path.joinAll('a', 'b');\n"), ['L2']);
    assert.deepStrictEqual(await methodFindings("const crypto = require('crypto');\ncrypto.makeHash('sha1');\n"), ['L2']);
    assert.deepStrictEqual(await methodFindings("import * as os from 'os';\nconsole.log(os.cpuCount());\n"), ['L2']);
  });

  it('stays quiet for members that exist, in both namespaces', async () => {
    const real = "const fs = require('fs');\nfs.readFileSync('x'); fs.promises.readFile('y'); fs.existsSync('z');\nconst path = require('node:path');\npath.join('a'); path.posix.join('b'); path.sep;\n";
    assert.deepStrictEqual(await methodFindings(real), []);
  });

  it('stays quiet for augmented, reassigned, shadowed and re-declared bindings', async () => {
    for (const src of [
      "const fs = require('fs');\nconst { promisify } = require('util');\nfs.readFileAsync = promisify(fs.readFile);\nfs.readFileAsync('x');\n",
      "const fs = require('fs');\nObject.assign(fs, { extra() {} });\nfs.extra();\n",
      "let fs = require('fs');\nfs = require('graceful-fs');\nfs.gracefulify();\n",
      "const path = require('path');\nfunction f(path) {\n  return path.customThing();\n}\n",
      "const fs = require('fs');\nitems.forEach((fs) => fs.whatever());\n",
      "const fs = require('fs');\n// fs.readFileAsync('x') in a comment\nconst s = 'fs.readFileAsync';\n",
      "const fs = require('fs'); // hallucination-ok\nfs.readFileAsync('x'); // hallucination-ok\n",
      // feature detection: the author expects the member may be absent
      "const fs = require('fs');\nfs.foo?.('x');\n",
      "const fs = require('fs');\nif (typeof fs.foo === 'function') fs.foo('x');\n",
      "const fs = require('fs');\nconst f = fs.foo || fallback;\nf('x');\nfs.foo('y');\n",
      "const util = require('util');\nif (util.styleTextX) util.styleTextX('a');\n",
      // the binding is the RESULT of a call on the module, not the module
      "const child = require('child_process').spawn('ls');\nchild.stdout.once('data', f);\nchild.kill();\n",
      "const src = require('fs').readFileSync('x', 'utf8');\nsrc.match(/a/);\n",
    ]) {
      assert.deepStrictEqual(await methodFindings(src), [], src);
    }
  });

  it('a probe in one function does not silence a real call in another', async () => {
    const src = "const fs = require('fs');\nfunction a() {\n  if (typeof fs.foo === 'function') fs.foo('x');\n}\nfunction b() {\n  fs.foo('y');\n}\n";
    assert.deepStrictEqual(await methodFindings(src), ['L6']);
    const inline = "const fs = require('fs');\nfunction a() {\n  fs.foo?.('x');\n  fs.foo('z');\n}\n";
    assert.deepStrictEqual(await methodFindings(inline), []);
  });

  it('a hallucinated child_process method is flagged, a real one is not (static export table)', async () => {
    const src = "const child_process = require('child_process');\nchild_process.execFileAsync('ls');\nchild_process.execFileSync('ls');\nchild_process.spawn('ls');\n";
    assert.deepStrictEqual(await methodFindings(src), ['L2']);
  });

  it('the static child_process table covers every export of the running Node', async () => {
    const real = Object.keys(require('child_process'));
    const src = `const child_process = require('child_process');\n${real.map((k) => `void child_process.${k};`).join('\n')}\n`;
    assert.deepStrictEqual(await methodFindings(src), []);
  });

  it('control: the same call without a probe still fires', async () => {
    assert.deepStrictEqual(await methodFindings("const fs = require('fs');\nfs.foo('x');\n"), ['L2']);
  });

  it('does not double-report a name the invented-method table already catches', async () => {
    assert.deepStrictEqual(await methodFindings("const fs = require('fs');\nfs.readAllFiles('x');\n"), ['L2']);
  });
});
