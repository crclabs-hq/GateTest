'use strict';

// An apostrophe inside a `${VAR:?message}` (or :- := :+) expansion that sits in
// double quotes opens a single-quoted string in bash 5.2, which runs to the
// next `'` in the file and swallows every line in between. `bash -n` accepts
// it. scripts/new-box/bootstrap.sh line 105 ("where Let's Encrypt sends ...")
// silently skipped all host hardening and the package install on gatetest-1
// (2026-11-03) and died on an unrelated `unbound variable` eight lines later.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['scripts', 'bin', 'infra', 'integrations'];
const PARAM_WITH_APOSTROPHE = /\$\{[A-Za-z_][A-Za-z0-9_]*:?[?=+-][^}\n]*'[^}\n]*\}/;

function shellFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      out.push(...shellFiles(p));
    } else if (/\.(sh|bash)$/.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

function offenders(text) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (PARAM_WITH_APOSTROPHE.test(line)) hits.push(i + 1);
  });
  return hits;
}

describe('no apostrophe inside a ${VAR:?msg} parameter expansion', () => {
  it('control: the shape that broke bootstrap.sh is caught', () => {
    assert.deepEqual(offenders(': "${ACME_EMAIL:?set it (where Let\'s Encrypt sends notices)}"'), [1]);
    assert.deepEqual(offenders('x="${A:-it\'s}"'), [1]);
  });

  it('control: plain messages, single-quoted literals and comments stay quiet', () => {
    assert.deepEqual(offenders(': "${ACME_EMAIL:?set ACME_EMAIL (the ACME CA address)}"'), []);
    assert.deepEqual(offenders("awk 'NR==1{print $1}'"), []);
    assert.deepEqual(offenders("# ${A:?it's fine in a comment}"), []);
  });

  it('every shell script in the repo is free of the shape', () => {
    const bad = [];
    for (const d of DIRS) {
      for (const f of shellFiles(path.join(ROOT, d))) {
        for (const line of offenders(fs.readFileSync(f, 'utf8'))) {
          bad.push(`${path.relative(ROOT, f)}:${line}`);
        }
      }
    }
    assert.deepEqual(bad, [], `apostrophe inside \${VAR:?…} swallows the following lines in bash 5.2:\n${bad.join('\n')}`);
  });
});
