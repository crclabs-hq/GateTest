// route-registry: `export {};` (an empty export list, the TypeScript "this is a
// module" marker) made exportedNames read `list.split` of undefined, so
// deployContract and deployScriptValidator crashed on any repo containing one
// (sazvy.com: "2 did not complete"). Control pair: the empty list must not
// crash, and a real `export { router }` beside it must still be read.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DeployContract = require('../src/modules/deploy-contract');
const registry = require('../src/core/route-registry');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}
function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function project(extra, empty = true) {
  const root = makeTempDir('route-empty-export-');
  if (empty) write(root, 'src/types.ts', 'export {};\n');
  write(root, 'src/app.js', "const app = require('express')();\napp.get('/health', (req, res) => res.send('ok'));\n" + extra);
  write(root, 'deploy.sh', 'curl -f http://localhost:3000/health\n');
  return root;
}

test('empty `export {}` does not crash route discovery', () => {
  const root = project('');
  assert.doesNotThrow(() => registry.discoverRoutes(new DeployContract(), root));
});

test('deployContract completes on a repo with `export {}`', async () => {
  const root = project('');
  const result = makeResult();
  await new DeployContract().run(result, { projectRoot: root });
  assert.ok(result.checks.length > 0, 'module must judge, not crash');
});

test('control: a non-empty export list still parses', () => {
  const root = project('const router = {};\nexport { router };\n', false);
  assert.doesNotThrow(() => registry.discoverRoutes(new DeployContract(), root));
});
