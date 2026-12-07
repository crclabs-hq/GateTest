'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { GO_SPEC, enclosingGoFunc, deferInLoop } = require('../src/core/language-rules/go');

function expect(actual) {
  return {
    toBe(expected) { assert.strictEqual(actual, expected); },
    toEqual(expected) { assert.deepStrictEqual(actual, expected); },
    toBeNull() { assert.strictEqual(actual, null); },
    toContain(expected) {
      if (typeof actual === 'string') {
        assert.ok(actual.includes(expected), `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(expected)}`);
      } else {
        assert.ok(Array.isArray(actual) && actual.includes(expected), `Expected array to contain ${JSON.stringify(expected)}`);
      }
    },
  };
}

function getRule(name) {
  const rule = GO_SPEC.patterns.find((p) => p.name === name);
  if (!rule) throw new Error(`Missing GO_SPEC rule: ${name}`);
  return rule;
}

function maskGoLine(line) {
  return line.replace(/"(?:\\.|[^"\\])*"/g, (m) => '"' + ' '.repeat(m.length - 2) + '"');
}

function makeCtx(lines, index) {
  const maskedLines = lines.map(maskGoLine);
  return {
    raw: lines[index],
    masked: maskedLines[index],
    rawLines: lines,
    maskedLines,
    index,
  };
}

describe('GO_SPEC metadata', () => {
  test('exposes Go language metadata and expected rules', () => {
    expect(GO_SPEC.name).toBe('go');
    expect(GO_SPEC.displayName).toBe('Go');
    expect(GO_SPEC.extensions).toEqual(['.go']);
    expect(GO_SPEC.mask).toBe(true);

    const names = GO_SPEC.patterns.map((p) => p.name);
    expect(names).toContain('ignored-error');
    expect(names).toContain('panic-in-lib');
    expect(names).toContain('sql-sprintf');
    expect(names).toContain('sql-sprintf-identifier');
    expect(names).toContain('defer-in-loop');
    expect(names).toContain('tls-insecure-skip-verify');
    expect(names).toContain('http-no-timeout');
  });
});

describe('enclosingGoFunc', () => {
  test('finds top-level function and method names', () => {
    const fnLines = [
      'package store',
      '',
      'func LoadConfig() error {',
      '\tpanic("boom")',
      '}',
    ];
    expect(enclosingGoFunc(fnLines, 3)).toBe('LoadConfig');

    const ptrMethodLines = [
      'package store',
      'func (s *Store) MustOpen(path string) {',
      '\tpanic(path)',
      '}',
    ];
    expect(enclosingGoFunc(ptrMethodLines, 2)).toBe('MustOpen');

    const valMethodLines = [
      'package store',
      'func (s Store) mustParse(raw string) {',
      '\tpanic(raw)',
      '}',
    ];
    expect(enclosingGoFunc(valMethodLines, 2)).toBe('mustParse');
  });

  test('climbs past indented closures to the enclosing top-level func', () => {
    const lines = [
      'package server',
      'func Serve() {',
      '\tgo func() {',
      '\t\tpanic("worker")',
      '\t}()',
      '}',
    ];
    expect(enclosingGoFunc(lines, 3)).toBe('Serve');
  });

  test('returns null before any top-level function declaration', () => {
    const lines = ['package store', 'var ready = true'];
    expect(enclosingGoFunc(lines, 1)).toBeNull();
  });
});

describe('go:panic-in-lib', () => {
  const rule = getRule('panic-in-lib');

  test('matches panic() calls and ignores non-panic identifiers', () => {
    expect(rule.pattern.test('\tpanic(err)')).toBe(true);
    expect(rule.pattern.test('\tpanic ("unrecoverable")')).toBe(true);
    expect(rule.pattern.test('\tmyPanic(err)')).toBe(false);
    expect(rule.pattern.test('\tpanicCount := 0')).toBe(false);
  });

  test('quiets panic in executable package main but flags non-main packages', () => {
    const mainPkg = makeCtx([
      'package main',
      '',
      'func run() {',
      '\tpanic(err)',
      '}',
    ], 3);
    expect(rule.quietIf(mainPkg)).toContain('package main');

    const indentedMainPkg = makeCtx([
      '  package main',
      'func helper() {',
      '\tpanic(err)',
      '}',
    ], 2);
    expect(rule.quietIf(indentedMainPkg)).toContain('package main');

    const mainPrefixPkg = makeCtx([
      'package mainutil',
      '',
      'func run() {',
      '\tpanic(err)',
      '}',
    ], 3);
    expect(rule.quietIf(mainPrefixPkg)).toBeNull();

    const libPkg = makeCtx([
      'package store',
      '',
      'func Open() error {',
      '\tpanic(err)',
      '}',
    ], 3);
    expect(rule.quietIf(libPkg)).toBeNull();
  });

  test('quiets panic in init and main entrypoints, not functions with similar prefixes', () => {
    const initCtx = makeCtx([
      'package config',
      'func init() {',
      '\tpanic("bad config")',
      '}',
    ], 2);
    expect(rule.quietIf(initCtx)).toContain('initialisation');

    const mainFnCtx = makeCtx([
      'func main() {',
      '\tpanic("fatal")',
      '}',
    ], 1);
    expect(rule.quietIf(mainFnCtx)).toContain('entrypoint');

    const initHelperCtx = makeCtx([
      'package config',
      'func initConfig() {',
      '\tpanic("bad config")',
      '}',
    ], 2);
    expect(rule.quietIf(initHelperCtx)).toBeNull();

    const mainLoopCtx = makeCtx([
      'package worker',
      'func mainLoop() {',
      '\tpanic("fatal")',
      '}',
    ], 2);
    expect(rule.quietIf(mainLoopCtx)).toBeNull();
  });

  test('quiets Must* and must* contract helpers while flagging unrelated words starting with must', () => {
    const quietHelpers = [
      'func MustCompile(expr string) {',
      'func Must(v any, err error) {',
      'func mustParse(raw string) {',
      'func must(err error) {',
      'func must_init() {',
      'func (c *Client) MustConnect() {',
      'func (c *Client) mustDial() {',
    ];

    for (const header of quietHelpers) {
      const ctx = makeCtx(['package lib', header, '\tpanic(err)', '}'], 2);
      expect(rule.quietIf(ctx)).toContain('Must*/must*');
    }

    const nonHelpers = [
      'func muster(items []string) {',
      'func mustache(tmpl string) {',
      'func Mustard() {',
      'func load() {',
    ];

    for (const header of nonHelpers) {
      const ctx = makeCtx(['package lib', header, '\tpanic(err)', '}'], 2);
      expect(rule.quietIf(ctx)).toBeNull();
    }
  });

  test('does not quiet panic outside any function in a library package', () => {
    const ctx = makeCtx([
      'package lib',
      'var _ = func() int { panic("init") }()',
    ], 1);
    expect(rule.quietIf(ctx)).toBeNull();
  });
});

describe('deferInLoop', () => {
  test('detects defer directly inside a for loop and inside nested blocks in a loop', () => {
    const direct = makeCtx([
      'func readAll(paths []string) error {',
      '\tfor _, p := range paths {',
      '\t\tf, err := os.Open(p)',
      '\t\tdefer f.Close()',
      '\t}',
      '\treturn nil',
      '}',
    ], 3);
    expect(deferInLoop(direct)).toBe(true);

    const nested = makeCtx([
      'func readAll(paths []string) error {',
      '\tfor _, p := range paths {',
      '\t\tif p != "" {',
      '\t\t\tdefer cleanup(p)',
      '\t\t}',
      '\t}',
      '\treturn nil',
      '}',
    ], 3);
    expect(deferInLoop(nested)).toBe(true);
  });

  test('allows defer inside a closure in a loop or directly in a function', () => {
    const closureFix = makeCtx([
      'func readAll(paths []string) error {',
      '\tfor _, p := range paths {',
      '\t\tfunc(path string) {',
      '\t\t\tf, _ := os.Open(path)',
      '\t\t\tdefer f.Close()',
      '\t\t}(p)',
      '\t}',
      '\treturn nil',
      '}',
    ], 4);
    expect(deferInLoop(closureFix)).toBe(false);

    const topLevelDefer = makeCtx([
      'func readOne(p string) error {',
      '\tf, err := os.Open(p)',
      '\tdefer f.Close()',
      '\treturn err',
      '}',
    ], 2);
    expect(deferInLoop(topLevelDefer)).toBe(false);

    const nonDefer = makeCtx([
      'func walk(xs []int) {',
      '\tfor _, x := range xs {',
      '\t\tprocess(x)',
      '\t}',
      '}',
    ], 2);
    expect(deferInLoop(nonDefer)).toBe(false);
  });
});

describe('go:ignored-error', () => {
  const rule = getRule('ignored-error');

  test('flags discarded call errors and ignores range loops and comma-ok type assertions', () => {
    const discarded = '\tf, _ := os.Open(path)';
    expect(rule.pattern.test(discarded)).toBe(true);
    expect(rule.quietIf({ masked: discarded })).toBeNull();

    const rangeLoop = '\tfor i, _ := range getItems() {';
    expect(rule.pattern.test(rangeLoop)).toBe(false);

    const typeAssertions = [
      '\ts, _ := v.(string)',
      '\tp, _ := v.(*http.Request)',
      '\tb, _ := v.([]byte)',
    ];
    for (const line of typeAssertions) {
      expect(rule.pattern.test(line)).toBe(true);
      expect(rule.quietIf({ masked: line })).toContain('type assertion');
    }
  });
});

describe('go:sql-sprintf and go:sql-sprintf-identifier', () => {
  const valueRule = getRule('sql-sprintf');
  const identRule = getRule('sql-sprintf-identifier');

  test('flags SQL value interpolation as sql-sprintf', () => {
    const ctx = makeCtx([
      'func findUser(db *sql.DB, name string) {',
      '\tq := fmt.Sprintf("SELECT id FROM users WHERE name = \'%s\'", name)',
      '\tdb.Query(q)',
      '}',
    ], 1);
    expect(valueRule.detect(ctx)).toBe(true);
    expect(identRule.detect(ctx)).toBe(false);
  });

  test('classifies untainted table or sequence identifier with bound values as sql-sprintf-identifier', () => {
    const tableCtx = makeCtx([
      'func findUser(db *sql.DB, id int) {',
      '\ttable := "users"',
      '\tq := fmt.Sprintf("SELECT id FROM %s WHERE id = $1", table)',
      '\tdb.Query(q, id)',
      '}',
    ], 2);
    expect(valueRule.detect(tableCtx)).toBe(false);
    expect(identRule.detect(tableCtx)).toBe(true);

    const seqCtx = makeCtx([
      'func resetSeq(db *sql.DB, id int) {',
      '\tseq := "users_id_seq"',
      '\tq := fmt.Sprintf("SELECT setval(\'%s\', id) FROM users WHERE id = $1", seq)',
      '\tdb.Exec(q, id)',
      '}',
    ], 2);
    expect(valueRule.detect(seqCtx)).toBe(false);
    expect(identRule.detect(seqCtx)).toBe(true);
  });

  test('escalates tainted identifier interpolation (direct and multi-hop) to sql-sprintf', () => {
    const directTaint = makeCtx([
      'func findUser(db *sql.DB, r *http.Request) {',
      '\ttable := r.URL.Query().Get("table")',
      '\tq := fmt.Sprintf("SELECT id FROM %s WHERE id = $1", table)',
      '\tdb.Query(q, 1)',
      '}',
    ], 2);
    expect(valueRule.detect(directTaint)).toBe(true);
    expect(identRule.detect(directTaint)).toBe(false);

    const multiHopTaint = makeCtx([
      'func findUser(db *sql.DB, r *http.Request) {',
      '\traw := r.FormValue("tbl")',
      '\tcleaned := strings.TrimSpace(raw)',
      '\tq := fmt.Sprintf("SELECT id FROM %s WHERE id = ?", cleaned)',
      '\tdb.Query(q, 1)',
      '}',
    ], 3);
    expect(valueRule.detect(multiHopTaint)).toBe(true);
    expect(identRule.detect(multiHopTaint)).toBe(false);
  });

  test('escalates identifier interpolation with no bound placeholders and ignores %d-only queries', () => {
    const unboundCtx = makeCtx([
      'func dumpTable(db *sql.DB) {',
      '\ttable := "users"',
      '\tq := fmt.Sprintf("SELECT id FROM %s", table)',
      '\tdb.Query(q)',
      '}',
    ], 2);
    expect(valueRule.detect(unboundCtx)).toBe(true);
    expect(identRule.detect(unboundCtx)).toBe(false);

    const intVerbCtx = makeCtx([
      'func limitQuery(db *sql.DB, n int) {',
      '\tq := fmt.Sprintf("SELECT id FROM users LIMIT %d", n)',
      '\tdb.Query(q)',
      '}',
    ], 1);
    expect(valueRule.detect(intVerbCtx)).toBe(false);
    expect(identRule.detect(intVerbCtx)).toBe(false);
  });
});

describe('GO_SPEC line pattern rules', () => {
  test('tls-insecure-skip-verify detects true, ignores false, and exempts custom TLS verifiers', () => {
    const rule = getRule('tls-insecure-skip-verify');
    expect(rule.detect(makeCtx(['\t&tls.Config{InsecureSkipVerify: true}'], 0))).toBe(true);
    expect(rule.detect(makeCtx(['\tcfg.InsecureSkipVerify = true'], 0))).toBe(true);
    expect(rule.detect(makeCtx(['\t&tls.Config{InsecureSkipVerify: false}'], 0))).toBe(false);
    expect(rule.detect(makeCtx([
      'func dialPinned() {',
      '\tcfg := &tls.Config{InsecureSkipVerify: true, VerifyPeerCertificate: verifyPin}',
      '}',
    ], 1))).toBe(false);
  });

  test('http-no-timeout matches ListenAndServe and ListenAndServeTLS only on http package', () => {
    const rule = getRule('http-no-timeout');
    expect(rule.detect(makeCtx(['\thttp.ListenAndServe(":8080", nil)'], 0))).toBe(true);
    expect(rule.detect(makeCtx(['\thttp.ListenAndServeTLS(":443", cert, key, nil)'], 0))).toBe(true);
    expect(rule.detect(makeCtx(['\tsrv.ListenAndServe()'], 0))).toBe(false);
    expect(rule.detect(makeCtx(['\ts.http.ListenAndServe()'], 0))).toBe(false);
  });

  test('fmt-println-lib and goroutine-wait-missing match expected Go idioms', () => {
    const printlnRule = getRule('fmt-println-lib');
    expect(printlnRule.pattern.test('\tfmt.Println("debug")')).toBe(true);
    expect(printlnRule.pattern.test('\tlog.Println("info")')).toBe(false);

    const goroutineRule = getRule('goroutine-wait-missing');
    expect(goroutineRule.pattern.test('\tgo func() {')).toBe(true);
    expect(goroutineRule.pattern.test('\tgo runWorker(ctx)')).toBe(false);
  });
});
