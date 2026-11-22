'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../website/app/components/url-scan-flow-cards.tsx'), 'utf8');

test('HealthScoreCard takes its band from completenessOf, never green when partial', () => {
  assert.match(src, /completenessOf/);
  assert.match(src, /partial \? PARTIAL_COLORS/);
  assert.match(src, /noGrade \? NO_GRADE_COLORS/);
  assert.match(src, /completeness\.label/);
});

test('complete state still uses the grade palette (control)', () => {
  assert.match(src, /GRADE_COLORS\[grade\]/);
});

test('"Passed" is never said over a failing grade', () => {
  assert.match(src, /grade === "D" \|\| grade === "F" \? "" : "Passed, "/);
});
