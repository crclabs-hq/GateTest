'use strict';

// The /playground result's two honesty decisions, proven by RENDERING (the
// page's old source-text pin did not survive a restructure):
//   a cut run (GT-3.12)        -> the cut notice and NO grade ("not checked", never "/100")
//   a fallback-scanner run     -> the cannot-tell notice and NO grade
//   control: a full engine run -> a grade with its score and NO notice
// The grade itself comes from the one definition, lib/scan-grade.js.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const { computeScanGrade } = require(path.join(APP, 'lib', 'scan-grade.js'));
const saved = {};
let React, render, V;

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
  V = require(path.join(APP, 'playground', '_components', 'ResultVerdict.tsx'));
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

const MODULES = [{ name: 'syntax', status: 'passed' }, { name: 'lint', status: 'passed' }];
const COUNTS = { blocking: 0, held: 0, warning: 1, info: 0 };

// Render exactly what the page renders for a result: the notices, then the ring.
function draw(verdict, { partial = null, engine = 'cli', engineNote } = {}) {
  const cut = V.cutOf(partial);
  const fromFallback = V.notEngine(engine);
  const el = (C, p) => React.createElement(C, p);
  return render(React.createElement(React.Fragment, null,
    el(V.VerdictNotices, { notEngine: fromFallback, engineNote, cut }),
    el(V.GradeRing, { grade: verdict.grade, score: verdict.score, color: verdict.gradeColor, notEngine: fromFallback, animating: false })));
}

describe('playground result: cut runs and fallback runs carry no grade', () => {
  const cutInfo = { status: 'PARTIAL', sentence: 'Partial: the time budget ran out before every module started.' };

  it('a cut run shows the notice and its sentence, and no grade', () => {
    const verdict = computeScanGrade({ modules: MODULES, counts: COUNTS, engineUsed: 'cli', cut: cutInfo });
    const out = draw(verdict, { partial: cutInfo });
    assert.match(out, /data-engine-verdict="cut"/);
    assert.match(out, /Partial scan/);
    assert.ok(out.includes('the time budget ran out before every module started'));
    assert.match(out, /not checked/);
    assert.doesNotMatch(out, /\/100/);
  });

  it('a run with nothing checked says not checked, not a pass', () => {
    const cut = { status: 'NOT_CHECKED', sentence: 'Nothing ran.' };
    const verdict = computeScanGrade({ modules: [], counts: {}, engineUsed: 'cli', cut });
    const out = draw(verdict, { partial: cut });
    assert.match(out, /Not checked/);
    assert.doesNotMatch(out, /\/100/);
  });

  it('a fallback-scanner run shows the cannot-tell notice and no grade, even if the payload carries one', () => {
    const out = draw({ grade: 'A', score: 97, gradeColor: '#22c55e' }, { engine: 'runTier' });
    assert.match(out, /data-engine-verdict="not-engine"/);
    assert.doesNotMatch(out, /97\/100/);
    assert.doesNotMatch(out, />A</);
    assert.match(out, />—</);
  });

  it('a cut run drops the "rest are not in the free suite" line; a full run keeps it', () => {
    const el = (cut) => React.createElement(V.ModulesRanNote, { ran: 4, total: 125, cut: V.cutOf(cut), suiteLabel: 'free suite' });
    assert.equal(render(el({ status: 'PARTIAL', sentence: 's' })), '');
    assert.equal(render(el(null)).replace(/<!-- -->/g, ''), '<p class="text-xs text-muted">4 of 125 modules ran. The rest are not in the free suite.</p>');
    assert.equal(render(React.createElement(V.ModulesRanNote, { ran: 4, total: undefined, cut: null, suiteLabel: 'x' })), '');
  });

  it('CONTROL: a full engine run shows a grade with its score and neither notice', () => {
    const verdict = computeScanGrade({ modules: MODULES, counts: COUNTS, engineUsed: 'cli', cut: null });
    const out = draw(verdict);
    assert.doesNotMatch(out, /data-engine-verdict/);
    assert.match(out, new RegExp(`${verdict.score}/100`));
    assert.equal(V.cutOf(undefined), null);
    assert.equal(V.cutOf({ status: 'COMPLETE' }), null);
    assert.equal(V.notEngine('cli'), false);
    assert.equal(V.notEngine(undefined), false);
  });
});
