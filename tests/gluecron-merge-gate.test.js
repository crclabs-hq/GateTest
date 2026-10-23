// =============================================================================
// The merge gate is Gluecron-native (2026-10-15)
// =============================================================================
// GateTest's code of record is Gluecron ccantynz/gatetest. Gluecron fires
// `pull_request` for PRs opened by MCP, REST or the web UI and on every push
// to the head, and its required check counts any GREEN run on the head sha
// of the workflow named exactly "CI — merge gate". So three facts are
// load-bearing and each has one home:
//   - the workflow name + path: scripts/ops/required-checks.js
//     GLUECRON_MERGE_GATE (Doctrine #4)
//   - the merge contract wording: docs/handoff/LEDGER.json `mergeContract`
//     (CLAUDE.md and the ci.yml header point at it, never restate a
//     different path)
//   - the triggers: the workflow file itself, checked here
// The failure this guards: the contract said "Merges execute on GitHub"
// after Craig moved every merge to Gluecron (15 Oct: "we run on Gluecron for
// repo and Tallrig for anything else"), and a renamed workflow or a dropped
// pull_request trigger would leave every PR without its gate and no test
// red.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { GLUECRON_MERGE_GATE } = require('../scripts/ops/required-checks');

function loadYamlText(text) {
  // js-yaml ships transitively with eslint (root package-lock); the same
  // resolution tests/bot-pr-required-ci.test.js uses.
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Every way the gate workflow can stop gating a Gluecron PR. Returns the
// list of problems; an empty list means the gate fires where it must.
function gateProblems(wf) {
  const problems = [];
  if (!wf || typeof wf !== 'object') return ['workflow did not parse to an object'];
  if (wf.name !== GLUECRON_MERGE_GATE.name) {
    problems.push(`name is ${JSON.stringify(wf.name)}, the required check counts only "${GLUECRON_MERGE_GATE.name}"`);
  }
  const on = wf.on || {};
  const branchesOf = (t) => (on[t] && Array.isArray(on[t].branches) ? on[t].branches : []);
  if (!branchesOf('pull_request').includes('main')) problems.push('no pull_request trigger on main — PRs get no gate run');
  if (!branchesOf('push').includes('main')) problems.push('no push trigger on main — main is not re-gated after a merge');
  if (!Object.prototype.hasOwnProperty.call(on, 'workflow_dispatch')) problems.push('no workflow_dispatch — a gate cannot be re-run by hand');
  const extra = Object.keys(on).filter((t) => !['push', 'pull_request', 'workflow_dispatch'].includes(t));
  if (extra.length) problems.push(`unexpected triggers ${extra.join(', ')} — the gate is push(main) + pull_request(main) + workflow_dispatch`);
  return problems;
}

describe('the Gluecron merge gate workflow', () => {
  it('ci.yml carries the exact required-check name and the three triggers', () => {
    const wf = loadYamlText(read(GLUECRON_MERGE_GATE.workflow));
    assert.deepEqual(gateProblems(wf), []);
  });

  it('control: the gate checker fires on each broken shape and passes the good one', () => {
    // Doctrine #3 — a probe that reports silence needs its positive control.
    const good = {
      name: GLUECRON_MERGE_GATE.name,
      on: { push: { branches: ['main'] }, pull_request: { branches: ['main'] }, workflow_dispatch: {} },
    };
    assert.deepEqual(gateProblems(good), []);
    const broken = [
      { ...good, name: 'CI - merge gate' }, // hyphen instead of the em dash
      { ...good, on: { push: good.on.push, workflow_dispatch: {} } },
      { ...good, on: { pull_request: good.on.pull_request, workflow_dispatch: {} } },
      { ...good, on: { push: good.on.push, pull_request: good.on.pull_request } },
      { ...good, on: { ...good.on, pull_request: { branches: ['develop'] } } },
      { ...good, on: { ...good.on, schedule: [{ cron: '0 * * * *' }] } },
      null,
    ];
    for (const wf of broken) assert.notDeepEqual(gateProblems(wf), [], `must flag: ${JSON.stringify(wf)}`);
  });

  it('the ci.yml header states Gluecron-side enforcement and points at the one contract', () => {
    const header = read(GLUECRON_MERGE_GATE.workflow).split(/\r?\n/).filter((l) => l.startsWith('#')).join('\n');
    assert.doesNotMatch(header, /no Gluecron-side required-check binding/i, 'the binding exists now');
    assert.match(header, /docs\/handoff\/LEDGER\.json/, 'points at the ledger mergeContract');
    assert.match(header, /merge_pr/, 'says the merge executes on Gluecron');
  });
});

describe('the merge contract has one home and every pointer agrees', () => {
  const contract = JSON.parse(read('docs/handoff/LEDGER.json')).mergeContract;

  it('the ledger contract is Gluecron-native', () => {
    assert.match(contract, /GREEN .* independent review/s);
    assert.ok(contract.includes(GLUECRON_MERGE_GATE.name), 'names the required check exactly');
    assert.match(contract, /PR is opened on Gluecron/i);
    assert.match(contract, /merge_pr on Gluecron/i);
    assert.match(contract, /GitHub main .* mirror/is, 'GitHub is the box mirror, not the merge host');
    assert.doesNotMatch(contract, /Merges execute on GitHub|PUT pulls\//i);
  });

  it('CLAUDE.md STRATEGIC DIRECTION points at the ledger contract and merges on Gluecron', () => {
    const bible = read('CLAUDE.md');
    const start = bible.indexOf('## STRATEGIC DIRECTION');
    const end = bible.indexOf('\n## ', start + 1);
    const section = bible.slice(start, end);
    assert.ok(start >= 0 && section.length > 0, 'STRATEGIC DIRECTION section found');
    assert.match(section, /docs\/handoff\/LEDGER\.json/, 'points at the one contract');
    assert.match(section, /merge_pr/, 'the merge executes on Gluecron');
    assert.doesNotMatch(section, /Merges execute on GitHub/i);
  });
});
