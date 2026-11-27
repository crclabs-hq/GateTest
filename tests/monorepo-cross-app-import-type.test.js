'use strict';

// monorepo-constraints:cross-app must not fire on type-only imports (erased at
// build time; the tRPC `import type { AppRouter }` client pattern, Tallrig
// #9956), and its finding id keys on the target app dir, not the package scope.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MonorepoConstraints = require('../src/modules/monorepo-constraints');

describe('monorepo cross-app type-only imports', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mono-ty-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const w = (rel, c) => { const f = path.join(tmp, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof c === 'string' ? c : JSON.stringify(c)); };
  const crossApp = async (line, scope = '@tallrig') => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp);
    w('package.json', { workspaces: ['apps/*'] });
    w('apps/api/package.json', { name: `${scope}/api` });
    w('apps/web/package.json', { name: `${scope}/web`, dependencies: { [`${scope}/api`]: 'workspace:*' } });
    w('apps/web/src/a.ts', line.replaceAll('SCOPE', scope) + '\n');
    const checks = [];
    const result = { addCheck(n, p, d) { checks.push({ name: n, passed: p, ...(d || {}) }); } };
    await new MonorepoConstraints().run(result, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } });
    return checks.filter((c) => !c.passed && c.name.startsWith('monorepo-constraints:cross-app:'));
  };

  it('FIRES: value import across apps', async () => {
    assert.equal((await crossApp("import { db } from 'SCOPE/api';")).length, 1);
  });
  it('FIRES: mixed import { type X, y }', async () => {
    assert.equal((await crossApp("import { type AppRouter, db } from 'SCOPE/api';")).length, 1);
  });
  it('FIRES: require() across apps', async () => {
    assert.equal((await crossApp("const { db } = require('SCOPE/api');")).length, 1);
  });
  it('QUIET: import type', async () => {
    assert.equal((await crossApp("import type { AppRouter } from 'SCOPE/api/trpc';")).length, 0);
  });
  it('QUIET: all-type named import', async () => {
    assert.equal((await crossApp("import { type A, type B } from 'SCOPE/api';")).length, 0);
  });
  it('QUIET: export type ... from', async () => {
    assert.equal((await crossApp("export type { AppRouter } from 'SCOPE/api';")).length, 0);
  });
  it('FIRES: type import then a value import of the same app on one line', async () => {
    assert.equal((await crossApp("import { type X } from 'SCOPE/api'; import { y } from 'SCOPE/api';")).length, 1);
  });
  it('FIRES: import type default then a value import on one line', async () => {
    assert.equal((await crossApp("import type X from 'SCOPE/api'; import { y } from 'SCOPE/api';")).length, 1);
  });
  it('FIRES: import type then require on one line', async () => {
    assert.equal((await crossApp("import type { X } from 'SCOPE/api'; const y = require('SCOPE/api');")).length, 1);
  });
  it('FIRES: { type as y } is a value binding named type', async () => {
    assert.equal((await crossApp("import { type as y } from 'SCOPE/api'")).length, 1);
  });
  it('FIRES: { type } and { type, y } are value specifiers', async () => {
    assert.equal((await crossApp("import { type } from 'SCOPE/api';")).length, 1);
    assert.equal((await crossApp("import { type, y } from 'SCOPE/api';")).length, 1);
  });
  it('QUIET: import type * as ns', async () => {
    assert.equal((await crossApp("import type * as ns from 'SCOPE/api';")).length, 0);
  });
  it('QUIET: type specifiers with aliases and a trailing comment', async () => {
    assert.equal((await crossApp("import { type A as B, type as as C } from 'SCOPE/api'; // note")).length, 0);
  });
  it('one id per (file, target app): several imports collapse, so suppressing it hides later ones', async () => {
    const f = await crossApp("import { a } from 'SCOPE/api';\nimport { b } from 'SCOPE/api/x';");
    assert.equal(f.length, 2);
    assert.equal(f[0].name, f[1].name);
  });
  it('id is stable when the workspace scope is renamed', async () => {
    const a = await crossApp("import { db } from 'SCOPE/api';", '@vapron');
    const b = await crossApp("import { db } from 'SCOPE/api';", '@tallrig');
    assert.equal(a[0].name, b[0].name);
    assert.equal(a[0].name, 'monorepo-constraints:cross-app:apps/web/src/a.ts:api');
  });
});
