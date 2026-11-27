'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  tokenizeRust,
  scanRustSource,
  scanRustDirectory,
  RUST_PROVER_RULES,
} = require('../src/core/rust-ast-prover');

describe('Rust security prover metadata', () => {
  it('exposes all 5 frozen rules with exact CWE, OWASP, severity, and standing', () => {
    assert.ok(Object.isFrozen(RUST_PROVER_RULES));
    const expected = {
      'rust-command-injection': { cwe: 'CWE-78', standing: 'BLOCKED' },
      'rust-sql-injection': { cwe: 'CWE-89', standing: 'BLOCKED' },
      'rust-tls-danger-accept-invalid': { cwe: 'CWE-295', standing: 'BLOCKED' },
      'rust-path-traversal': { cwe: 'CWE-22', standing: 'BLOCKED' },
      'rust-unsafe-missing-safety-comment': { cwe: 'CWE-119', standing: 'ADVISORY' },
    };
    assert.deepEqual(Object.keys(RUST_PROVER_RULES).sort(), Object.keys(expected).sort());
    for (const [id, spec] of Object.entries(expected)) {
      assert.equal(RUST_PROVER_RULES[id].cwe, spec.cwe);
      assert.equal(RUST_PROVER_RULES[id].standing, spec.standing);
      assert.ok(RUST_PROVER_RULES[id].owasp);
      assert.ok(RUST_PROVER_RULES[id].severity);
    }
  });
});

describe('tokenizeRust lexer correctness', () => {
  it('distinguishes Rust lifetimes from char literals without mis-lexing', () => {
    const src = [
      "fn pick<'a>(x: &'a str, fallback: &'static str) -> char {",
      "    let a = 'a';",
      "    let nl = '\\n';",
      "    let b = b'z';",
      "    'outer: loop { break 'outer; }",
      '    a',
      '}',
    ].join('\n');
    const { tokens } = tokenizeRust(src);
    const lifetimes = tokens.filter((t) => t.type === 'lifetime').map((t) => t.value);
    const chars = tokens.filter((t) => t.type === 'char').map((t) => t.value);
    assert.deepEqual(lifetimes, ["'a", "'a", "'static", "'outer", "'outer"]);
    assert.deepEqual(chars, ['a', '\\n', 'z']);
  });

  it('handles nested block comments, raw strings r#"..."#, escaped quotes, and unsafe scope depth', () => {
    const src = [
      '/* outer /* nested */ still comment .danger_accept_invalid_certs(true) */',
      'let raw = r#"contains "quotes" and .danger_accept_invalid_certs(true)"#;',
      'let esc = "escaped \\"quote\\" here";',
      'let kw = r#match;',
      'unsafe {',
      '    let inner = 1;',
      '}',
    ].join('\n');
    const { tokens, comments } = tokenizeRust(src);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].type, 'block');
    const strings = tokens.filter((t) => t.type === 'string');
    assert.equal(strings.length, 2);
    assert.equal(strings[0].raw, true);
    assert.ok(strings[0].value.includes('contains "quotes"'));
    assert.ok(tokens.some((t) => t.type === 'ident' && t.value === 'match'));
    const innerTok = tokens.find((t) => t.type === 'ident' && t.value === 'inner');
    assert.equal(innerTok.unsafeDepth, 1);
    assert.equal(innerTok.braceDepth, 1);
    const res = scanRustSource(src, 'lex.rs');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 1: rust-command-injection (CWE-78, BLOCKED)', () => {
  it('flags Command::new shell + -c / /C with formatted or variable command', () => {
    const src = [
      'use std::process::Command;',
      'fn run_shell(user_input: &str) {',
      '    Command::new("sh").arg("-c").arg(format!("ls {}", user_input)).output().unwrap();',
      '    std::process::Command::new("/bin/bash").arg("-c").arg(user_input).status().unwrap();',
      '    Command::new("cmd").arg("/C").arg(user_input).output().unwrap();',
      '    Command::new("zsh").args(["-c", user_input]).output().unwrap();',
      '    let mut c = Command::new("powershell");',
      '    c.arg("-Command");',
      '    c.arg(user_input);',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'cmd.rs');
    const hits = res.findings.filter((f) => f.ruleId === 'rust-command-injection');
    assert.equal(hits.length, 5);
    assert.deepEqual(hits.map((h) => h.line), [3, 4, 5, 6, 9]);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(hits[0].cwe, 'CWE-78');
  });

  it('passes negative controls: non-shell Command and pure string literal shell arg', () => {
    const src = [
      'use std::process::Command;',
      'fn safe_cmds(branch: &str) {',
      '    Command::new("git").arg("checkout").arg(branch).status().unwrap();',
      '    Command::new("sh").arg("-c").arg("echo ok").output().unwrap();',
      '    Command::new("bash").args(["-c", r#"echo "safe""#]).output().unwrap();',
      '    /* Command::new("sh").arg("-c").arg(branch); */',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'cmd_safe.rs');
    assert.equal(res.findings.length, 0);
    assert.equal(res.status, 'PASSED');
  });
});

describe('Rule 2: rust-sql-injection (CWE-89, BLOCKED)', () => {
  it('flags direct and local-variable format! SQL into query/query_as/execute/fetch/batch_execute', () => {
    const src = [
      'async fn bad_sql(pool: &Pool, id: &str, name: &str) {',
      '    sqlx::query(&format!("SELECT * FROM users WHERE id = {}", id)).fetch_one(pool).await;',
      '    let q = format!("UPDATE users SET name = \'{name}\' WHERE id = {id}");',
      '    sqlx::query_as::<_, User>(&q).fetch_all(pool).await;',
      '    let del = format!("DELETE FROM sessions WHERE token = {}", id);',
      '    pool.execute(&del).await;',
      '    let ins = format!("INSERT INTO audit VALUES (\'{}\')", name);',
      '    pool.batch_execute(&ins).await;',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'sql.rs');
    const hits = res.findings.filter((f) => f.ruleId === 'rust-sql-injection');
    assert.equal(hits.length, 4);
    assert.deepEqual(hits.map((h) => h.line), [2, 4, 6, 8]);
    assert.equal(hits[0].standing, 'BLOCKED');
    assert.equal(hits[0].cwe, 'CWE-89');
  });

  it('passes negative control: parameterized sqlx::query with .bind()', () => {
    const src = [
      'async fn safe_sql(pool: &Pool, user_id: i64) {',
      '    sqlx::query("SELECT * FROM users WHERE id = $1").bind(user_id).fetch_one(pool).await;',
      '    sqlx::query_as::<_, User>("SELECT id FROM users WHERE id = $1").bind(user_id).fetch_all(pool).await;',
      '    let greeting = format!("Hello {}", user_id);',
      '    let _ = greeting;',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'sql_safe.rs');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 3: rust-tls-danger-accept-invalid (CWE-295, BLOCKED)', () => {
  it('flags danger_accept_invalid_certs(true) and danger_accept_invalid_hostnames(true)', () => {
    const src = [
      'fn bad_tls() {',
      '    let _a = reqwest::Client::builder().danger_accept_invalid_certs(true).build();',
      '    let _b = reqwest::Client::builder().danger_accept_invalid_hostnames(true).build();',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'tls.rs');
    assert.equal(res.findings.length, 2);
    assert.deepEqual(res.findings.map((f) => f.line), [2, 3]);
    assert.equal(res.findings[0].cwe, 'CWE-295');
    assert.equal(res.findings[0].standing, 'BLOCKED');
  });

  it('passes negative controls: false arguments, comments, and string literals', () => {
    const src = [
      'fn safe_tls() {',
      '    let _a = reqwest::Client::builder().danger_accept_invalid_certs(false).build();',
      '    let _b = reqwest::Client::builder().danger_accept_invalid_hostnames(false).build();',
      '    // .danger_accept_invalid_certs(true)',
      '    /* nested /* .danger_accept_invalid_hostnames(true) */ comment */',
      '    let _doc = ".danger_accept_invalid_certs(true)";',
      '    let _raw = r#".danger_accept_invalid_hostnames(true)"#;',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'tls_safe.rs');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 4: rust-path-traversal (CWE-22, BLOCKED)', () => {
  it('flags unguarded fs::read*, fs::write, File::open, and Path::new(...).join(var)', () => {
    const src = [
      'use std::fs::{self, File};',
      'use std::path::Path;',
      'fn bad_paths(user_file: &str) {',
      '    let _ = fs::read_to_string(format!("/srv/data/{}", user_file));',
      '    let _ = fs::write(format!("/srv/out/{user_file}"), b"hi");',
      '    let _ = File::open(user_file);',
      '    let _ = Path::new("/srv/uploads").join(user_file);',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'paths.rs');
    const hits = res.findings.filter((f) => f.ruleId === 'rust-path-traversal');
    assert.equal(hits.length, 4);
    assert.deepEqual(hits.map((h) => h.line), [4, 5, 6, 7]);
    assert.equal(hits[0].cwe, 'CWE-22');
    assert.equal(hits[0].standing, 'BLOCKED');
  });

  it('passes negative controls: literal paths and canonicalize + starts_with guarded scope', () => {
    const src = [
      'use std::fs::{self, File};',
      'use std::path::Path;',
      'fn safe_literal() {',
      '    let _ = fs::read_to_string("config.toml");',
      '    let _ = File::open("/etc/hosts");',
      '    let _ = Path::new("/srv/uploads").join("readme.txt");',
      '}',
      'fn safe_guarded(base: &Path, name: &str) -> std::io::Result<String> {',
      '    let candidate = Path::new(base).join(name).canonicalize()?;',
      '    if !candidate.starts_with(&base) {',
      '        return Err(std::io::Error::other("escape"));',
      '    }',
      '    fs::read_to_string(&candidate)',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'paths_safe.rs');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 5: rust-unsafe-missing-safety-comment (CWE-119, ADVISORY)', () => {
  it('flags unsafe blocks with transmute, from_raw_parts(_mut), get_unchecked, or raw pointer deref', () => {
    const src = [
      'fn bad_unsafe(ptr: *mut u8, slice: &[u8], x: u32) {',
      '    let _a: f32 = unsafe { std::mem::transmute(x) };',
      '    let _b = unsafe { std::slice::from_raw_parts(ptr, 4) };',
      '    let _c = unsafe { std::slice::from_raw_parts_mut(ptr, 4) };',
      '    let _d = unsafe { *slice.get_unchecked(0) };',
      '    let _e = unsafe { *ptr };',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'unsafe.rs');
    const hits = res.findings.filter((f) => f.ruleId === 'rust-unsafe-missing-safety-comment');
    assert.equal(hits.length, 5);
    assert.deepEqual(hits.map((h) => h.line), [2, 3, 4, 5, 6]);
    assert.equal(hits[0].standing, 'ADVISORY');
    assert.equal(hits[0].cwe, 'CWE-119');
    assert.equal(res.status, 'ADVISORY');
  });

  it('passes negative controls: adjacent // SAFETY: comment and non-deref multiplication/types', () => {
    const src = [
      'fn safe_unsafe(ptr: *const u8, slice: &[u8], a: usize, b: usize) -> usize {',
      '    // SAFETY: bounds checked above',
      '    let _v = unsafe { slice.get_unchecked(0) };',
      '    // SAFETY: ptr is non-null, aligned, and valid for 4 bytes',
      '    // for the lifetime of this function.',
      '    let _s = unsafe { std::slice::from_raw_parts(ptr, 4) };',
      '    unsafe {',
      '        let _t: *const u8 = ptr;',
      '        a * b',
      '    }',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'unsafe_safe.rs');
    assert.equal(res.findings.length, 0);
    assert.equal(res.status, 'PASSED');
  });

  it('does not accept a stale // SAFETY: comment separated by an intervening code statement', () => {
    const src = [
      'fn stale_comment(ptr: *const u8) -> u8 {',
      '    // SAFETY: applies to something else',
      '    let _unrelated = 42;',
      '    unsafe { *ptr }',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'stale.rs');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].line, 4);
  });
});

describe('scanRustDirectory & O_NOFOLLOW symlink refusal', () => {
  it('scans .rs files, skips WALK_EXCLUDES dirs (target/), and refuses symlink escapes', (t) => {
    const root = makeTempDir('gt-rust-dir-');
    const outside = makeTempDir('gt-rust-outside-');
    t.after(() => {
      removeTempDir(root);
      removeTempDir(outside);
    });

    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'target', 'debug'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'src', 'main.rs'),
      'fn main() { let _ = reqwest::Client::builder().danger_accept_invalid_certs(true).build(); }\n',
    );
    fs.writeFileSync(
      path.join(root, 'target', 'debug', 'generated.rs'),
      'fn gen() { let _ = reqwest::Client::builder().danger_accept_invalid_certs(true).build(); }\n',
    );
    const outsideFile = path.join(outside, 'secret.rs');
    fs.writeFileSync(
      outsideFile,
      'fn leak() { let _ = reqwest::Client::builder().danger_accept_invalid_certs(true).build(); }\n',
    );
    fs.symlinkSync(outsideFile, path.join(root, 'src', 'escape.rs'));

    const res = scanRustDirectory(root);
    assert.equal(res.filesScanned, 1);
    assert.equal(res.skippedDirs, 1);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].file, 'src/main.rs');
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.notChecked.length, 1);
    assert.equal(res.notChecked[0].path, 'src/escape.rs');
    assert.match(res.notChecked[0].reason, /symlink rejected|O_NOFOLLOW/i);
  });
});

describe('linear-time performance stress test', () => {
  it('lexes and scans a 1 MB Rust source file in under 500 ms', () => {
    const chunk = [
      "fn helper<'a>(input: &'a str) -> usize {",
      '    /* outer /* nested */ comment */',
      '    let s = r#"raw string with "quotes" and \'a"#;',
      '    input.len() + s.len()',
      '}',
      '',
    ].join('\n');
    const repeats = Math.ceil((1024 * 1024) / chunk.length);
    const bigSrc = chunk.repeat(repeats);
    assert.ok(bigSrc.length >= 1024 * 1024);

    const t0 = performance.now();
    const res = scanRustSource(bigSrc, 'stress.rs');
    const elapsedMs = performance.now() - t0;

    assert.equal(res.findings.length, 0);
    assert.ok(res.stats.tokenCount > 100000);
    assert.ok(elapsedMs < 500, `Expected < 500 ms for 1 MB Rust file, took ${elapsedMs.toFixed(1)} ms`);
  });
});
