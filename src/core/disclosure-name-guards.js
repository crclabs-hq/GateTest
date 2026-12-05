'use strict';
// `error.name === 'ValidationError'` narrows only when the subject is the
// caught error itself and the name is a validation-library type, whose message
// is text about the caller's own input (`item.name === 'Admin'`, 'TypeError' and
// 'SequelizeDatabaseError' narrow nothing).
const VALIDATION_NAMES = new Set(['ZodError', 'ValidationError', 'YupValidationError', 'JoiValidationError', 'ValidatorError', 'ArkError']);
const NAME_TEST_RE = /(?<![\w$.])([\w$]+)\.name\s*===?\s*['"]([A-Z][\w$]*)['"]/g;
function nameGuards(text, lines, i, isCaughtError) {
  return [...text.matchAll(NAME_TEST_RE)]
    .filter((m) => VALIDATION_NAMES.has(m[2]) && isCaughtError(m[1], lines, i))
    .map((m) => m[2]);
}

module.exports = { nameGuards, VALIDATION_NAMES };
