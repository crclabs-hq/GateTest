// GT-F.263: a dev script is named for what it is. date-fns
// `pkgs/tz/playground.mjs` printed 46 blocking console.log findings: the file
// is a playground, but the existing rule only knew `playground/` as a
// DIRECTORY. The file's own name tokens now go through the same definition
// (isIllustrationPath). Each FIRE row is the real shape beside the QUIET row.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');

async function severityOf(rel) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-clog-dev-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"pkg","version":"1.0.0","main":"lib/index.js"}\n');
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'function f(){ console.log("x"); }\nmodule.exports = f;\n');
    const checks = [];
    await new CodeQualityModule().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
    const hit = checks.find((c) => !c.passed && /console\.log/.test(c.id));
    return hit ? (hit.meta.severity || 'error') : 'none';
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('console.log — a dev script named for what it is (GT-F.263)', () => {
  for (const rel of ['pkgs/tz/playground.mjs', 'src/demo.js', 'tools/sandbox.ts', 'src/example.ts']) {
    it(`QUIET: ${rel} is not library code`, async () => {
      assert.strictEqual(await severityOf(rel), 'info');
    });
  }
  for (const rel of ['lib/index.js', 'lib/playgrounds.js', 'lib/exampleService.js', 'lib/sample.js', 'lib/demonstrate.js', 'src/lib/sandbox-runtime.js', 'src/lib/demo-mode.js', 'src/http/example_client.js', 'src/api/examples.controller.js', 'src/lib/sandbox.service.js', 'src/lib/demo.js', 'src/api/example.js', 'src/foo.example.js']) {
    it(`FIRE: ${rel} is library code and stays an error`, async () => {
      assert.strictEqual(await severityOf(rel), 'error');
    });
  }
});
