'use strict';

// Free-scan progress: no live region on the per-module list (it announced every
// module), the count says "N of M" only when M is a total the stream gave, and
// the Copy button's tap target is 44 px high. Rendered, not grepped.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const sp = require(path.join(APP, 'lib', 'scan-progress.js'));
const saved = {};
let React, render, P, Copy;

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
  React = require(path.join(WEB, 'node_modules', 'react'));
  ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server')));
  P = require(path.join(APP, 'playground', '_components', 'ScanProgress.tsx'));
  Copy = require(path.join(APP, 'components', 'CopyButton.tsx')).default;
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const ended = (n) => ({ name: n, status: 'passed', checks: 1, issues: 0 });
function viewAfter(events) {
  let st = sp.initialProgress();
  for (const [e, d] of events) st = sp.reduceProgress(st, e, d);
  return sp.progressView(st);
}
const draw = (view) => render(React.createElement(P.ScanProgress, { view }));

describe('progress: honest count, no per-module live region', () => {
  it('a known total reads "N of M"; the module line is not a live region', () => {
    const view = viewAfter([['start', { modules: ['a', 'b', 'c', 'd'], freeModules: 4, totalModules: 10 }], ['module:end', ended('a')], ['module:end', ended('b')]]);
    const out = draw(view);
    assert.match(out, /Scanning\. 2 of 4 modules done\./);
    assert.match(out, /aria-valuetext="2 of 4 modules done"/);
    assert.doesNotMatch(out, /aria-live/);
  });
  it('no announced total reads "N modules done", never "N of N"', () => {
    const view = viewAfter([['module:end', ended('a')], ['module:end', ended('b')], ['module:end', ended('c')]]);
    const out = draw(view);
    assert.match(out, /Scanning\. 3 modules done\./);
    assert.doesNotMatch(out, /3 of 3/);
    assert.equal(P.progressCountText(1, 1), '1 module done');
  });
  it('CONTROL: the heading and the progressbar text still move with the count', () => {
    assert.equal(P.progressCountText(0, 4), '0 of 4 modules done');
    assert.equal(P.progressCountText(4, 4), '4 modules done');
  });
});

describe('Copy button tap target', () => {
  it('the label variant (the command block) is at least 44 px high; icon stays a compact control', () => {
    const label = render(React.createElement(Copy, { text: 'x', label: 'cmd', variant: 'label' }));
    assert.match(label, /min-h-11/);
    assert.doesNotMatch(label, /min-h-6/);
  });
});
