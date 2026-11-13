'use strict';

// <ForensicFindingsTable> renders every scan state. Control pair: the same
// component given real rows shows them; given none, says so, and a failed
// scan never reads as a pass.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const saved = {};

before(() => {
  installTsRequire();
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

function load() {
  const React = require(path.join(WEB, 'node_modules', 'react'));
  const { renderToStaticMarkup } = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));
  const mod = require(path.join(WEB, 'app', 'components', 'ForensicFindingsTable.tsx'));
  const render = (props) => renderToStaticMarkup(React.createElement(mod.default, props));
  return { mod, render };
}

const MODULES = [
  { name: 'forensicStub', status: 'failed', checks: 1, issues: 2, duration: 1, details: [
    'error: src/api/users.js:12 forensicStub:hollow-route route returns a constant',
    'warning: src/ui/Form.tsx:40 forensicStub:dead-ui-wire onClick handler is empty',
  ] },
  { name: 'errorSwallow', status: 'failed', checks: 1, issues: 1, duration: 1, details: ['warning: src/db.js:7 errorSwallow:empty-catch empty catch block'] },
  { name: 'lint', status: 'failed', checks: 1, issues: 1, duration: 1, details: ['error: src/x.js:1 unused variable'] },
];

describe('ForensicFindingsTable', () => {
  it('keeps only the forensic modules and reads rule id, file:line, severity', () => {
    const { mod } = load();
    const rows = mod.forensicRowsFromModules(MODULES);
    assert.equal(rows.length, 3, 'lint findings are not forensic rows');
    const hollow = rows.find((r) => r.ruleId === 'forensicStub:hollow-route');
    assert.ok(hollow);
    assert.equal(hollow.severity, 'error');
    assert.equal(hollow.file, 'src/api/users.js');
    assert.equal(hollow.line, 12);
    assert.ok(rows.some((r) => r.ruleId === 'errorSwallow:empty-catch'));
  });

  it('complete: header counts per severity in tabular-nums and one row per finding', () => {
    const { mod, render } = load();
    const html = render({ state: 'complete', rows: mod.forensicRowsFromModules(MODULES) });
    assert.match(html, /tabular-nums/);
    assert.match(html, /data-count="error"[^>]*>1</);
    assert.match(html, /data-count="warning"[^>]*>2</);
    assert.match(html, /forensicStub:hollow-route/);
    assert.match(html, /src\/api\/users\.js:12/);
  });

  it('complete with no rows says so', () => {
    const { render } = load();
    assert.match(render({ state: 'complete', rows: [] }), /No forensic findings/);
  });

  it('pending and scanning show progress, no counts, no table', () => {
    const { render } = load();
    for (const state of ['pending', 'scanning']) {
      const html = render({ state, rows: [] });
      assert.match(html, new RegExp(`data-state="${state}"`));
      assert.doesNotMatch(html, /data-count|<table/);
    }
  });

  it('failed is an alert that says it is not a pass, with the error', () => {
    const { render } = load();
    const html = render({ state: 'failed', rows: [], error: 'clone failed' });
    assert.match(html, /role="alert"/);
    assert.match(html, /clone failed/);
    assert.match(html, /not a pass/);
    assert.doesNotMatch(html, /No forensic findings/);
  });
});
