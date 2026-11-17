'use strict';
/**
 * Contract test for the scan-outcome feed (ADR-019). The schema lives in ONE
 * file (docs/contracts/scan-outcome.v1.schema.json); the fixture beside it is
 * what the Merjax sender's own contract test reuses. No JSON-schema library is
 * a dependency, so this validates the subset the schema uses and fails loud on
 * any keyword it does not implement (no silent pass).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'docs', 'contracts');
const schema = JSON.parse(fs.readFileSync(path.join(DIR, 'scan-outcome.v1.schema.json'), 'utf8'));
const fixture = JSON.parse(fs.readFileSync(path.join(DIR, 'scan-outcome.v1.json'), 'utf8'));

const KNOWN = new Set(['$schema', '$id', 'title', 'type', 'required', 'properties', 'enum', 'const',
  'pattern', 'minimum', 'maxItems', 'minItems', 'items', 'allOf', 'if', 'then']);

function typeOk(t, v) {
  if (t === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
  if (t === 'array') return Array.isArray(v);
  if (t === 'integer') return Number.isInteger(v);
  return typeof v === t;
}

function validate(s, v, at, errs) {
  for (const k of Object.keys(s)) if (!KNOWN.has(k)) throw new Error(`unsupported schema keyword ${k}`);
  if (s.type && !typeOk(s.type, v)) { errs.push(`${at}: not ${s.type}`); return; }
  if ('const' in s && v !== s.const) errs.push(`${at}: not ${JSON.stringify(s.const)}`);
  if (s.enum && !s.enum.includes(v)) errs.push(`${at}: not in enum`);
  if (s.pattern && !new RegExp(s.pattern).test(v)) errs.push(`${at}: pattern`);
  if (s.minimum !== undefined && v < s.minimum) errs.push(`${at}: below minimum`);
  if (s.minItems !== undefined && Array.isArray(v) && v.length < s.minItems) errs.push(`${at}: too few items`);
  if (s.maxItems !== undefined && Array.isArray(v) && v.length > s.maxItems) errs.push(`${at}: too many items`);
  if (s.items && Array.isArray(v)) v.forEach((x, i) => validate(s.items, x, `${at}[${i}]`, errs));
  if (s.required && typeOk('object', v)) for (const r of s.required) if (!(r in v)) errs.push(`${at}.${r}: required`);
  if (s.properties && typeOk('object', v)) {
    for (const [k, sub] of Object.entries(s.properties)) if (k in v) validate(sub, v[k], `${at}.${k}`, errs);
  }
  for (const a of s.allOf || []) {
    const probe = [];
    validate(a.if, v, at, probe);
    if (probe.length === 0) validate(a.then, v, at, errs);
  }
}

const check = (ev) => { const e = []; validate(schema, ev, '$', e); return e; };

test('fixture covers every outcome once and has three invalid examples', () => {
  const outcomes = schema.properties.outcome.enum;
  assert.deepStrictEqual(fixture.valid.map((x) => x.event.outcome).sort(), [...outcomes].sort());
  assert.strictEqual(fixture.invalid.length, 3);
  assert.strictEqual(fixture.schema, 'scan-outcome.v1.schema.json');
});

for (const x of fixture.valid) {
  test(`valid: ${x.name}`, () => assert.deepStrictEqual(check(x.event), []));
}
for (const x of fixture.invalid) {
  test(`invalid: ${x.name}`, () => assert.ok(check(x.event).length > 0, `expected rejection: ${x.violates}`));
}

test('control: a missing required field is rejected and an unsupported keyword throws', () => {
  const ev = { ...fixture.valid[0].event };
  delete ev.sha;
  assert.ok(check(ev).length > 0);
  assert.throws(() => validate({ oneOf: [] }, {}, '$', []), /unsupported schema keyword/);
});
