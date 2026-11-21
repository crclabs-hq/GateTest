'use strict';
// .gatetestignore accepts EXACTLY the rule keys GateTest prints, and says so when a line does nothing.
//
// Found 2026-11-21 on Merjax's first uncapped full run (ccantynz/gatetest #25445): nine documented
// exceptions written with printed keys did nothing. Control pairs: the named rule goes quiet, an
// unrelated finding in the same file still fires, a typo suppresses nothing and is reported.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parse } = require('../src/core/ignore-file');
const { BUILT_IN_MODULES } = require('../src/core/registry');

// As the runner builds it: the check name carries the file and line.
const finding = (module, name, file) => ({ module, name: `${name}:${file}:7`, ruleKey: `${name}:${file}:7`, file });

describe('printed rule key shapes suppress their finding', () => {
  const DOM = finding('crossFileTaint', 'taint:sink:dom-inject', 'src/ui/a.tsx');
  const SQL = finding('security', 'security:sql-injection', 'src/db.js');
  const SCOPED = finding('supplyChain', 'supply-chain:typosquat:@types/node', 'package.json');

  it('multi-colon, one-colon and bare printed keys all work, with no warning', () => {
    for (const [line, f] of [
      ['taint:sink:dom-inject', DOM], ['crossFileTaint:taint:sink:dom-inject', DOM], ['*:taint:sink:dom-inject', DOM],
      ['security:sql-injection', SQL], ['*:sql-injection', SQL],
      ['supply-chain:typosquat:@types/node', SCOPED], ['supplyChain:supply-chain:typosquat:@types/node', SCOPED],
    ]) {
      const m = parse(line);
      assert.deepEqual(m.warnings, [], line);
      assert.equal(m.matches(f), true, `"${line}" should suppress ${f.ruleKey}`);
    }
  });

  it('an exact-path @glob scopes a printed key, including one that holds an "@"', () => {
    assert.equal(parse('taint:sink:dom-inject@src/ui/a.tsx').matches(DOM), true);
    assert.equal(parse('taint:sink:dom-inject@src/ui/other.tsx').matches(DOM), false);
    assert.equal(parse('supply-chain:typosquat:@types/node@package.json').matches(SCOPED), true);
    assert.equal(parse('supply-chain:typosquat:@types/node@other/package.json').matches(SCOPED), false);
  });

  it('controls: a * line still works; an unrelated finding in the same file stays', () => {
    assert.equal(parse('security:*').matches(SQL), true);
    assert.equal(parse('security').matches(SQL), true);
    assert.equal(parse('src/ui/**').matches(DOM), true);
    const sameFile = finding('crossFileTaint', 'taint:sink:exec', 'src/ui/a.tsx');
    assert.equal(parse('taint:sink:dom-inject').matches(sameFile), false);
    assert.equal(parse('security:sql-injection').matches(finding('security', 'security:xss', 'src/db.js')), false);
  });
});

describe('a line that does nothing is never silent', () => {
  it('unparseable lines are warned with line number and reason', () => {
    const m = parse('# c\n\ntaint::sink\n@@@\nsecurity:sql-injection');
    assert.deepEqual(m.warnings.map((w) => w.line), [3, 4]);
    assert.ok(m.warnings.every((w) => w.reason));
    assert.equal(m.rules.length, 1);
  });

  it('a typo suppresses nothing and usage() lists it as not applied, with its line', () => {
    const f = finding('security', 'security:sql-injection', 'src/db.js');
    const m = parse('secuirty:sql-injection\ntaint:sink:dom-injct\nsecurity:sql-injection');
    assert.equal(m.matches(f), true); // the correct line (3) still works
    const u = m.usage(new Set(['security', 'crossfiletaint']), new Set(['security']), new Map([['security', new Set(['src/db.js'])]]));
    const lines = u.notApplied.map((n) => n.line);
    assert.ok(lines.includes(1), 'unknown module reported');
    assert.ok(!lines.includes(3), 'the working line is not reported');
    assert.ok(u.notApplied.every((n) => n.effect === 'none' && n.reason));
    assert.ok(u.notApplied.length >= 1 && u.warnings.length === u.notApplied.length);
  });
});

describe('round trip: every printed rule key parses back to itself', () => {
  // Every check name literal the modules can print, with its module from the registry.
  const keys = [];
  for (const [mod, rel] of Object.entries(BUILT_IN_MODULES)) {
    const file = path.join(__dirname, '..', 'src', 'core', rel);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/addCheck\(\s*(['"`])([A-Za-z][A-Za-z0-9:_.@\/-]*)(?:\1|\$)/g)) {
      keys.push({ mod, name: m[2].replace(/:$/, '') });
    }
  }

  it('the enumeration is real (positive control)', () => {
    assert.ok(keys.length > 500, `only ${keys.length} printed keys found`);
    assert.ok(keys.some((k) => k.name.split(':').length > 2), 'multi-colon keys are in the set');
  });

  it('module:key, bare key and *:key each name that key, and nothing warns', () => {
    for (const { mod, name } of keys) {
      const f = finding(mod, name, 'src/x/y.js');
      // A check named for its module is silenced by the bare module line, the only whole-module form.
      if (name === mod || !name.includes(':') && name.replace(/[^a-z0-9]/gi, '').toLowerCase() === mod.toLowerCase()) {
        assert.equal(parse(mod).matches(f), true, mod);
        continue;
      }
      const lines = [`${mod}:${name}`, `*:${name}`, `${mod}:${name}@src/x/y.js`];
      if (name.includes(':')) lines.push(name); // a bare one-word line names a module
      for (const line of lines) {
        const m = parse(line);
        assert.deepEqual(m.warnings, [], `${line} warned`);
        assert.equal(m.matches(f), true, `"${line}" does not name ${mod} ${name}`);
        if (!line.includes('@src/x')) assert.equal(parse(`${line}@src/other/**`).matches(f), false, `scope not honoured: ${line}`);
      }
    }
  });
});

describe('the <check name>:<file>:<line> form targets one line only', () => {
  const F = 'src/routes/claude-deploy.tsx';
  const at = (n, f, l) => ({ module: 'crossFileTaint', name: `${n}:${f}:${l}`, ruleKey: `${n}:${f}:${l}`, file: f });
  it('the named line is silenced; a neighbour, another sink and another file stay reported', () => {
    const m = parse(`crossFileTaint:taint:sink:dom-inject:${F}:1290`);
    assert.deepEqual(m.warnings, []);
    assert.equal(m.matches(at('taint:sink:dom-inject', F, 1290)), true);
    assert.equal(m.matches(at('taint:sink:dom-inject', F, 1291)), false);
    assert.equal(m.matches(at('taint:sink:exec', F, 1290)), false);
    assert.equal(m.matches(at('taint:sink:dom-inject', 'src/b.tsx', 1290)), false);
  });
});

describe('a line that parses but matches no finding is reported as unused', () => {
  it('usage() names it, with its line, and the applied line is not named', () => {
    const m = parse('security:sql-injection\nsecurity:no-such-rule');
    m.matches({ module: 'security', name: 'security:sql-injection:a.js:1', ruleKey: 'security:sql-injection:a.js:1', file: 'a.js' });
    const u = m.usage(new Set(['security']), new Set(['security']), new Map([['security', new Set(['a.js'])]]));
    assert.deepEqual(u.notApplied.map((n) => n.line), [2]);
    assert.match(u.notApplied[0].reason, /matched no finding/);
  });
});

describe('SARIF carries the ignore lines that did nothing', () => {
  it('one warning notification per line; none when every line applied', () => {
    const { SarifReporter } = require('../src/reporters/sarif-reporter');
    const build = (ignoreWarnings) => new SarifReporter({ on() {} }, { projectRoot: process.cwd() })
      ._buildSarif({ results: [], gateStatus: 'PASSED', ignoreWarnings, timestamp: new Date().toISOString() });
    const n = build([{ file: '.gatetestignore', line: 4, text: 'x:y', reason: 'matched no finding in this run' }]).runs[0].invocations[0].toolExecutionNotifications;
    assert.equal(n.length, 1);
    assert.equal(n[0].level, 'warning');
    assert.match(n[0].message.text, /line 4/);
    assert.equal(build([]).runs[0].invocations[0].toolExecutionNotifications.length, 0);
  });
});

describe('shortcuts never widen a line beyond the id it names', () => {
  const f = (module, name) => finding(module, name, 'src/a.js');
  it('secrets:secrets does not silence the module; the bare module line still does', () => {
    assert.equal(parse('secrets:secrets').matches(f('secrets', 'secrets:generic')), false);
    assert.equal(parse('secrets:secrets').matches(f('secrets', 'secrets:aws-key')), false);
    assert.equal(parse('secrets').matches(f('secrets', 'secrets:generic')), true);
    // a check literally named for its module is the one thing the line names
    assert.equal(parse('syntax:syntax').matches({ module: 'syntax', name: 'syntax', ruleKey: 'syntax', file: 'a.js' }), true);
    assert.equal(parse('syntax:syntax').matches(f('syntax', 'syntax:yaml-tabs')), false);
  });
  it('a one-word name matches only a check whose whole id is that word', () => {
    const exec = f('crossFileTaint', 'taint:sink:exec');
    assert.equal(parse('crossFileTaint:taint').matches(exec), false);
    assert.equal(parse('*:taint').matches(exec), false);
    assert.equal(parse('syntax:syntax-scan').matches({ module: 'syntax', name: 'syntax-scan:a.js:1', ruleKey: 'syntax-scan:a.js:1', file: 'a.js' }), true);
    assert.equal(parse('*:syntax-scan').matches({ module: 'syntax', name: 'syntax-scan', ruleKey: 'syntax-scan', file: 'a.js' }), true);
  });
  it('a two-part line with a non-module head names one whole id, never a prefix', () => {
    const dom = f('crossFileTaint', 'taint:sink:dom-inject');
    assert.equal(parse('taint:sink').matches(dom), false);
    assert.equal(parse('taint:sink:dom-inject').matches(dom), true);
    assert.equal(parse('yaml:tabs').matches(f('syntax', 'yaml:tabs')), true);
    assert.equal(parse('yaml:tabs').matches(f('syntax', 'yaml:tabs-extra')), false);
  });
});
