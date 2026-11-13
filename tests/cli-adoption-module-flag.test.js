'use strict';
/**
 * Adoption audit defect 1: `--module` is repeatable and comma-separated.
 * Class of defect: a command line GateTest GENERATES (`--ci-init`) must
 * round-trip through GateTest's own argument parser. The generated GitHub
 * "Security Deep Scan" job wrote `--module security --module secrets` and the
 * parser kept only the last, silently skipping `security`.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { parseArgs } = require('../src/core/cli-args');
const { CI_HOST_IDS, ciHost } = require('../src/core/ci-templates');

test('repeated --module keeps every name; comma list is equivalent', () => {
  assert.deepStrictEqual(parseArgs(['--module', 'security', '--module', 'secrets']).modules, ['security', 'secrets']);
  assert.deepStrictEqual(parseArgs(['--module', 'security,secrets']).modules, ['security', 'secrets']);
  assert.deepStrictEqual(parseArgs(['--module=lint']).modules, ['lint']);
  assert.strictEqual(parseArgs(['--suite', 'quick']).modules, undefined);
});

/** Every gatetest command line carrying options in a rendered pipeline. */
function commandLines(text) {
  return text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l) && /gatetest\b/.test(l) && /\s--[a-z]/.test(l));
}

test('every command line --ci-init emits parses cleanly and selects every named module', () => {
  assert.ok(CI_HOST_IDS.length >= 5, 'five CI targets');
  let moduleLines = 0;
  for (const id of CI_HOST_IDS) {
    for (const line of commandLines(ciHost(id).render())) {
      const argv = line.slice(line.search(/\s--[a-z]/)).trim().split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''));
      const args = parseArgs(argv);
      assert.ok(!args.unknownArgs, `${id}: "${line.trim()}" has unknown args ${JSON.stringify(args.unknownArgs)}`);
      const named = [];
      for (let i = 0; i < argv.length; i++) if (argv[i] === '--module' && argv[i + 1]) named.push(argv[i + 1]);
      if (named.length) moduleLines++;
      for (const m of named) assert.ok((args.modules || []).includes(m), `${id}: "${m}" dropped from "${line.trim()}"`);
    }
  }
  assert.ok(moduleLines > 0, 'positive control: at least one generated line names --module (github security job)');
});
