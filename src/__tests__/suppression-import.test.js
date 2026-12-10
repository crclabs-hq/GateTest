'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyze, plan, apply, run, toGlob, parseProps, SONAR_RULE_MODULES } = require('../core/suppression-import');
const { loadAcceptedRisks } = require('../core/accept-risk');

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-suppress-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readRel(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function futureDate() {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function snykIgnore(id, pth, extra = []) {
  return ['ignore:', `  ${id}:`, `    - '${pth}':`, ...extra.map((l) => `        ${l}`), ''].join('\n');
}

describe('toGlob', () => {
  test.each([
    ['node_modules', '**/node_modules/**'],
    ['dist/', '**/dist/**'],
    ['/build', 'build/**'],
    ['*.min.js', '**/*.min.js'],
    ['.env', '**/.env'],
    ['src/app.js', 'src/app.js'],
    ['src/**', 'src/**'],
    ['  vendor/lib  ', 'vendor/lib/**'],
  ])('converts %s to %s', (input, glob) => {
    expect(toGlob(input)).toEqual({ glob });
  });

  test.each([
    ['   ', 'empty pattern'],
    ['!keep.js', 'negated'],
    [':include .gitignore', 'directive'],
    ['/', 'selects nothing'],
    ['my dir/file.js', 'whitespace'],
    ['pkg@1.0/file.js', '"@"'],
  ])('refuses %p with a reason', (input, fragment) => {
    const result = toGlob(input);
    expect(result.glob).toBeUndefined();
    expect(result.reason).toContain(fragment);
  });
});

describe('parseProps', () => {
  test('reads = and : separators, skips comments and joins continuations', () => {
    const props = parseProps([
      '# a=comment',
      '! b=comment',
      'sonar.projectKey = demo ',
      'sonar.sources: src',
      'sonar.exclusions=a/**,\\',
      '    b/**',
    ].join('\r\n'));
    expect(props).toEqual({
      'sonar.projectKey': 'demo',
      'sonar.sources': 'src',
      'sonar.exclusions': 'a/**,b/**',
    });
  });
});

describe('analyze: .snyk', () => {
  test('imports global and code excludes and reports negations', () => {
    write('.snyk', "exclude:\n  global:\n    - dist/\n  code:\n    - src/app.js\n    - '!src/keep.js'\n");
    const out = analyze(root);
    expect(out.sources).toEqual(['.snyk']);
    expect(out.ignoreLines.map((l) => l.line)).toEqual(['**/dist/**', 'src/app.js']);
    expect(out.notChecked).toHaveLength(1);
    expect(out.notChecked[0].entry).toBe('exclude !src/keep.js');
  });

  test('turns a CVE ignore without expiry into a permanent ignore line', () => {
    write('.snyk', snykIgnore('CVE-2021-23337', '*', ['reason: not reachable']));
    const out = analyze(root);
    expect(out.ignoreLines).toEqual([
      { source: '.snyk', line: 'cve-feed:advisory:CVE-2021-23337', comment: 'snyk ignore: not reachable' },
    ]);
    expect(out.acceptedRisks).toEqual([]);
  });

  test('turns an unexpired GHSA ignore into an accepted risk keyed to the last package', () => {
    const until = futureDate();
    write('.snyk', snykIgnore('GHSA-abcd-1234-efgh', 'express > lodash', ['reason: waiting on upstream', `expires: ${until}T00:00:00.000Z`]));
    const out = analyze(root);
    expect(out.ignoreLines).toEqual([]);
    expect(out.acceptedRisks).toEqual([
      {
        source: '.snyk',
        id: 'cveFeed:cve-feed:advisory:GHSA-abcd-1234-efgh:lodash',
        reason: 'waiting on upstream',
        until,
        by: 'import-suppressions',
      },
    ]);
  });

  test('does not import an expired ignore', () => {
    write('.snyk', snykIgnore('CVE-2021-23337', 'lodash', ['expires: 2000-01-01T00:00:00.000Z']));
    const out = analyze(root);
    expect(out.ignoreLines).toEqual([]);
    expect(out.acceptedRisks).toEqual([]);
    expect(out.notChecked[0].reason).toContain('expired 2000-01-01');
  });

  test('does not make an expiring wildcard-path ignore permanent', () => {
    write('.snyk', snykIgnore('CVE-2021-23337', '*', [`expires: ${futureDate()}`]));
    const out = analyze(root);
    expect(out.ignoreLines).toEqual([]);
    expect(out.acceptedRisks).toEqual([]);
    expect(out.notChecked[0].reason).toContain('names no package path');
  });

  test('reports Snyk-only advisory ids as not checked', () => {
    write('.snyk', snykIgnore('SNYK-JS-LODASH-1018905', 'lodash', ['reason: x']));
    const out = analyze(root);
    expect(out.ignoreLines).toEqual([]);
    expect(out.notChecked[0].entry).toBe('SNYK-JS-LODASH-1018905 (path lodash)');
    expect(out.notChecked[0].reason).toContain('no GateTest equivalent');
  });

  test('reports unparseable YAML instead of throwing', () => {
    write('.snyk', 'ignore: [unclosed\n');
    const out = analyze(root);
    expect(out.notChecked).toHaveLength(1);
    expect(out.notChecked[0].entry).toBe('(whole file)');
    expect(out.notChecked[0].reason).toContain('unparseable YAML');
  });
});

describe('analyze: .semgrepignore and Sonar', () => {
  test('imports semgrep patterns, skipping comments and blank lines', () => {
    write('.semgrepignore', '# comment\n\ntests/\n:include .gitignore\n');
    const out = analyze(root);
    expect(out.ignoreLines.map((l) => l.line)).toEqual(['**/tests/**']);
    expect(out.notChecked.map((n) => n.entry)).toEqual([':include .gitignore']);
  });

  test('maps sonar exclusions and multicriteria entries', () => {
    const p = 'sonar.issue.ignore.multicriteria';
    write('sonar-project.properties', [
      'sonar.exclusions=**/gen/**, **/*.pb.go',
      `${p}=e1,e2,e3,e4`,
      `${p}.e1.ruleKey=java:S2068`,
      `${p}.e1.resourceKey=**/*.java`,
      `${p}.e2.ruleKey=*`,
      `${p}.e2.resourceKey=legacy/**`,
      `${p}.e3.ruleKey=java:S1135`,
      `${p}.e3.resourceKey=**/*.java`,
      `${p}.e4.ruleKey=java:S2068`,
    ].join('\n'));
    const out = analyze(root);
    expect(out.ignoreLines.map((l) => l.line)).toEqual([
      '**/gen/**',
      '**/*.pb.go',
      'secrets@**/*.java',
      'legacy/**',
    ]);
    expect(out.notChecked).toHaveLength(2);
    expect(out.notChecked[0].reason).toContain('no mapped GateTest module');
    expect(out.notChecked[1].reason).toContain('lacks ruleKey or resourceKey');
  });

  test('exposes a frozen Sonar rule map', () => {
    expect(SONAR_RULE_MODULES.S6418).toBe('secrets');
    expect(Object.isFrozen(SONAR_RULE_MODULES)).toBe(true);
  });
});

describe('analyze: NOSONAR and missing sources', () => {
  test('counts NOSONAR in source files only, outside excluded directories', () => {
    write('a.js', 'x(); // NOSONAR\ny(); // NOSONAR\n');
    write('sub/b.py', 'pass  # NOSONAR\n');
    write('notes.md', 'NOSONAR\n');
    write('node_modules/dep/index.js', '// NOSONAR\n');
    const out = analyze(root);
    expect(out.inline).toEqual({ 'a.js': 2, 'sub/b.py': 1 });
    expect(out.truncated).toBe(false);
  });

  test('says nothing was imported when no source file exists', () => {
    const out = analyze(root);
    expect(out.sources).toEqual([]);
    expect(out.notChecked).toHaveLength(1);
    expect(out.notChecked[0].source).toBe('all');
  });
});

describe('plan and apply', () => {
  test('skips existing and duplicate lines and preserves current content', () => {
    write('.gatetestignore', '**/dist/**');
    write('.semgrepignore', 'dist/\ncoverage/\ncoverage/\n');
    const p = plan(root, analyze(root));
    expect(p.ignoreAdd).toEqual([
      '# imported from .semgrepignore: semgrepignore coverage/',
      '**/coverage/**',
    ]);
    apply(root, p);
    expect(readRel('.gatetestignore')).toBe(
      '**/dist/**\n# imported from .semgrepignore: semgrepignore coverage/\n**/coverage/**\n',
    );
  });

  test('records accepted risks once', () => {
    write('.snyk', snykIgnore('CVE-2021-23337', 'lodash', ['reason: temporary', `expires: ${futureDate()}`]));
    const first = plan(root, analyze(root));
    expect(first.risksAdd).toHaveLength(1);
    apply(root, first);

    const ids = loadAcceptedRisks(root).map((r) => r.id);
    expect(ids).toEqual(['cveFeed:cve-feed:advisory:CVE-2021-23337:lodash']);
    expect(plan(root, analyze(root)).risksAdd).toEqual([]);
  });
});

describe('run', () => {
  test('exits 1 when there are no sources', () => {
    const { code, text } = run(root);
    expect(code).toBe(1);
    expect(text).toContain('no sources');
    expect(fs.existsSync(path.join(root, '.gatetestignore'))).toBe(false);
  });

  test('dry run shows the diff without writing', () => {
    write('.semgrepignore', 'dist/\n');
    const { code, text } = run(root, { dryRun: true });
    expect(code).toBe(0);
    expect(text).toContain('(dry run, nothing written)');
    expect(text).toContain('+ **/dist/**');
    expect(fs.existsSync(path.join(root, '.gatetestignore'))).toBe(false);
  });

  test('json output reports a write, then no write on the second run', () => {
    write('.semgrepignore', 'dist/\n!dist/keep.js\n');
    const first = JSON.parse(run(root, { json: true }).text);
    expect(first.wrote).toBe(true);
    expect(first.imported).toBe(1);
    expect(first.notChecked).toHaveLength(1);

    const contents = readRel('.gatetestignore');
    const second = JSON.parse(run(root, { json: true }).text);
    expect(second.wrote).toBe(false);
    expect(second.diff).toBe('');
    expect(readRel('.gatetestignore')).toBe(contents);
  });

  test('text output lists every not-checked entry', () => {
    write('.semgrepignore', '!keep.js\n');
    const { text } = run(root);
    expect(text).toContain('imported 0, NOT CHECKED 1');
    expect(text).toContain('NOT CHECKED [.semgrepignore] !keep.js: negated pattern');
  });
});
