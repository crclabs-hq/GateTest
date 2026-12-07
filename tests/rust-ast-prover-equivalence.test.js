'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { tokenizeRust, scanRustSource } = require('../src/core/rust-ast-prover');

describe('rust-ast-prover fast-path & reusable-scope equivalence', () => {
  it('matches tokenizeRust tokenCount and commentCount on tricky Rust lexical constructs', () => {
    const cases = [
      '',
      '   \t\r\n  ',
      '// single line comment without trailing newline',
      '/* unterminated block comment',
      '/* outer /* middle /* inner */ still */ done */',
      'r"raw" r#"a "b" c"# r##"a "# b"## br#"bytes"# cr#"cstr"# r#"unterminated',
      '"normal" b"bytes" c"cstr" "escaped \\" \\\\ \\n" "unterminated',
      "b'a' b'\\n' b'\\x7f' b'unterminated",
      "'a' '\\n' '\\u{1F600}' '\uD83D\uDE00' 'a 'static '_ ' ''",
      'r#match r#type r#123 r# r## br cr',
      'let αβγ = 1_000u64 + 3.14f32; for i in 0..=10 { x <<= 1; y >>= 2; }',
      'a::b -> c => d..e == f != g <= h >= i && j || k << l >> m += n -= o *= p /= q %= r',
      'let x = a:\u043E;',
      'let x = a:\u043D;',
      'let x = a.\u2E2E;',
    ];
    for (let idx = 0; idx < cases.length; idx += 1) {
      const src = cases[idx];
      const lex = tokenizeRust(src);
      const res = scanRustSource(src, `lex_${idx}.rs`);
      assert.equal(res.status, 'PASSED', `case ${idx} status`);
      assert.equal(res.findings.length, 0, `case ${idx} findings`);
      assert.equal(res.stats.tokenCount, lex.tokens.length, `case ${idx} tokenCount`);
      assert.equal(res.stats.commentCount, lex.comments.length, `case ${idx} commentCount`);
      assert.equal(res.stats.unsafeBlocks, 0, `case ${idx} unsafeBlocks`);
    }
  });

  it('matches tokenizeRust stats across 300 seeded randomized clean Rust programs', () => {
    let seed = 0x5EED1234;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; };
    const pieces = [
      "fn f<'a>(x: &'a str) -> usize { ",
      'let a = 42u64 + 3.14; ',
      'let s = r#"hi "q" \'a"#; ',
      'let b = br##"x"#y"##; ',
      "let c = '\\n'; ",
      "let d = b'z'; ",
      "let e = '\uD83D\uDE00'; ",
      '/* a /* b */ c */ ',
      '// line comment\n',
      'let k = r#match; ',
      '0..=10 ',
      'x <<= 1; y >>= 2; ',
      "'lbl: loop { break 'lbl; } ",
      'let lit = "hello \\"world\\""; ',
      'let u = αβγ_1; ',
      '} ',
      '{\n',
      '\n',
    ];
    for (let t = 0; t < 300; t += 1) {
      const n = 5 + (rnd() % 25);
      let src = '';
      for (let p = 0; p < n; p += 1) src += pieces[rnd() % pieces.length];
      const lex = tokenizeRust(src);
      const res = scanRustSource(src, `rnd_${t}.rs`);
      assert.equal(res.stats.tokenCount, lex.tokens.length, `rnd ${t} tokenCount`);
      assert.equal(res.stats.commentCount, lex.comments.length, `rnd ${t} commentCount`);
      assert.equal(res.stats.unsafeBlocks, 0, `rnd ${t} unsafeBlocks`);
    }
  });

  it('never bypasses detection for raw-identifier triggers or comment-separated path sinks', () => {
    const triggers = [
      ['fn f(u: &str) { r#Command::new("sh").arg("-c").arg(u); }', 'rust-command-injection'],
      ['fn f(u: &str) { sqlx::r#query(&format!("SELECT {}", u)); }', 'rust-sql-injection'],
      ['fn f(u: &str) { r#fs::read_to_string(u); }', 'rust-path-traversal'],
      ['fn f(u: &str) { r#File::open(u); }', 'rust-path-traversal'],
      ['fn f(u: &str) { r#Path::new("/a").join(u); }', 'rust-path-traversal'],
      ['fn f(u: &str) { r#PathBuf::from("/a").join(u); }', 'rust-path-traversal'],
      ['fn f(u: &str) { fs /* comment */ :: read_to_string(u); }', 'rust-path-traversal'],
      ['fn f(p: *const u8) { r#unsafe { *p }; }', 'rust-unsafe-missing-safety-comment'],
      ['fn f(u: &str) { let mut r#let = Command::new("sh"); r#let.arg("-c"); r#let.arg(u); }', 'rust-command-injection'],
      ['fn f(u: &str) { let mut r#const = Command::new("sh"); r#const.arg("-c"); r#const.arg(u); }', 'rust-command-injection'],
    ];
    for (const [src, ruleId] of triggers) {
      const res = scanRustSource(src, 'trigger.rs');
      assert.ok(res.findings.some((f) => f.ruleId === ruleId), `Expected ${ruleId} on: ${src}`);
    }
  });

  it('isolates reusable depth-indexed scope pools across sibling brace blocks', () => {
    const src = [
      'fn scoped(u: &str) {',
      '    {',
      '        let q = format!("SELECT * FROM t WHERE id = {}", u);',
      '        let s = "safe_literal";',
      '        let mut c = Command::new("sh");',
      '        c.arg("-c");',
      '        let _ = fs::read_to_string(s);',
      '    }',
      '    // Out of inner scope: q is no longer tainted, c is no longer a shell builder, s is no longer literal',
      '    sqlx::query(&q);',
      '    c.arg(u);',
      '    let _ = fs::read_to_string(s);',
      '}',
    ].join('\n');
    const res = scanRustSource(src, 'scopes.rs');
    assert.deepEqual(
      res.findings.map((f) => `${f.ruleId}:${f.line}`),
      ['rust-path-traversal:12'],
    );
  });

  it('matches tokenizeRust stats across reliability-corpus Rust fixtures', () => {
    const dir = path.join(__dirname, '..', 'reliability-corpus', 'language-recall', 'rust');
    if (!fs.existsSync(dir)) return;
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(d, e.name);
      return e.isDirectory() ? walk(full) : (e.name.endsWith('.rs') ? [full] : []);
    });
    const files = walk(dir);
    assert.ok(files.length >= 10);
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const lex = tokenizeRust(src);
      const res = scanRustSource(src, file);
      assert.equal(res.stats.tokenCount, lex.tokens.length, `${file} tokenCount`);
      assert.equal(res.stats.commentCount, lex.comments.length, `${file} commentCount`);
    }
  });
});
