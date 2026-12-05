'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ruleIdentity } = require('../src/core/rule-identity');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const GoModule = require('../src/modules/go-lang');

async function runGo(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-go-defer-'));
  try {
    fs.writeFileSync(path.join(dir, 'main.go'), code);
    const res = new TestResult('go');
    await new GoModule().run(res, new GateTestConfig(dir));
    return res.checks.filter((c) => !c.passed).map((c) => ({ id: ruleIdentity(c), line: c.line }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('go:defer-in-loop — unconditional return exit-path FP fix (Doctrine #3)', () => {
  // control-pair: go:defer-in-loop
  it('stays quiet when defer is followed by an unconditional return in the same block (real-world select/retry exits)', async () => {
    const quiet = await runGo([
      'package main',
      'import ("context"; "net/http"; "time")',
      'func poll(ctx context.Context, url string) error {',
      '\tfor {',
      '\t\tselect {',
      '\t\tcase <-ctx.Done():',
      '\t\t\trctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)',
      '\t\t\tdefer cancel()',
      '\t\t\treturn cleanup(rctx)',
      '\t\tdefault:',
      '\t\t\tresp, err := http.Get(url)',
      '\t\t\tif err != nil {',
      '\t\t\t\tcontinue',
      '\t\t\t}',
      '\t\t\tdefer resp.Body.Close()',
      '\t\t\treturn nil',
      '\t\t}',
      '\t}',
      '}',
      '',
    ].join('\n'));
    assert.equal(quiet.some((h) => h.id === 'go:defer-in-loop'), false);
  });

  it('CONTROL: still fires when loop continues on the normal path (only conditional error returns follow)', async () => {
    const bad = await runGo([
      'package main',
      'import "os"',
      'func zipAll(paths []string) error {',
      '\tfor _, p := range paths {',
      '\t\tf, err := os.Open(p)',
      '\t\tif err != nil {',
      '\t\t\treturn err',
      '\t\t}',
      '\t\tdefer f.Close()',
      '\t\tif _, err := f.Stat(); err != nil {',
      '\t\t\treturn err',
      '\t\t}',
      '\t}',
      '\treturn nil',
      '}',
      '',
    ].join('\n'));
    assert.ok(bad.some((h) => h.id === 'go:defer-in-loop' && h.line === 9));
  });
});
