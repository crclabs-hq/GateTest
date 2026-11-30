'use strict';

// Corpus 2026-11-29 (spring-petclinic mvnw:64, 69): `set +e` inside `$( … )` only changes the
// substitution's own subshell. The control pair: the same word at script level still fires.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');

async function setEFindings(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-sete-'));
  try {
    fs.writeFileSync(path.join(root, 'run.sh'), body);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed) { checks.push({ name, passed }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.name.startsWith('bash-safety:set-e-disabled:')).length;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('bash-safety set-e-disabled: substitution scope', () => {
  it('QUIET: set +e inside a command substitution (mvnw shape)', async () => {
    const body = `#!/bin/sh\nset -eu\nJAVACMD="$(\n  'set' +e\n  'unset' -f command 2>/dev/null\n  'command' -v java\n)" || :\n`;
    assert.equal(await setEFindings(body), 0);
  });
  it('FIRES: set +e at script level before work that can fail', async () => {
    const body = `#!/bin/sh\nset -eu\nset +e\nmake build\nmake deploy\n`;
    assert.equal(await setEFindings(body), 1);
  });
  it('FIRES: set +e at script level, with a substitution elsewhere in the file', async () => {
    const body = `#!/bin/sh\nset -eu\nV="$(uname -s)"\nset +e\nmake build\nmake deploy\n`;
    assert.equal(await setEFindings(body), 1);
  });
});
