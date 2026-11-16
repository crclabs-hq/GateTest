'use strict';

// =============================================================================
// Every third-party `uses:` in our own workflows is pinned to a commit SHA.
// =============================================================================
// 2026-11-15 self-audit (GT-S.4): every `uses:` named a mutable tag, so a
// moved or hijacked tag would run attacker code inside our CI and publish job.
// The ci-security module reports a tag pin as info only (by design, it never
// blocks), so nothing enforced this for our own files. This test does.
//
// Scope: .gluecron/workflows (the live CI) and .github/workflows (the frozen
// GitHub mirror, still copied to customers and other hosts).
// Allowed exceptions, and why:
//   - `./` local actions: the code is in the checkout, there is no remote ref.
// The customer-facing `crclabs-hq/GateTest@v1` appears only in comments and in
// docs; no workflow here runs it by tag (action-dogfood.yml uses `./`). If one
// ever must, add it to ALLOWED_TAGGED with the reason, never loosen the regex.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['.gluecron/workflows', '.github/workflows'];
const ALLOWED_TAGGED = [];
const SHA_PIN = /^[^@\s]+@[0-9a-f]{40}$/;

function usesLines() {
  const out = [];
  for (const dir of DIRS) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => /\.ya?ml$/.test(n))) {
      fs.readFileSync(path.join(ROOT, dir, f), 'utf8').split(/\r?\n/).forEach((line, i) => {
        const m = line.match(/^\s*(?:-\s*)?uses:\s*['"]?([^\s'"#]+)/);
        if (m) out.push({ where: `${dir}/${f}:${i + 1}`, ref: m[1] });
      });
    }
  }
  return out;
}

function unpinned(lines) {
  return lines.filter((u) => !u.ref.startsWith('./') && !ALLOWED_TAGGED.includes(u.ref) && !SHA_PIN.test(u.ref));
}

test('own workflows: the scan sees uses: steps in both directories (positive control)', () => {
  const lines = usesLines();
  assert.ok(lines.some((u) => u.where.startsWith('.gluecron/')), 'no uses: found under .gluecron/workflows');
  assert.ok(lines.some((u) => u.where.startsWith('.github/')), 'no uses: found under .github/workflows');
  assert.ok(lines.some((u) => SHA_PIN.test(u.ref)), 'no SHA-pinned step recognised');
});

test('own workflows: the detector flags a tag, a branch and a short SHA, passes a full SHA and ./ (control pair)', () => {
  const sha = 'a'.repeat(40);
  const probe = ['actions/cache@v4', 'actions/cache@main', `actions/cache@${'a'.repeat(7)}`, `actions/cache@${sha}`, './', './local']
    .map((ref) => ({ where: 'probe', ref }));
  assert.deepStrictEqual(unpinned(probe).map((u) => u.ref), ['actions/cache@v4', 'actions/cache@main', `actions/cache@${'a'.repeat(7)}`]);
});

test('own workflows: every third-party uses: is a 40-hex commit SHA', () => {
  const bad = unpinned(usesLines());
  assert.deepStrictEqual(bad.map((u) => `${u.where} ${u.ref}`), [], 'pin each to the full commit SHA with a "# vX.Y.Z" comment');
});

test('own workflows: the publish job installs no unpinned npm', () => {
  for (const dir of DIRS) {
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => /\.ya?ml$/.test(n))) {
      const text = fs.readFileSync(path.join(ROOT, dir, f), 'utf8');
      const live = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
      assert.ok(!/npm install -g npm@(latest|next)\b/.test(live), `${dir}/${f} installs npm@latest`);
    }
  }
});

test('own workflows: holden-mercer-gate has no lockfile-ignoring npm install fallback', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/holden-mercer-gate.yml'), 'utf8');
  assert.ok(!/npm ci[^\n]*\|\|\s*npm install/.test(text), 'npm ci must not fall back to npm install');
});
