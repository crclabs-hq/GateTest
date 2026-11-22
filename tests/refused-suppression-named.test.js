'use strict';

/**
 * A suppression refused on a possible live credential is NAMED in the report (file, line, rule,
 * marker), the finding stays in `issues`, and the secret value never appears. Also: the JSON
 * top-level `notChecked` lists every module that did not check anything, with its reason.
 * Control pairs: a low-confidence rule under the same kind of marker is honoured and not listed.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const { buildJsonOutput } = require('../src/core/json-output');
const { foreignMarkerNote } = require('../src/core/trust-context');

// Assembled at run time so no key-shaped literal sits in the repository (the push scan reads files).
const DASHES = '-'.repeat(5);
const BODY = ['MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun', 'VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK'].join('\n');
const PEM = [`${DASHES}BEGIN RSA ${'PRIVATE'} KEY${DASHES}`, BODY, `${DASHES}END RSA ${'PRIVATE'} KEY${DASHES}`].join('\n');

function repo(file, text) {
  const root = makeTempDir('gt-refused-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"r","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
  return root;
}
async function scan(root, mod) {
  const prev = process.exitCode;
  try { return await new GateTest(root, { silent: true }).init().runModule(mod); } finally { process.exitCode = prev; }
}
const json = (root, r) => buildJsonOutput(r.summary || r, { projectRoot: root, suite: 'standard', exitCode: 0 });

describe('a refused suppression is named, not only counted', () => {
  it('a PEM key in a test file under a foreign allow-secret marker: named, in issues, value absent', async () => {
    const root = repo('apps/api/tests/sso.test.ts', `/* gluecron:allow-secret - throwaway TEST key */\nconst key = \`${PEM}\`;\nexport default key;\n`);
    const doc = json(root, await scan(root, 'secrets'));
    const refused = doc.trust.refusedSuppressions;
    assert.equal(doc.trust.foreignMarkers.refused, 1);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].file, 'apps/api/tests/sso.test.ts');
    assert.equal(refused[0].line, 2);
    assert.equal(refused[0].ruleId, 'secrets');
    assert.deepEqual(refused[0].credentialTypes, ['Private Key']);
    assert.ok(refused[0].suppressedBy.length > 0);
    assert.match(refused[0].reason, /refused/);
    // The finding itself is still reported, and the refusal agrees with it.
    assert.equal(refused[0].inIssues, true);
    const issue = doc.issues.find((i) => i.id === refused[0].findingId);
    assert.ok(issue, 'the refused finding is in issues');
    assert.equal(refused[0].blocking, issue.blocking);
    assert.match(foreignMarkerNote(doc.trust), /Refused: apps\/api\/tests\/sso\.test\.ts:2/);
    assert.equal(JSON.stringify(doc).includes(BODY.split('\n')[0]), false, 'the raw key never reaches the report');
  });

  it('control: outside a test tree the same refusal is a blocking error', async () => {
    const root = repo('src/sso.ts', `/* gluecron:allow-secret - not a test */\nconst key = \`${PEM}\`;\nexport default key;\n`);
    const doc = json(root, await scan(root, 'secrets'));
    assert.equal(doc.trust.refusedSuppressions.length, 1);
    assert.equal(doc.trust.refusedSuppressions[0].blocking, true);
  });

  it('control: a low-confidence rule under a marker is honoured and not listed as refused', async () => {
    const root = repo('src/a.js', "'use strict';\nfunction run(input) { return eval(input); } // nosec\nmodule.exports = { run };\n");
    const doc = json(root, await scan(root, 'security'));
    assert.equal(doc.trust.foreignMarkers.honoured, 1);
    assert.deepEqual(doc.trust.refusedSuppressions, []);
  });
});

describe('top-level notChecked lists every module that did not check', () => {
  const base = { gateStatus: 'PASSED', modules: { total: 2, passed: 1, failed: 0, skipped: 1 }, findings: [], checks: {} };
  it('a skipped not_checked module is listed with its reason; a clean module is not', () => {
    const doc = buildJsonOutput({ ...base, results: [
      { module: 'e2e', status: 'skipped', skipKind: 'not_checked', error: 'NOT CHECKED: no browser', duration: 1 },
      { module: 'lint', status: 'passed', duration: 2 },
    ] }, { projectRoot: '.', suite: 'standard', exitCode: 0 });
    assert.deepEqual(doc.notChecked, [{ module: 'e2e', reason: 'NOT CHECKED: no browser', kind: 'not_checked' }]);
  });
  it('a not_applicable skip is not "not checked"', () => {
    const doc = buildJsonOutput({ ...base, results: [{ module: 'x', status: 'skipped', skipKind: 'not_applicable', error: 'not applicable: none', duration: 1 }] }, { projectRoot: '.', suite: 'standard', exitCode: 0 });
    assert.deepEqual(doc.notChecked, []);
  });
  it('a crashed module is listed with the error', () => {
    const doc = buildJsonOutput({ ...base, notCheckedModules: [{ module: 'boom', error: 'Error: x' }], results: [{ module: 'boom', status: 'failed', crashed: true, error: 'Error: x', duration: 1 }] }, { projectRoot: '.', suite: 'standard', exitCode: 0 });
    assert.equal(doc.notChecked[0].module, 'boom');
    assert.equal(doc.notChecked[0].reason, 'Error: x');
  });
});
