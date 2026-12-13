'use strict';

// Behaviour test for extractSha in /api/admin/triage/pipeline/route.ts.
// The live-stage SHA it returns decides whether the trace calls the deploy
// "behind" or "stuck", so the key priority matters: a JSON "commit" key wins
// over "buildId", which wins over "version", wherever each sits in the body.
// A single alternation regex returned whichever key came first in the body
// (review of #12145 at e58fe6a); these cases pin the priority order.
//
// The route imports Next.js modules, so this transpiles only SHA_PATTERNS and
// extractSha with the site's own TypeScript compiler and runs them.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'website');
const ROUTE = path.join(WEB, 'app/api/admin/triage/pipeline/route.ts');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');

function loadExtractSha() {
  const src = fs.readFileSync(ROUTE, 'utf8');
  const start = src.indexOf('const SHA_PATTERNS');
  const fnStart = src.indexOf('function extractSha(');
  assert.ok(start !== -1 && fnStart > start, 'SHA_PATTERNS must precede extractSha in the route');
  const fnEnd = src.indexOf('\n}\n', fnStart);
  assert.ok(fnEnd !== -1, 'extractSha body must close');
  const ts = require(TS_COMPILER_PATH);
  const { outputText } = ts.transpileModule(src.slice(start, fnEnd + 2) + '\nmodule.exports = { extractSha };\n', {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const mod = { exports: {} };
  new Function('module', 'exports', outputText)(mod, mod.exports);
  return mod.exports.extractSha;
}

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

describe('pipeline route extractSha: key priority, not body position', () => {
  const extractSha = loadExtractSha();

  it('"commit" wins over an earlier "version"', () => {
    assert.equal(extractSha(`{"version":"${A}","commit":"${B}"}`).sha, B);
  });

  it('"commit" wins over an earlier "buildId"', () => {
    assert.equal(extractSha(`{"buildId":"${A}","commit":"${B}"}`).sha, B);
  });

  it('"buildId" wins over an earlier "version"', () => {
    assert.equal(extractSha(`{"version":"${C}","buildId":"${A}"}`).sha, A);
  });

  it('a lone "version" is still read (control)', () => {
    assert.equal(extractSha(`{"version":"${C}"}`).sha, C);
  });

  it('a commit meta tag still outranks every JSON key (control)', () => {
    const body = `{"commit":"${A}"}<meta name="commit" content="${B}">`;
    assert.equal(extractSha(body).sha, B);
  });

  it('no 40-hex SHA falls back to the Next.js build id', () => {
    assert.deepEqual(extractSha('<script src="/_next/static/abc123XYZ/_buildManifest.js">'), { sha: null, nextBuildId: 'abc123XYZ' });
  });
});
