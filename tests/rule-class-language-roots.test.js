'use strict';

// =============================================================================
// Rule CLASS ids keep the per-language ids (`rust:unwrap`), the module-level
// `<module>:not-checked` and the one-segment ids (`api-routes-no-cache`). Before
// this, universal-checker's `${spec.name}:${p.name}:...` root was not a table root,
// so every per-language id (22% of fired findings) dropped to null. The privacy
// property is unchanged: a customer value in ANY position never passes.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { classRuleId, isClassRuleId } = require('../src/core/rule-class-id');
const { ruleIdentity } = require('../src/core/rule-identity');
const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
const { BUILT_IN_MODULES } = require('../src/core/registry');

const SENTINEL = 'CUSTOMERSEG';

describe('rule class ids: language roots', () => {
  it('the ids that dominated the dropped telemetry keep their module:rule class (positive control)', () => {
    for (const id of ['rust:unwrap', 'kotlin:not-null-assert', 'go:ignored-error', 'swift:force-unwrap', 'ruby:rescue-all']) {
      const full = ruleIdentity({ name: `${id}:src/lib/main.x:12`, file: 'src/lib/main.x' });
      assert.strictEqual(classRuleId(full), id, id);
    }
  });

  it('every pattern of every language spec, and its summary, is a class id', () => {
    let n = 0;
    for (const [lang, spec] of Object.entries(LANGUAGE_SPECS)) {
      assert.strictEqual(classRuleId(`${lang}:summary`), `${lang}:summary`);
      for (const p of spec.patterns) { n += 1; assert.strictEqual(classRuleId(`${lang}:${p.name}`), `${lang}:${p.name}`, `${lang}:${p.name}`); }
    }
    assert.ok(n > 20, 'the control iterated real patterns');
  });

  it('a customer value in every position under a language root never passes', () => {
    for (const [lang, spec] of Object.entries(LANGUAGE_SPECS)) {
      const p = spec.patterns[0].name;
      assert.strictEqual(classRuleId(`${lang}:${SENTINEL}`), lang, `${lang}: value in the rule position`);
      assert.strictEqual(classRuleId(`${lang}:${p}:${SENTINEL}`), `${lang}:${p}`, `${lang}:${p}: value after the rule`);
      assert.strictEqual(classRuleId(`${lang}:${SENTINEL}:${p}`), lang, `${lang}: a known rule behind a value is dropped with it`);
      assert.strictEqual(classRuleId(`${lang}:summary:${SENTINEL}`), `${lang}:summary`);
      assert.strictEqual(classRuleId(`${lang}:${p}:${SENTINEL}:${p}`), `${lang}:${p}`);
    }
  });

  it('a name that is not a language spec is not a root (negative control)', () => {
    assert.strictEqual(classRuleId('cobol:unwrap'), null);
    assert.strictEqual(classRuleId(`${SENTINEL}:unwrap`), null);
  });

  it('<module>:not-checked is a class id for every registered module, and nothing after it passes', () => {
    for (const name of Object.keys(BUILT_IN_MODULES)) {
      assert.strictEqual(classRuleId(`${name}:not-checked`), `${name}:not-checked`, name);
      assert.strictEqual(classRuleId(`${name}:not-checked:${SENTINEL}`), `${name}:not-checked`, name);
    }
    for (const id of ['ciParamValidator:not-checked', 'zodSchemaPresence:not-checked']) assert.ok(isClassRuleId(id), id);
  });

  it('one-segment ids are class ids; a value appended is dropped', () => {
    for (const id of ['api-routes-no-cache', 'express-static-no-cache']) {
      assert.strictEqual(classRuleId(id), id);
      assert.strictEqual(classRuleId(`${id}:${SENTINEL}`), id);
    }
    assert.strictEqual(classRuleId(SENTINEL), null);
  });
});
