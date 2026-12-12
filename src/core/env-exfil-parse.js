'use strict';

/**
 * ESTree parse for the environment-send rule (`src/core/env-exfil.js`): acorn
 * through the shared loader, TypeScript types stripped by the shared helper
 * first when the text is not plain JavaScript. A text neither parser accepts
 * is `{ ok: false }`, never an empty pass (the callers say "not checked").
 */

const { loadAcorn } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap } = require('./ts-strip-sourcemap');

const OPTS = {
  ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
};

function acornParse(acorn, code) {
  for (const sourceType of ['module', 'script']) {
    try { return acorn.parse(code, { ...OPTS, sourceType }); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
  }
  return null;
}

function parseEnvSource(code) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const plain = acornParse(acorn, code);
  if (plain) return { ok: true, program: plain };
  const stripped = stripTypeScriptWithSourceMap(code);
  if (!stripped.ok) return { ok: false, reason: stripped.reason };
  const program = acornParse(acorn, stripped.code);
  return program ? { ok: true, program } : { ok: false, reason: 'parse_error' };
}

module.exports = { parseEnvSource };
