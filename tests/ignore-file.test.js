'use strict';

// =============================================================================
// .gatetestignore — user-facing finding suppression (WS2, Craig 2026-07-11).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, load } = require('../src/core/ignore-file');

describe('ignore-file — module:rule matching', () => {
  it('module:rule suppresses exactly that rule in that module', () => {
    const m = parse('secrets:apiKey');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:token', file: 'a.js' }), false);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:apiKey', file: 'a.js' }), false);
  });

  it('bare module name suppresses the whole module', () => {
    const m = parse('deadCode');
    assert.equal(m.matches({ module: 'deadCode', ruleKey: 'deadCode:unused', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'deadCode', ruleKey: 'deadCode:whatever', file: 'b.ts' }), true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:x', file: 'a.js' }), false);
  });

  it('module:* is equivalent to the whole module', () => {
    const m = parse('perf:*');
    assert.equal(m.matches({ module: 'perf', ruleKey: 'perf:slow', file: 'a.js' }), true);
  });

  it('*:rule suppresses a rule across every module', () => {
    const m = parse('*:todoComment');
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:todoComment', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'docs', ruleKey: 'docs:todoComment', file: 'b.md' }), true);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:other', file: 'a.js' }), false);
  });

  it('is case-insensitive on module and rule', () => {
    const m = parse('Secrets:ApiKey');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apikey', file: 'a.js' }), true);
  });
});

describe('ignore-file — @glob file scope', () => {
  it('module:rule@glob only suppresses under the glob', () => {
    const m = parse('secrets:apiKey@test/**');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'test/a.js' }), true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'test/deep/b.js' }), true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'src/a.js' }), false);
  });

  it('bare path glob suppresses any finding under it', () => {
    const m = parse('vendor/**');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:x', file: 'vendor/lib.js' }), true);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:y', file: 'vendor/deep/z.js' }), true);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:y', file: 'src/z.js' }), false);
  });

  it('single-star glob does not cross directory boundaries', () => {
    const m = parse('src/*.js');
    assert.equal(m.matches({ module: 'x', file: 'src/a.js' }), true);
    assert.equal(m.matches({ module: 'x', file: 'src/deep/a.js' }), false);
  });
});

describe('ignore-file — parsing hygiene', () => {
  it('ignores comments and blank lines', () => {
    const m = parse('# a comment\n\n   \nsecrets:apiKey\n# another');
    assert.equal(m.rules.length, 1);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
  });

  it('empty file matches nothing', () => {
    const m = parse('');
    assert.equal(m.isEmpty, true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), false);
  });

  it('matches on the name field when ruleKey has no colon', () => {
    const m = parse('secrets:apiKey');
    assert.equal(m.matches({ module: 'secrets', name: 'apiKey', file: 'a.js' }), true);
  });
});

describe('ignore-file — module-name spelling normalization (2026-07-12 fix)', () => {
  // Findings carry the camelCase registry module name (`hardcodedUrl`) while
  // check names render kebab-case (`hardcoded-url:localhost:file:line`).
  // Users copy whichever spelling they saw — both must match.
  it('kebab-case entry matches camelCase module name', () => {
    const m = parse('hardcoded-url:localhost');
    assert.equal(
      m.matches({
        module: 'hardcodedUrl',
        name: 'hardcoded-url:localhost:src/a.ts:12',
        file: 'src/a.ts',
      }),
      true,
    );
  });

  it('camelCase entry matches too', () => {
    const m = parse('hardcodedUrl:localhost');
    assert.equal(
      m.matches({
        module: 'hardcodedUrl',
        name: 'hardcoded-url:localhost:src/a.ts:12',
        file: 'src/a.ts',
      }),
      true,
    );
  });

  it('rule matches the segment after the module prefix even with trailing file:line segments', () => {
    const m = parse('money-float:js-parse-float');
    assert.equal(
      m.matches({
        module: 'moneyFloat',
        name: 'money-float:js-parse-float:scripts/x.js:61',
        file: 'scripts/x.js',
      }),
      true,
    );
  });

  it('glob + camelCase module + backslash Windows path all together', () => {
    const m = parse('hardcoded-url:localhost@website/app/components/HomeEyesEarsHands.tsx');
    assert.equal(
      m.matches({
        module: 'hardcodedUrl',
        name: 'hardcoded-url:localhost:website\\app\\components\\HomeEyesEarsHands.tsx:28',
        file: 'website\\app\\components\\HomeEyesEarsHands.tsx',
      }),
      true,
    );
  });

  it('different module still does not match', () => {
    const m = parse('hardcoded-url:localhost');
    assert.equal(
      m.matches({
        module: 'secrets',
        name: 'secrets:localhost:src/a.ts:1',
        file: 'src/a.ts',
      }),
      false,
    );
  });
});

// suggestLine (move 25): the line offered beside a finding must be one the
// matcher honours — most specific first, never broader than needed.
describe('ignore-file — suggestLine round-trips through the matcher', () => {
  const { suggestLine } = require('../src/core/ignore-file');
  const { ruleKeyOf } = require('../src/core/finding-registry');
  const mk = (module, name, file) => ({ module, name, file, ruleKey: ruleKeyOf(name, file) });

  const cases = [
    [mk('hardcodedUrl', 'hardcoded-url:localhost:src/x.ts:12', 'src/x.ts'), 'hardcodedUrl:localhost@src/x.ts'],
    [mk('prSize', 'pr-size:too-large'), 'prSize:too-large'],
    // a path-shaped rule segment is not a rule: scope by file, not by "rule"
    [mk('secrets', 'secrets:src/config.js', 'src/config.js'), 'secrets@src/config.js'],
    [mk('security', 'security:secret:src/a.js:3', 'src/a.js'), 'security:secret@src/a.js'],
    [mk('crossFileTaint', 'cross-file-taint:sink:sql-query:src/db.js:12', 'src/db.js'), 'crossFileTaint:sink@src/db.js'],
  ];
  for (const [finding, expected] of cases) {
    it(`${finding.name} → ${expected}`, () => {
      const line = suggestLine(finding);
      assert.strictEqual(line, expected);
      assert.strictEqual(parse(line).matches(finding), true, 'the suggested line must silence the finding');
    });
  }

  it('the suggested line does not silence a sibling rule or another file', () => {
    const f = mk('hardcodedUrl', 'hardcoded-url:localhost:src/x.ts:12', 'src/x.ts');
    const m = parse(suggestLine(f));
    assert.strictEqual(m.matches(mk('hardcodedUrl', 'hardcoded-url:production-ip:src/x.ts:4', 'src/x.ts')), false);
    assert.strictEqual(m.matches(mk('hardcodedUrl', 'hardcoded-url:localhost:src/y.ts:1', 'src/y.ts')), false);
  });

  it('returns null without a module', () => {
    assert.strictEqual(suggestLine({ name: 'x' }), null);
  });
});

// KI #112 G4 (issue #633): `.gatetest.json`'s `ignore` array is not a second
// matcher — it feeds the SAME parser as `.gatetestignore`, via load()'s
// second argument.
describe('ignore-file — load() merges .gatetest.json\'s `ignore` array (KI #112 G4)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ignore-load-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('extraLines alone suppress, with no .gatetestignore file present at all', () => {
    const m = load(tmp, ['secrets:apiKey']);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
  });

  it('.gatetestignore and config extraLines combine — either suppresses', () => {
    fs.writeFileSync(path.join(tmp, '.gatetestignore'), 'lint:todoComment\n');
    const m = load(tmp, ['secrets:apiKey']);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:todoComment', file: 'a.js' }), true, 'file rule still works');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true, 'config rule also works');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:other', file: 'a.js' }), false);
  });

  it('no file, no extraLines → empty matcher, nothing suppressed', () => {
    const m = load(tmp, []);
    assert.equal(m.isEmpty, true);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), false);
  });

  it('non-array / undefined extraLines is tolerated (defensive callers)', () => {
    fs.writeFileSync(path.join(tmp, '.gatetestignore'), 'secrets:apiKey\n');
    const m = load(tmp, undefined);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
  });
});

// =============================================================================
// Malformed lines (stress run 2026-10-21) — Doctrine #1, "reports success while
// doing nothing". A .gatetestignore holding only `[[[` parsed to
// { kind: 'moduleRule', module: '' } and an empty module matched EVERY
// finding: a BLOCKED scan printed PASSED with 0 findings, `overrides` stayed
// [] and nothing was said. Same for `:::`, `@@@` and `*:*:*@`.
//
// Control pair: the four malformed lines suppress nothing and are REPORTED
// (file, line number, text); every valid grammar form still suppresses exactly
// what it did before, including beside a malformed line.
// =============================================================================
describe('ignore-file — a malformed line suppresses nothing and says so', () => {
  const MALFORMED = ['[[[', ':::', '@@@', '*:*:*@'];
  const FINDINGS = [
    { module: 'codeQuality', ruleKey: 'quality:eval', name: 'quality:eval() usage detected:app.js:2', file: 'app.js' },
    { module: 'secrets', ruleKey: 'secrets:apiKey', file: 'src/a.js' },
    { module: 'lint', ruleKey: 'lint:x', file: 'b.ts' },
  ];

  for (const bad of MALFORMED) {
    it(`"${bad}" matches no finding and produces a warning naming file, line and text`, () => {
      const m = parse(`# header\n${bad}\n`);
      for (const f of FINDINGS) {
        assert.equal(m.matches(f), false, `${bad} must not suppress ${f.module}`);
        assert.equal(m.matchKind(f), null);
      }
      assert.equal(m.rules.length, 0, 'a malformed line is not a rule');
      assert.equal(m.warnings.length, 1);
      assert.deepEqual(
        { file: m.warnings[0].file, line: m.warnings[0].line, text: m.warnings[0].text },
        { file: '.gatetestignore', line: 2, text: bad },
      );
      assert.ok(m.warnings[0].reason && m.warnings[0].reason.length > 0, 'a warning says why');
    });
  }

  it('valid lines still suppress exactly as before and warn about nothing', () => {
    const m = parse([
      'secrets:apiKey',
      'deadCode',
      '*:todoComment',
      'perf:slow@src/**',
      'benchmarks/bench-target/**',
    ].join('\n'));
    assert.deepEqual(m.warnings, []);
    assert.equal(m.rules.length, 5);
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'deadCode', ruleKey: 'deadCode:unused', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'lint', ruleKey: 'lint:todoComment', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'perf', ruleKey: 'perf:slow', file: 'src/x/y.js' }), true);
    assert.equal(m.matches({ module: 'perf', ruleKey: 'perf:slow', file: 'lib/y.js' }), false);
    assert.equal(m.matches({ module: 'any', ruleKey: 'any:x', file: 'benchmarks/bench-target/a/b.js' }), true);
    // ...and nothing it was not asked to
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:token', file: 'a.js' }), false);
    assert.equal(m.matches({ module: 'codeQuality', ruleKey: 'quality:eval', file: 'app.js' }), false);
  });

  it('a valid line beside a malformed one still works, and only the bad one warns', () => {
    const m = parse('secrets:apiKey\n[[[\ndeadCode\n');
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'deadCode', ruleKey: 'deadCode:x', file: 'a.js' }), true);
    assert.equal(m.matches({ module: 'codeQuality', ruleKey: 'quality:eval', file: 'app.js' }), false);
    assert.equal(m.warnings.length, 1);
    assert.equal(m.warnings[0].line, 2);
    assert.equal(m.warnings[0].text, '[[[');
  });

  describe('load() names the source of each warning', () => {
    let tmp;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ignore-bad-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it('a .gatetestignore with only `[[[` is a matcher that matches nothing, with a warning', () => {
      fs.writeFileSync(path.join(tmp, '.gatetestignore'), '[[[\n');
      const m = load(tmp);
      assert.equal(m.matches(FINDINGS[0]), false);
      assert.deepEqual(m.warnings.map((w) => [w.file, w.line, w.text]), [['.gatetestignore', 1, '[[[']]);
    });

    it('a malformed `.gatetest.json` ignore entry is attributed to the config, not to the file', () => {
      fs.writeFileSync(path.join(tmp, '.gatetestignore'), 'deadCode\n');
      const m = load(tmp, ['secrets:apiKey', ':::']);
      assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'a.js' }), true);
      assert.equal(m.matches(FINDINGS[0]), false);
      assert.equal(m.warnings.length, 1);
      assert.equal(m.warnings[0].file, '.gatetest.json');
      assert.equal(m.warnings[0].line, 2, 'index within the `ignore` array, 1-based');
      assert.equal(m.warnings[0].text, ':::');
    });
  });
});

// =============================================================================
// Full rule id: `module:<rule id a finding shows>[@glob]`.
// =============================================================================
describe('ignore-file — full rule id form', () => {
  const a11y = { module: 'accessibility', ruleKey: 'a11y:invalid-role:packages/ui/src/primitives/meter-bar.tsx:12', file: 'packages/ui/src/primitives/meter-bar.tsx' };
  const money = { module: 'moneyFloat', ruleKey: 'money-float:arithmetic:apps/web/lib/admin/view-models.ts:9', file: 'apps/web/lib/admin/view-models.ts' };
  const oapi = { module: 'openapiDrift', ruleKey: 'openapi-drift:undocumented-route:GET:/domain-check', file: 'apps/api/src/routes/domain-check.ts' };

  it('the full id suppresses its finding, with and without a file scope', () => {
    assert.equal(parse('accessibility:a11y:invalid-role').matches(a11y), true);
    assert.equal(parse('accessibility:a11y:invalid-role@packages/ui/src/primitives/meter-bar.tsx').matches(a11y), true);
    assert.equal(parse('moneyFloat:money-float:arithmetic@apps/web/lib/admin/view-models.ts').matches(money), true);
    assert.equal(parse('openapiDrift:openapi-drift:undocumented-route@apps/api/src/routes/domain-check.ts').matches(oapi), true);
    assert.equal(parse('*:a11y:invalid-role').matches(a11y), true);
  });
  it('control: a different module, rule, id prefix or file stays visible', () => {
    assert.equal(parse('seo:a11y:invalid-role').matches(a11y), false);
    assert.equal(parse('accessibility:a11y:invalid-rol').matches(a11y), false);
    assert.equal(parse('accessibility:a11y:invalid').matches(a11y), false);
    assert.equal(parse('accessibility:a11y:invalid-role').matches({ ...a11y, ruleKey: 'a11y:missing-alt:x.tsx:1' }), false);
    assert.equal(parse('accessibility:a11y:invalid-role@other/**').matches(a11y), false);
    assert.equal(parse('*:a11y:invalid-role').matches({ ...a11y, module: 'seo', ruleKey: 'seo:title' }), false);
  });
  it('control: the old forms are unchanged', () => {
    assert.equal(parse('accessibility:invalid-role').matches(a11y), true);
    assert.equal(parse('accessibility:invalid-role@packages/**').matches(a11y), true);
    assert.equal(parse('accessibility').matches(a11y), true);
    assert.equal(parse('*:invalid-role').matches(a11y), true);
    assert.equal(parse('packages/ui/**').matches(a11y), true);
    assert.equal(parse('accessibility:missing-alt').matches(a11y), false);
  });
  it('a multi-part id with an empty part is still a warning', () => {
    const m = parse('accessibility:a11y::role');
    assert.equal(m.rules.length, 0);
    assert.equal(m.warnings.length, 1);
  });
  it('usage() names unknown modules and lines that matched nothing, and counts applied lines', () => {
    const m = parse('accessibility:a11y:invalid-role\nnopeModule:x\nseo:title\n');
    m.matchKind(a11y);
    const u = m.usage(new Set(['accessibility', 'seo']), new Set(['accessibility', 'seo']));
    assert.equal(u.applied, 1);
    assert.equal(u.lines, 3);
    assert.deepEqual(u.warnings.map((w) => w.text), ['nopeModule:x', 'seo:title']);
    assert.match(u.warnings[0].reason, /unknown module/);
    assert.match(u.warnings[1].reason, /matched no finding/);
    // a module that did not run is not judged
    assert.equal(m.usage(new Set(['accessibility', 'seo']), new Set(['accessibility'])).warnings.length, 1);
  });
});

describe('ignore-file — usage() judges a line only when it could have matched (applied / dead / not judged)', () => {
  const all = new Set(['accessibility', 'seo']);
  const vendorFinding = { module: 'seo', ruleKey: 'seo:title:vendor/a.js:1', file: 'vendor/a.js' };
  // every module read these files (the union case); per-module reads are built with new Map below
  const R = (files) => new Map([['seo', new Set(files)], ['accessibility', new Set(files)]]);
  const texts = (list) => list.map((w) => w.text);

  it('a path line with no file under it read is not judged, never dead', () => {
    const u = parse('vendor/**\n').usage(all, all, R(['src/a.js']));
    assert.deepEqual(texts(u.warnings), []);
    assert.deepEqual(texts(u.notJudged), ['vendor/**']);
    assert.match(u.notJudged[0].reason, /not judged.*no file under its path was read/);
  });
  it('a path line with a file under it read and no finding is dead', () => {
    const u = parse('vendor/**\n').usage(all, all, R(['vendor/a.js']));
    assert.deepEqual(texts(u.warnings), ['vendor/**']);
    assert.match(u.warnings[0].reason, /matched no finding/);
    assert.deepEqual(u.notJudged, []);
  });
  it('a path line is not judged when the set of files read is unknown', () => {
    const u = parse('vendor/**\n').usage(all, all, null);
    assert.deepEqual(texts(u.notJudged), ['vendor/**']);
    assert.deepEqual(u.warnings, []);
  });
  it('a line that suppressed a finding is applied: neither dead nor not judged', () => {
    const m = parse('vendor/**\n');
    m.matchKind(vendorFinding);
    const u = m.usage(all, all, R(['vendor/a.js']));
    assert.equal(u.applied, 1);
    assert.deepEqual(u.warnings, []);
    assert.deepEqual(u.notJudged, []);
  });
  it('a *:rule line is not judged: no module is named, so no emitter is known to have run', () => {
    const u = parse('*:some-rule\n').usage(all, all, R(['src/a.js']));
    assert.deepEqual(u.warnings, []);
    assert.deepEqual(texts(u.notJudged), ['*:some-rule']);
  });
  it('a module-scoped line whose module did not run is not judged; with the module run it is dead', () => {
    const m = parse('seo:title\n');
    const files = R(['src/a.js']);
    assert.deepEqual(texts(m.usage(all, new Set(['accessibility']), files).notJudged), ['seo:title']);
    assert.deepEqual(m.usage(all, new Set(['accessibility']), files).warnings, []);
    assert.deepEqual(texts(m.usage(all, all, files).warnings), ['seo:title']);
  });
  it('a module line scoped by @glob is not judged until a file under the glob was read', () => {
    const m = parse('seo:title@docs/**\n');
    assert.deepEqual(texts(m.usage(all, all, R(['src/a.js'])).notJudged), ['seo:title@docs/**']);
    assert.deepEqual(texts(m.usage(all, all, R(['docs/x.md'])).warnings), ['seo:title@docs/**']);
  });
  it('a module line is judged on what THAT module read, not what another module read (per-module control)', () => {
    const m = parse('seo:title@vendor/**\n');
    const aRead = new Map([['accessibility', new Set(['vendor/x'])], ['seo', new Set(['src/a.js'])]]);
    const u = m.usage(all, all, aRead);
    assert.deepEqual(u.warnings, []);
    assert.deepEqual(texts(u.notJudged), ['seo:title@vendor/**']);
    assert.match(u.notJudged[0].reason, /module "seo" read no file under its path/);
    const bothRead = new Map([['accessibility', new Set(['vendor/x'])], ['seo', new Set(['vendor/x'])]]);
    assert.deepEqual(texts(parse('seo:title@vendor/**\n').usage(all, all, bothRead).warnings), ['seo:title@vendor/**']);
    assert.deepEqual(texts(parse('vendor/**\n').usage(all, all, aRead).warnings), ['vendor/**']);
  });
});
