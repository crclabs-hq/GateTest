'use strict';

// bashSafety — an apostrophe inside a double-quoted ${VAR:?msg} opens a
// single-quoted string in bash 5.1.16 and 5.2.21 (measured in docker
// ubuntu:22.04 / 24.04, 2026-11-03; dash keeps it literal) and swallows every
// line up to the next apostrophe. Found bootstrapping gatetest-1:
//   : "${ACME_EMAIL:?set it (where Let's Encrypt sends notices)}"

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');
const shellParamQuote = require('../src/core/shell-param-quote');
const { findApostropheInParamExpansion } = shellParamQuote;

async function hits(script) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-apos-'));
  try {
    fs.writeFileSync(path.join(root, 'bootstrap.sh'), script);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.name.startsWith('bash-safety:apostrophe-in-param-expansion'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('bashSafety — apostrophe in a double-quoted parameter expansion', () => {
  it('fires on the real bootstrap line and names the swallowed range', async () => {
    const script = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      ': "${ACME_EMAIL:?set it (where Let\'s Encrypt sends notices)}"',
      'echo "installing"',
      'systemctl enable caddy',
      'echo "it\'s done"',
      '',
    ].join('\n');
    const found = await hits(script);
    assert.equal(found.length, 1);
    assert.equal(found[0].severity, 'error');
    assert.equal(found[0].line, 3);
    assert.match(found[0].message, /swallows lines 3-6/);
  });

  for (const op of [':-', ':=', ':+', ':?', '-', '=', '+', '?', '#', '%']) {
    it(`fires for the ${op} operator`, async () => {
      assert.equal((await hits(`echo "\${A${op}it's}"\necho x\necho 'y'\n`)).length, 1);
    });
  }

  it('fires when no later apostrophe exists and says bash stops', async () => {
    const found = await hits('echo "${A:-it\'s}"\necho next\n');
    assert.equal(found.length, 1);
    assert.match(found[0].message, /unexpected EOF/);
  });

  for (const [name, script] of [
    ['the same text in single quotes', "echo '${A:-it's}'\n"],
    ['a message without an apostrophe', 'echo "${A:?set it (where Lets Encrypt sends)}"\necho \'x\'\n'],
    ['a comment', '# : "${A:?where Let\'s Encrypt sends}"\necho ok\n'],
    ['a quoted here-doc body', "cat <<'EOF'\n: \"${A:?Let's}\"\nEOF\necho ok\n"],
    ['a quoted-delimiter here-doc body', 'cat <<"EOF"\n: "${A:?Let\'s}"\nEOF\necho ok\n'],
    ['a backslash-escaped apostrophe', 'echo "${A:-it\\\'s}"\necho \'x\'\n'],
    ['a nested double-quoted word', 'echo "${A:-"it\'s"}"\necho \'x\'\n'],
    ['a paired quote pair that is only text', 'echo "${A:-\'x\'}"\n'],
    ['an apostrophe outside any expansion', 'echo "it\'s ${A}"\n'],
    ['an apostrophe in a double-quoted string after a closed expansion', 'echo "${A:-x} it\'s"\n'],
    ['the unquoted shape (a quote everywhere, dash errors loudly)', 'echo ${A:-it\'s}\n'],
    ['a length expansion', 'echo "${#A} it\'s"\n'],
  ]) {
    it(`stays quiet for ${name}`, async () => {
      assert.equal((await hits(script)).length, 0);
    });
  }

  it('resumes correctly after a reported swallow (no cascade of findings)', () => {
    const text = 'echo "${A:-it\'s}"\necho a\'b\necho "${C:-it\'s}"\necho x\'y\n';
    assert.deepEqual(findApostropheInParamExpansion(text).map((h) => h.line), [1, 3]);
  });

  it('reports not-checked, with path and reason, when the tokeniser throws', async () => {
    const original = shellParamQuote.findApostropheInParamExpansion;
    shellParamQuote.findApostropheInParamExpansion = () => { throw new Error('boom'); };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-apos-'));
    try {
      fs.writeFileSync(path.join(root, 'a.sh'), 'echo "${A:-it\'s}"\n');
      const checks = [];
      await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
      const nc = checks.filter((c) => c.name.startsWith('bash-safety:apostrophe-in-param-expansion:not-checked'));
      assert.equal(nc.length, 1);
      assert.equal(nc[0].notChecked, true);
      assert.equal(nc[0].file, 'a.sh');
      assert.match(nc[0].message, /a\.sh/);
      assert.doesNotMatch(nc[0].message, /boom/);
      assert.match(nc[0].diagnostic, /boom/);
      assert.ok(!checks.some((c) => c.name === 'bash-safety-clean'), 'must not report silent-clean');
    } finally {
      shellParamQuote.findApostropheInParamExpansion = original;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
