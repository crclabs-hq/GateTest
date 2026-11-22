'use strict';

// The website scan result names a module by its customer label, never its camelCase id.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MODULE_LABELS, moduleLabel } = require('../website/app/lib/module-labels');

function webSuite() {
  const src = fs.readFileSync(path.join(__dirname, '../src/core/config.js'), 'utf8');
  const start = src.indexOf('    web: [');
  const block = src.slice(start, src.indexOf(']', start));
  return [...block.matchAll(/^\s*'([A-Za-z]+)'/gm)].map((m) => m[1]);
}

test('every module of the web suite has a customer label that is not its id', () => {
  const suite = webSuite();
  assert.ok(suite.length >= 15, 'the suite parse found the modules');
  for (const id of suite) {
    assert.ok(Object.prototype.hasOwnProperty.call(MODULE_LABELS, id), `${id} needs a label in website/app/lib/module-labels.js`);
    assert.notEqual(moduleLabel(id), id);
    assert.doesNotMatch(moduleLabel(id), /[a-z][A-Z]/, id);
  }
});
test('an unknown id is humanised, never printed raw (control pair)', () => {
  assert.equal(moduleLabel('someNewCheck'), 'Some new check');
  assert.equal(moduleLabel('webHeaders'), 'Security headers');
  assert.equal(moduleLabel(undefined), 'Check');
});
test('the result components print labels, not ids', () => {
  for (const f of ['url-scan-flow-cards.tsx', 'url-scan-flow-progress.tsx']) {
    const t = fs.readFileSync(path.join(__dirname, '../website/app/components', f), 'utf8');
    assert.match(t, /moduleLabel\(/, f);
  }
});
