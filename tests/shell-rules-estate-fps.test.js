'use strict';

// Estate false positives (sazvy.com PR #8926, 2026-11-17). Each fix has the
// real line that must keep firing beside the idiom that must stay quiet.
//   1. shell:unsafe-rm judges what an EMPTY variable leaves behind.
//   2. bashSafety:devnull-swallow leaves shell-option probes alone.
//   3. bashSafety:pipe-true downgrades capture-then-read of the same variable.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ShellModule = require('../src/modules/shell');
const BashSafetyModule = require('../src/modules/bash-safety');

async function findings(Module, script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-estate-fp-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts/x.sh'), `#!/usr/bin/env bash\nset -euo pipefail\n${script}\n`);
    const checks = [];
    await new Module().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed).map((c) => `${c.name.split(':').slice(0, 2).join(':')}/${c.severity}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('shell:unsafe-rm — what an empty variable leaves behind', () => {
  for (const line of ['rm -rf $X', 'rm -rf $X/', 'rm -rf $X/*', 'rm -rf "$X"/*', 'rm -rf /$X',
    'rm -rf ${X:-}', 'rm -rf ${X:-}/*', 'rm -rf ${X%/}/*', 'rm -rf ${X:=}/', 'rm -rf ${X:-}/x/../..',
    // Indirect expansion `${!X}` can expand to empty, so it is the same hazard.
    'rm -rf ${!X}/*', 'rm -rf ${!X}', 'rm -rf ${!X:-}/']) {
    it(`FIRES: ${line}`, async () => {
      assert.deepEqual(await findings(ShellModule, line), ['shell:unsafe-rm/error']);
    });
  }
  // QUIET `${#X}`: a length expansion always yields a number, never an empty
  // string, so it cannot collapse to the cwd or `/`.
  for (const line of ['rm -rf $APP2_ATT.new', 'rm -rf $LEGACY_ATT.new', 'rm -rf ${X}-old', 'rm -rf ${!X:?}', 'rm -rf ${#X}','rm -rf ${X:?}','rm -rf ${X:?}.new', 'rm -rf ${X:?set it}/cache']) {
    it(`QUIET: ${line}`, async () => {
      assert.deepEqual(await findings(ShellModule, line), []);
    });
  }
});

describe('bashSafety:devnull-swallow — shell option probes', () => {
  for (const line of ['shopt -u patsub_replacement 2>/dev/null || true', 'set -o pipefail 2>/dev/null || true']) {
    it(`QUIET: ${line}`, async () => {
      assert.deepEqual(await findings(BashSafetyModule, line), []);
    });
  }
  for (const line of [
    'cp a b 2>/dev/null || true',
    'shopt -u patsub_replacement 2>/dev/null || true; deploy_prod 2>/dev/null || true',
    'deploy 2>/dev/null || true && shopt -s nullglob 2>/dev/null || true',
  ]) {
    it(`FIRES: ${line}`, async () => {
      const out = await findings(BashSafetyModule, line);
      assert.ok(out.some((f) => f.endsWith('/error')), out.join());
    });
  }
});

describe('bashSafety:pipe-true — capture then read the same variable', () => {
  const capture = 'errs="$(cmd a 2>&1 >/dev/null)" || true';
  it('QUIET (warning): the captured variable is read afterwards', async () => {
    assert.deepEqual(await findings(BashSafetyModule, `${capture}\n[ -z "$errs" ] || echo "$errs" >&2`), ['bash-safety:pipe-true/warning']);
  });
  it('FIRES: the captured variable is never read', async () => {
    assert.deepEqual(await findings(BashSafetyModule, capture), ['bash-safety:pipe-true/error']);
  });
  it('FIRES: only a longer name is read (token, not substring)', async () => {
    assert.deepEqual(await findings(BashSafetyModule, `${capture}\necho "$errs_other"`), ['bash-safety:pipe-true/error']);
  });
  it('FIRES: || true after a plain command', async () => {
    assert.deepEqual(await findings(BashSafetyModule, 'make build || true\necho "$errs"'), ['bash-safety:pipe-true/error']);
  });
});
