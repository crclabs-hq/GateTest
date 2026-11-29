'use strict';

// The TypeScript parser is what reads every .ts/.tsx/.mts file for the AST/CFG provers. It was an optional
// peer, so `npm install @gatetest/cli` into an empty directory had no `typescript` and 640 of vite's files
// reported `parser_unavailable` (NOT CHECKED). It is a runtime dependency now.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

describe('typescript ships with the CLI', () => {
  it('is a runtime dependency, not an optional peer', () => {
    assert.match(String(pkg.dependencies.typescript || ''), /^\^?\d/, 'typescript must be in dependencies');
    assert.equal(pkg.peerDependencies && pkg.peerDependencies.typescript, undefined);
    assert.equal(pkg.peerDependenciesMeta && pkg.peerDependenciesMeta.typescript, undefined);
  });

  it('control: when typescript is resolvable a .ts file is analysed, not parser_unavailable', (t) => {
    let ts = null;
    try { ts = require('typescript'); } catch { ts = null; }
    if (!ts) { t.skip('typescript is not installed in this checkout; the declaration test above is the guard'); return; }
    const { analyzeJsTaint } = require('../src/core/cfg-taint');
    assert.equal(analyzeJsTaint('export const f = (a: string): string => a;\n', 'x.ts').status, 'analyzed');
  });
});
