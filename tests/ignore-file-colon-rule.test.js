'use strict';
// A rule id that contains colons can be named in .gatetestignore.
//
// Found 2026-11-19 on a customer PR: `taint:sink:redirect` and
// `openapi-drift:undocumented-route:POST` could not be written as an ignore line
// (more than one ":" was rejected), so the only line that worked silenced the
// whole module in that file. Control pairs: the named rule goes quiet, its
// sibling in the same module still fires.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('../src/core/ignore-file');

// Check names as the modules write them (cross-file-taint.js, openapi-drift.js).
const REDIRECT = { module: 'crossFileTaint', name: 'taint:sink:redirect:apps/api/src/routes/auth.ts:538', file: 'apps/api/src/routes/auth.ts' };
const EXEC = { module: 'crossFileTaint', name: 'taint:sink:exec:apps/api/src/run.ts:12', file: 'apps/api/src/run.ts' };
const REDIRECT_LONG = { module: 'crossFileTaint', name: 'cross-file-taint:sink:redirect:src/a.ts:3', file: 'src/a.ts' };
const POST = { module: 'openapiDrift', name: 'openapi-drift:undocumented-route:POST:/v1/reports', file: 'apps/api/src/routes/delivery-reports.ts' };
const GET = { module: 'openapiDrift', name: 'openapi-drift:undocumented-route:GET:/healthz', file: 'apps/api/src/server.ts' };
const MISSING = { module: 'openapiDrift', name: 'openapi-drift:missing-route:POST:/v1/reports', file: 'openapi.yaml' };

const quiet = (line, f) => assert.equal(parse(line).matches(f), true, `"${line}" should silence ${f.name}`);
const fires = (line, f) => assert.equal(parse(line).matches(f), false, `"${line}" must not silence ${f.name}`);
const noWarnings = (line) => assert.deepEqual(parse(line).warnings, [], `"${line}" is a valid line`);

describe('ignore line: a rule id with colons', () => {
  it('module:rule-id silences that rule and leaves its sibling firing', () => {
    for (const line of ['crossFileTaint:taint:sink:redirect', 'cross-file-taint:taint:sink:redirect', 'crossFileTaint:sink:redirect']) {
      noWarnings(line); quiet(line, REDIRECT); fires(line, EXEC); fires(line, POST);
    }
    quiet('crossFileTaint:sink:redirect', REDIRECT_LONG);
    fires('crossFileTaint:sink:redirect', { ...EXEC, module: 'secrets' });
  });

  it('the rule id as the report printed it works without a module in front', () => {
    quiet('taint:sink:redirect', REDIRECT); fires('taint:sink:redirect', EXEC);
    quiet('openapi-drift:undocumented-route:POST', POST);
    fires('openapi-drift:undocumented-route:POST', GET);
    fires('openapi-drift:undocumented-route:POST', MISSING);
  });

  it('*:rule-id names the rule in any module', () => {
    noWarnings('*:taint:sink:redirect');
    quiet('*:taint:sink:redirect', REDIRECT); quiet('*:sink:redirect', REDIRECT_LONG);
    fires('*:taint:sink:redirect', EXEC); fires('*:undocumented-route:POST', GET);
  });

  it('@glob still scopes it to files', () => {
    const line = 'openapiDrift:undocumented-route:GET@apps/api/src/server.ts';
    noWarnings(line); quiet(line, GET);
    fires(line, { ...GET, file: 'apps/api/src/other.ts' });
    fires(line, { ...POST, file: 'apps/api/src/server.ts' });
  });

  it('a longer id narrows to one route; a shorter one covers the family', () => {
    quiet('openapiDrift:undocumented-route:POST:/v1/reports', POST);
    fires('openapiDrift:undocumented-route:POST:/v1/other', POST);
    quiet('openapiDrift:undocumented-route', POST); quiet('openapiDrift:undocumented-route', GET);
    fires('openapiDrift:undocumented-route', MISSING);
  });

  it('segments match whole, in order, from the start of the name: no substring, no tail match', () => {
    fires('taint:sink:redir', REDIRECT);
    fires('crossFileTaint:sink:redirect:extra', REDIRECT_LONG);
    fires('sink:redirect:apps', REDIRECT_LONG);
    fires('redirect:taint:sink', REDIRECT);
    fires('secrets:taint:sink:redirect', EXEC);
    // the third segment onward is never a starting point
    fires('*:redirect:apps/api/src/routes/auth.ts', REDIRECT);
  });

  it('a malformed segmented line matches nothing and is reported', () => {
    for (const bad of [':::', 'a::b', 'crossFileTaint:taint:', '*:*:*', 'crossFileTaint:*:redirect', ':taint:sink']) {
      const m = parse(bad);
      assert.equal(m.rules.length, 0, `"${bad}" is not a rule`);
      assert.equal(m.warnings.length, 1, `"${bad}" is reported`);
      for (const f of [REDIRECT, EXEC, POST, GET]) assert.equal(m.matches(f), false);
    }
  });

  it('one-colon lines behave exactly as before', () => {
    quiet('crossFileTaint:sink', REDIRECT_LONG); quiet('openapiDrift:undocumented-route', POST);
    quiet('*:undocumented-route', GET); fires('secrets:undocumented-route', GET);
    quiet('crossFileTaint', REDIRECT); fires('crossFileTaint', POST);
  });
});
