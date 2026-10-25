'use strict';
// Preload (`node --require`) for tests that need @babel/* to be missing:
// every @babel/* specifier fails to resolve with MODULE_NOT_FOUND, exactly
// as on an install without Babel. Used by tests/ast-fixer-availability.test.js.
const Module = require('node:module');

const original = Module._resolveFilename;
Module._resolveFilename = function resolveWithoutBabel(request, ...rest) {
  if (typeof request === 'string' && request.startsWith('@babel/')) {
    const err = new Error(`Cannot find module '${request}' (blocked by tests/helpers/block-babel-preload.js)`);
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  return original.call(this, request, ...rest);
};
