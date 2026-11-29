'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const { extractImportedSymbols } = require('../src/core/vex-reachability');

const MODULE = path.join(__dirname, '..', 'src', 'core', 'vex-reachability.js');

// Runs the walk in a child with a hard kill so a regression to the infinite
// loop fails this test instead of hanging the suite.
function walkInChild(content, opts = {}) {
  const script = `const v=require(${JSON.stringify(MODULE)});`
    + `const r=v.extractImportedSymbols([{path:'a.php',content:${JSON.stringify(content)}}],${JSON.stringify(opts)});`
    + 'console.log(JSON.stringify({status:r.status,parsed:r.parsedFiles,nc:r.notChecked,pk:[...r.packages.keys()]}));';
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { timeout: 10000, encoding: 'utf8' }));
}

describe('PHP walk: trait-adaptation blocks terminate (WooCommerce/Yoast hang)', () => {
  it('FIRE: `use T { a as b; }` terminates and the file is parsed', () => {
    const r = walkInChild('<?php\nclass A { use T { a as b; } }\n');
    assert.equal(r.status, 'checked');
    assert.equal(r.parsed, 1);
    assert.deepEqual(r.nc, []);
  });

  it('FIRE: insteadof, visibility change and nested braces terminate', () => {
    const src = '<?php\nclass A {\n  use T1, T2 { T1::x insteadof T2; T2::x as protected y; }\n  use T3 { z as private; }\n}\n';
    const r = walkInChild(src);
    assert.equal(r.status, 'checked');
    assert.deepEqual(r.nc, []);
  });

  it('FIRE: a real import after a trait block is still extracted', () => {
    const src = '<?php\nuse Acme\\Mail\\Transport;\nclass A { use T { a as b; } function f() { Transport::sendRaw($x); } }\n';
    const r = extractImportedSymbols([{ path: 'a.php', content: src }]);
    assert.ok(r.packages.has('acme/mail'));
    assert.ok(r.packages.get('acme/mail'));
  });

  it('QUIET: a trait block is not mistaken for an import (no package registered)', () => {
    const r = extractImportedSymbols([{ path: 'a.php', content: '<?php\nclass A { use T { a as b; } }\n' }]);
    assert.equal(r.packages.size, 0);
  });

  it('QUIET: group use `use A\\B\\{C, D as E};` still registers its imports', () => {
    const r = extractImportedSymbols([{ path: 'a.php', content: '<?php\nuse Acme\\Mail\\{Transport, Sender as S};\n' }]);
    assert.ok(r.packages.has('acme/mail'));
    assert.equal(r.parsedFiles, 1);
  });

  it('FIRE: `use Foo\\Bar;` immediately after a trait block is registered (no skipped token)', () => {
    const r = extractImportedSymbols([{ path: 'a.php', content: '<?php\nclass A { use T { a as b; }\nuse Foo\\Bar; }\n' }]);
    assert.ok(r.packages.has('foo/bar'));
    const r2 = extractImportedSymbols([{ path: 'b.php', content: '<?php\nclass A { use T { a as b; } use Foo\\Bar; }\n' }]);
    assert.ok(r2.packages.has('foo/bar'));
  });

  it('QUIET: a bare trait list with an adaptation block registers no package', () => {
    const r = extractImportedSymbols([{ path: 'a.php', content: '<?php\nclass X { use A, B { A::x insteadof B; B::x as y; } }\n' }]);
    assert.equal(r.packages.size, 0);
    assert.equal(r.parsedFiles, 1);
  });

  it('NOT CHECKED: a file exceeding the step budget reports a reason, never parsed, never hangs', () => {
    const r = extractImportedSymbols(
      [{ path: 'big.php', content: '<?php\nuse Acme\\Mail\\Transport;\nclass A { use T { a as b; } }\n' }],
      { phpStepBudget: 1 },
    );
    assert.equal(r.parsedFiles, 0);
    assert.equal(r.status, 'not_checked');
    assert.equal(r.notChecked.length, 1);
    assert.equal(r.notChecked[0].file, 'big.php');
    assert.match(r.notChecked[0].reason, /step budget/);
  });
});
