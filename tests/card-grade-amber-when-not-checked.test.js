'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../website/app/components/url-scan-flow-cards.tsx'), 'utf8');

test('HealthScoreCard takes its band from completenessOf, never green when partial', () => {
  assert.match(src, /completenessForCard/);
  // the Tailwind band choice has one home (gradeBandClasses, url-scan-flow-types.ts)
  assert.match(src, /gradeBandClasses\(grade, completeness\.state\)/);
  assert.match(src, /completeness\.label/);
});

function loadTypes() {
  const ts = require(path.join(__dirname, '../website/node_modules/typescript'));
  const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../website/app/components/url-scan-flow-types.ts'), 'utf8'), { compilerOptions: { module: 'commonjs', target: 'es2020' } }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', 'require', code)(m, m.exports, require);
  return m.exports;
}

test('complete state still uses the grade palette (control)', () => {
  const { gradeBandClasses, GRADE_COLORS } = loadTypes();
  assert.equal(gradeBandClasses('B', 'complete'), GRADE_COLORS.B);
});

test('"Passed" is never said over a failing grade', () => {
  // the wording has one home (health-score.js partialPhrase); the card imports it
  assert.match(src, /partialPhrase\(grade, completeness\.notCheckedCount\)/);
  const { partialPhrase } = require('../website/app/lib/health-score');
  assert.equal(partialPhrase('F', 2), '2 not checked');
  assert.equal(partialPhrase('B', 2), 'Passed, 2 not checked');
});

// ── real render of the component (react-dom/server) ─────────────────────────
const Module = require('node:module');
const wsite = path.join(__dirname, '../website');
const ts = require(path.join(wsite, 'node_modules/typescript'));
const React = require(path.join(wsite, 'node_modules/react'));
const { renderToString } = require(path.join(wsite, 'node_modules/react-dom/server'));

function loadCards() {
  const stub = (n) => ({ [n]: () => null });
  const origLoad = Module._load;
  const origTsx = Module._extensions['.tsx'];
  const origTs = Module._extensions['.ts'];
  const compile = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText, f);
  Module._extensions['.tsx'] = compile;
  Module._extensions['.ts'] = compile;
  Module._load = function (req, parent, isMain) {
    if (/FindingWrong$/.test(req)) return stub('FindingWrong');
    if (/SalesGate$/.test(req)) return { ...stub('SalesGate'), ...stub('SalesClosedNote') };
    // The site's "@/" import alias (tsconfig paths) is Next's to resolve; this loader maps it to website/.
    if (req.startsWith('@/')) return origLoad.call(this, path.join(wsite, req.slice(2)), parent, isMain);
    if (req === 'react' || req.startsWith('react/')) return origLoad.call(this, path.join(wsite, 'node_modules', req), parent, isMain);
    return origLoad.apply(this, arguments);
  };
  try { return require('../website/app/components/url-scan-flow-cards.tsx'); }
  finally { Module._load = origLoad; Module._extensions['.tsx'] = origTsx; if (origTs) Module._extensions['.ts'] = origTs; }
}
const { HealthScoreCard } = loadCards();
const html = (p) => renderToString(React.createElement(HealthScoreCard, { score: 78, grade: 'B', summary: 's', ...p }));

test('render: partial with no totalModules is amber "1 not checked", never "Not checked" (old result)', () => {
  const h = html({ notCheckedModules: ['a11y'] });
  assert.match(h, /1 not checked/);
  assert.match(h, /Passed, 1 not checked/);
  assert.match(h, /bg-amber-500/);
  assert.doesNotMatch(h, /No grade/);
  assert.match(h, /Grade B/);
});
test('render: page-content beside every module is partial, counted twice-free', () => {
  const h = html({ totalModules: 2, notCheckedModules: ['a', 'page-content', 'a'] });
  assert.match(h, /2 not checked/);
  assert.match(h, /Grade B/);
});
test('render: complete is green-palette with no not-checked text (control)', () => {
  const h = html({});
  assert.match(h, /Grade B/);
  assert.match(h, /bg-teal|bg-emerald|bg-green|bg-lime/);
  assert.doesNotMatch(h, /not checked/);
});
test('render: nothing ran (every module not checked) has no grade', () => {
  const h = html({ totalModules: 2, notCheckedModules: ['a', 'b'] });
  assert.match(h, /No grade/);
  assert.doesNotMatch(h, /Grade B/);
});
test('render: partial D/F keeps rose, not amber', () => {
  const h = renderToString(React.createElement(HealthScoreCard, { score: 30, grade: 'F', summary: 's', notCheckedModules: ['x'] }));
  assert.match(h, /bg-rose-500/);
  assert.doesNotMatch(h, /bg-amber-500/);
});
