// =============================================================================
// The merge gate stays reusable by tree (GT-0.3, 2026-10-26)
// =============================================================================
// Gluecron reuses a green result for an identical git tree when the workflow
// is "pure" (Gluecron.com src/lib/proven-tree.ts `workflowIsPure`). Pure is
// what turns the push-to-main run after a fast-forward merge into a reuse of
// the PR run's green in seconds, instead of a second ~12-minute gate: 77 of
// 281 head shas ran the gate twice in the week to 2026-10-26
// (docs/ops/CI-NUMBERS.md). Nothing on Gluecron says when a workflow stops
// being pure — it just runs again — so the vetoes are mirrored here and the
// gate goes red the day an edit trips one.
//
// Mirrored from proven-tree.ts as read on 2026-10-26 (Gluecron main
// ~69ff82e2). If Gluecron changes its rules, change this file with it.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CI = path.resolve(__dirname, '..', '.gluecron', 'workflows', 'ci.yml');

// Top-level sections that only label, trigger or queue a run.
const RUN_LABEL_SECTIONS = new Set(['name', 'run-name', 'on', 'concurrency']);
const READS_COMMIT_STATE_RE =
  /\bsecrets\.|github\.(sha|ref|ref_name|head_ref|base_ref|event|event_name|run_id|run_number)\b|GITHUB_(SHA|REF|EVENT|RUN_ID|RUN_NUMBER)|\brev-parse\s+HEAD\b|\binputs\b|\bINPUT_/i;
const REACHES_OUT_RE = /\b(curl|wget|ssh|scp|rsync)\b|docker\s+push|npm\s+publish|\bdeploy\b/i;
const LOCAL_OR_REUSABLE_USES_RE = /^\s*(?:-\s*)?uses:\s*['"]?(?:\.\/|[^\s'"#]+\/\.(?:gluecron|github)\/workflows\/)/m;

const stripLineComments = (text) => text.replace(/^\s*#.*$/gm, '');

/** Top-level YAML sections: key at column 0 → its text (key line included). */
function topLevelSections(raw) {
  const sections = new Map();
  let key = null;
  for (const line of raw.split('\n')) {
    const m = /^([A-Za-z][\w-]*):/.exec(line);
    if (m) { key = m[1]; sections.set(key, { text: '', value: line.slice(m[0].length).trim() }); }
    if (key) sections.get(key).text += `${line}\n`;
  }
  return sections;
}

/** Why the workflow is not pure, or [] when it is. */
function impurities(raw) {
  const out = [];
  const sections = topLevelSections(raw);
  if (!sections.has('jobs')) out.push('no jobs section');
  const optIn = sections.get('reuse-results')?.value;
  if (optIn === 'false') out.push('reuse-results: false');
  const yaml = stripLineComments(raw);
  const jobScope = stripLineComments(
    [...sections].filter(([k]) => !RUN_LABEL_SECTIONS.has(k)).map(([, s]) => s.text).join('\n'),
  );
  const state = READS_COMMIT_STATE_RE.exec(jobScope);
  if (state) out.push(`a job reads commit state or a credential: "${state[0]}"`);
  const reach = REACHES_OUT_RE.exec(yaml);
  if (reach) out.push(`reaches outside the checkout: "${reach[0]}"`);
  if (/^\s*environment:/m.test(yaml)) out.push('a protected environment (deployment)');
  if (LOCAL_OR_REUSABLE_USES_RE.test(yaml)) out.push('a local action or reusable workflow');
  if (optIn !== 'true' && /^\s*(branches|branches-ignore|tags):/m.test(yaml)) {
    out.push('branch-filtered trigger without `reuse-results: true`');
  }
  return out;
}

describe('the Gluecron merge gate is pure (proven-tree reuse)', () => {
  const raw = fs.readFileSync(CI, 'utf8');

  it('ci.yml trips none of the purity vetoes', () => {
    assert.deepStrictEqual(impurities(raw), []);
  });

  it('ci.yml vouches for its branch filter with reuse-results: true', () => {
    assert.match(raw, /^reuse-results:\s*true\s*$/m);
  });

  // Controls: each veto, planted into the real file, is caught.
  const plant = (needle, replacement) => {
    assert.ok(raw.includes(needle), `control anchor missing: ${needle}`);
    return raw.replace(needle, replacement);
  };

  it('control: reading HEAD in a step makes it impure', () => {
    const bad = plant('git log -1 --format=%T', 'git rev-parse HEAD');
    assert.match(impurities(bad).join('\n'), /rev-parse HEAD/);
  });

  it('control: exporting a run id makes it impure', () => {
    const bad = plant('GITHUB_REPOSITORY=crclabs-hq/GateTest\n', 'GITHUB_REPOSITORY=crclabs-hq/GateTest GITHUB_RUN_ID=1\n');
    assert.match(impurities(bad).join('\n'), /GITHUB_RUN_ID/);
  });

  it('control: a network call makes it impure', () => {
    const bad = plant('git log -1 --format=%T', 'curl -s https://example.invalid');
    assert.match(impurities(bad).join('\n'), /curl/);
  });

  it('control: dropping the vouch with a branch filter makes it impure', () => {
    const bad = plant('reuse-results: true\n', '');
    assert.match(impurities(bad).join('\n'), /branch-filtered/);
  });

  it('control: a whole-line comment never vetoes', () => {
    const ok = plant('reuse-results: true\n', 'reuse-results: true\n# this never deploys and never calls curl\n');
    assert.deepStrictEqual(impurities(ok), []);
  });
});
