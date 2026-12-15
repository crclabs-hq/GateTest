'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const RustModule = require('../src/modules/rust-lang');
const { ruleIdentity } = require('../src/core/rule-identity');

async function scanFiles(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rust-unimpl-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    const result = {
      checks: [],
      addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
    };
    await new RustModule().run(result, { projectRoot: tmp });
    return result.checks
      .filter((c) => !c.passed)
      .map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function unimplHits(source, relPath = 'src/lib.rs') {
  const hits = await scanFiles({ [relPath]: source });
  return hits.filter((h) => h.ruleId === 'rust:unimplemented');
}

const errorLines = (hits) => hits.filter((h) => h.severity === 'error').map((h) => h.line);
const warnLines = (hits) => hits.filter((h) => h.severity === 'warning').map((h) => h.line);

describe('rust:unimplemented — Wave 50 FP Class 1: multi-line unsupported-feature messages', () => {
  it('QUIET on multi-line, backslash-continued, raw-string, and concat! unsupported-feature messages', async () => {
    const src = [
      'pub fn a(fmt: &str, target: &str) {',
      '    unimplemented!(',
      '        "format {:?} is not supported on target {}",',
      '        fmt,',
      '        target,',
      '    );',
      '}',
      'pub fn b(name: &str) {',
      '    unimplemented!(',
      '        "Feature {} is \\',
      '         not supported in headless mode",',
      '        name',
      '    );',
      '}',
      'pub fn c() {',
      '    unimplemented!(r#"',
      '        Only UTF-8 and ASCII are supported',
      '    "#);',
      '}',
      'pub fn d() {',
      '    unimplemented!(concat!(',
      '        "Direct mode is ",',
      '        "not available on wasm32"',
      '    ));',
      '}',
      'pub fn e() {',
      '    unimplemented!("TLS 1.0 is no longer supported");',
      '    unimplemented!("SQLite doesn\'t support RIGHT JOIN");',
      '    unimplemented!("Only supported on Linux");',
      '}',
      '',
    ].join('\n');
    assert.deepEqual(await unimplHits(src), []);
  });

  it('CONTROL: FIRES as error on bare, unfinished, multi-line unfinished, and mixed-line unimplemented!()', async () => {
    const src = [
      'pub fn a() { unimplemented!() }',
      'pub fn b() { unimplemented!("streaming uploads") }',
      'pub fn c() {',
      '    unimplemented!(',
      '        "not supported yet"',
      '    );',
      '}',
      'pub fn d() {',
      '    unimplemented!(',
      '        "unsupported for now, implement later"',
      '    );',
      '}',
      'pub fn e() {',
      '    unimplemented!(concat!("not yet ", "supported"));',
      '}',
      'pub fn f(ok: bool) { if ok { unimplemented!("not supported"); } else { unimplemented!("todo"); } }',
      '',
    ].join('\n');
    assert.deepEqual(errorLines(await unimplHits(src)), [1, 2, 4, 9, 14, 16]);
  });
});

describe('rust:unimplemented — Wave 50 FP Class 2: #[allow(unreachable_patterns)] arms', () => {
  it('QUIET on annotated arms (expr, block without comma, if/else without comma, expect) and wildcard arm of annotated match', async () => {
    const src = [
      'pub fn dispatch(k: Kind, flag: bool) -> u32 {',
      '    let v = match k {',
      '        Kind::A => 1,',
      '        #[allow(unreachable_patterns)]',
      '        _ => unimplemented!(),',
      '    };',
      '    let w = match k {',
      '        #[allow(dead_code, unreachable_patterns)]',
      '        Kind::Other(_) => {',
      '            if flag {',
      '                unimplemented!()',
      '            }',
      '            0',
      '        }',
      '        #[expect(unreachable_patterns)]',
      '        _ => if flag {',
      '            unimplemented!()',
      '        } else {',
      '            0',
      '        }',
      '    };',
      '    #[allow(unreachable_patterns)]',
      '    let z = match k {',
      '        Kind::A => 1,',
      '        _ => unimplemented!(),',
      '    };',
      '    v + w + z',
      '}',
      '',
    ].join('\n');
    assert.deepEqual(await unimplHits(src), []);
  });

  it('CONTROL: FIRES on subsequent arm after block arm, named arm in annotated match, nested match, and #[allow(unreachable_code)]', async () => {
    const src = [
      'pub fn dispatch(k: Kind, inner: u8) -> u32 {',
      '    match k {',
      '        #[allow(unreachable_patterns)]',
      '        _ => {',
      '            unimplemented!()',
      '        }',
      '        Kind::Real => unimplemented!(),',
      '    }',
      '    #[allow(unreachable_patterns)]',
      '    match k {',
      '        Kind::A => unimplemented!(),',
      '        Kind::B => match inner {',
      '            _ => unimplemented!(),',
      '        },',
      '        _ => unimplemented!(),',
      '    }',
      '    #[allow(unreachable_code)]',
      '    let _ = unimplemented!();',
      '    0',
      '}',
      '',
    ].join('\n');
    assert.deepEqual(errorLines(await unimplHits(src)), [7, 11, 13, 18]);
  });
});

describe('rust:unimplemented — Wave 50 FP Class 3: #[cfg(not(...))] feature/platform fallback stubs', () => {
  it('QUIET on #[cfg(not(feature/unix/windows/target_*))] items, impls, match arms, blocks, and #![cfg(not(...))]', async () => {
    const src = [
      '#[cfg(not(feature = "tls"))]',
      'pub fn connect_tls() { unimplemented!() }',
      '#[cfg(not(unix))]',
      'impl Platform for Os {',
      '    fn fork(&self) { unimplemented!() }',
      '}',
      '#[cfg(not(any(target_os = "linux", target_os = "macos")))]',
      'pub fn kqueue() { unimplemented!() }',
      '#[cfg(all(unix, not(feature = "io_uring")))]',
      'pub fn ring() { unimplemented!() }',
      'pub fn dispatch(m: Mode) {',
      '    #[cfg(not(feature = "gpu"))]',
      '    {',
      '        unimplemented!();',
      '    }',
      '    match m {',
      '        #[cfg(not(feature = "v2"))]',
      '        Mode::V2 => unimplemented!(),',
      '        _ => {},',
      '    }',
      '}',
      '',
    ].join('\n');
    assert.deepEqual(await unimplHits(src), []);

    const innerFile = [
      '#![cfg(not(feature = "wasm"))]',
      'pub fn host_only() { unimplemented!() }',
      '',
    ].join('\n');
    assert.deepEqual(await unimplHits(innerFile), []);
  });

  it('CONTROL: FIRES on #[cfg(not(test/debug_assertions/doc/miri))], positive #[cfg(feature)], cfg_attr, and code AFTER closed fallback block', async () => {
    const src = [
      '#[cfg(not(feature = "tls"))]',
      'pub fn fallback() { unimplemented!() }',
      'pub fn prod_after_fallback() { unimplemented!() }',
      '#[cfg(not(test))]',
      'pub fn prod_not_test() { unimplemented!() }',
      '#[cfg(not(debug_assertions))]',
      'pub fn release_only() { unimplemented!() }',
      '#[cfg(not(doc))]',
      'pub fn non_doc() { unimplemented!() }',
      '#[cfg(not(miri))]',
      'pub fn non_miri() { unimplemented!() }',
      '#[cfg(feature = "tls")]',
      'pub fn positive_feature() { unimplemented!() }',
      '#[cfg(unix)]',
      'pub fn positive_unix() { unimplemented!() }',
      '#[cfg_attr(not(feature = "tls"), inline)]',
      'pub fn cfg_attr_prod() { unimplemented!() }',
      '',
    ].join('\n');
    assert.deepEqual(errorLines(await unimplHits(src)), [3, 5, 7, 9, 11, 13, 15, 17]);
  });
});

describe('rust:unimplemented — Wave 50 FP Class 4: standalone #[test] & brace-scoped #[cfg(test)]', () => {
  it('downgrades standalone #[test], #[tokio::test], #[rstest], #[cfg(test)] blocks without leaking past closing brace', async () => {
    const src = [
      '#[cfg(test)]',
      'use crate::test_helpers::Stub;',
      '#[cfg(test)]',
      'mod external_tests;',
      'pub struct Config {',
      '    #[cfg(test)]',
      '    pub debug_port: u16,',
      '    pub host: String,',
      '}',
      'pub fn prod_after_cfg_use() { unimplemented!() }',
      '#[test]',
      'fn standalone_test() {',
      '    if true { unimplemented!() }',
      '}',
      '#[tokio::test(flavor = "multi_thread")]',
      '#[should_panic]',
      'async fn async_test<T>() -> [u8; 4] where T: Default {',
      '    unimplemented!()',
      '}',
      '#[cfg(test)]',
      'mod helpers {',
      '    pub fn stub() {',
      '        if true { unimplemented!() }',
      '    }',
      '}',
      'pub fn prod_after_test_mod() { unimplemented!() }',
      '',
    ].join('\n');
    const hits = await unimplHits(src);
    assert.deepEqual(errorLines(hits), [10, 26]);
    assert.deepEqual(warnLines(hits), [13, 18, 23]);
  });

  it('CONTROL: same-line smuggling and #[cfg(test)] inside a raw string still block production code', async () => {
    const smuggled = 'pub fn prod() { unimplemented!() } #[test] fn t() { unimplemented!() }\n';
    assert.deepEqual(errorLines(await unimplHits(smuggled)), [1]);

    const rawAttr = [
      'const S: &str = r#"',
      '#[cfg(test)]',
      'mod fake {}',
      '"#;',
      'pub fn prod() { unimplemented!() }',
      '',
    ].join('\n');
    assert.deepEqual(errorLines(await unimplHits(rawAttr)), [5]);

    const innerTestFile = [
      '#![cfg(test)]',
      'fn helper() { unimplemented!() }',
      '',
    ].join('\n');
    const innerHits = await unimplHits(innerTestFile);
    assert.deepEqual(errorLines(innerHits), []);
    assert.deepEqual(warnLines(innerHits), [2]);
  });
});

describe('rust:unimplemented — Wave 50 FP Class 5: mock structs, mod mocks, and examples/benches/tests paths', () => {
  it('downgrades Mock*/Fake*/Dummy* impls, mod mocks, examples/, and mock files to warning while production impls stay error', async () => {
    const src = [
      'impl Database for MockDatabase {',
      '    fn delete(&self) { unimplemented!() }',
      '}',
      'impl<T: Send> Service<T> for crate::FakeService<T> where T: \'static {',
      '    fn call(&self) { unimplemented!() }',
      '}',
      'impl io::Read for &mut DummyReader {',
      '    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> { unimplemented!() }',
      '}',
      'impl Client for HttpClientMock {',
      '    fn send(&self) { unimplemented!() }',
      '}',
      'mod mocks {',
      '    pub fn stub() { unimplemented!() }',
      '}',
      'impl Database for PostgresDatabase {',
      '    fn delete(&self) { unimplemented!() }',
      '}',
      'impl Display for Mockingbird {',
      '    fn fmt(&self, _: &mut Formatter) -> fmt::Result { unimplemented!() }',
      '}',
      'pub fn returns_impl() -> impl Transport { unimplemented!() }',
      'impl T for MockA { fn f() { unimplemented!() } } pub fn prod_same_line() { unimplemented!() }',
      '',
    ].join('\n');
    const hits = await unimplHits(src);
    assert.deepEqual(errorLines(hits), [17, 20, 22, 23]);
    assert.deepEqual(warnLines(hits), [2, 5, 8, 11, 14]);

    assert.deepEqual(errorLines(await unimplHits('fn main() { unimplemented!() }\n', 'examples/demo.rs')), []);
    assert.deepEqual(warnLines(await unimplHits('fn main() { unimplemented!() }\n', 'crates/cli/examples/run.rs')), [1]);
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'src/mocks/db.rs')), []);
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'src/db_mock.rs')), []);
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'benches/kv.rs')), []);
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'tests/integration.rs')), []);

    // CONTROL: non-mock/non-example production paths keep blocking
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'src/mockingbird.rs')), [1]);
    assert.deepEqual(errorLines(await unimplHits('pub fn f() { unimplemented!() }\n', 'src/example_runner.rs')), [1]);
  });
});

describe('rust:unimplemented — lexical precision (raw/multi-line strings, doc comments, nested block comments, unreachable!)', () => {
  it('QUIET inside raw strings, multi-line strings, doc comments, nested block comments, and unreachable!()', async () => {
    const src = [
      '/// Example:',
      '/// ```rust',
      '/// fn doc_ex() { unimplemented!() }',
      '/// ```',
      'pub const RAW: &str = r##"',
      '    fn generated() { unimplemented!() }',
      '"##;',
      'pub const MULTI: &str = "line 1',
      '    unimplemented!()',
      'line 3";',
      '/* outer /* inner comment */',
      '   unimplemented!()',
      '*/',
      'pub fn safe_unreachable() -> ! { unreachable!() }',
      '',
    ].join('\n');
    assert.deepEqual(await unimplHits(src), []);
  });

  it('CONTROL: FIRES when real unimplemented!() follows a raw string or closed nested block comment on the same line', async () => {
    const src = [
      'pub fn a() { let _ = r#"unimplemented!()"#; unimplemented!(); }',
      'pub fn b() { /* outer /* inner */ */ unimplemented!(); }',
      '',
    ].join('\n');
    assert.deepEqual(errorLines(await unimplHits(src)), [1, 2]);
  });
});

describe('rust:unimplemented — multi-file Cargo workspace fixture & O(N) linear-time stress check', () => {
  it('separates genuine production panics from safe idioms and harness files across a multi-file crate', async () => {
    const hits = await scanFiles({
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/lib.rs': [
        'pub mod tls;',
        'pub fn upload_chunk() { unimplemented!("chunked upload") }',
        '#[test]',
        'fn unit_smoke() { unimplemented!() }',
        '',
      ].join('\n'),
      'src/tls.rs': [
        '#[cfg(not(feature = "tls"))]',
        'pub fn handshake() { unimplemented!() }',
        'pub fn negotiate(v: u8) {',
        '    match v {',
        '        1 => {},',
        '        #[allow(unreachable_patterns)]',
        '        _ => unimplemented!(),',
        '    }',
        '    unimplemented!(',
        '        "SSLv3 is not supported"',
        '    );',
        '}',
        '',
      ].join('\n'),
      'src/mock_transport.rs': 'pub struct MockTransport;\nimpl MockTransport { pub fn send(&self) { unimplemented!() } }\n',
      'examples/quickstart.rs': 'fn main() { unimplemented!() }\n',
      'benches/throughput.rs': 'fn bench() { unimplemented!() }\n',
      'tests/e2e.rs': 'fn e2e() { unimplemented!() }\n',
    });
    const unimpl = hits.filter((h) => h.ruleId === 'rust:unimplemented');
    const blocking = unimpl.filter((h) => h.severity === 'error');
    const warnings = unimpl.filter((h) => h.severity === 'warning');
    assert.deepEqual(blocking.map((h) => `${h.file}:${h.line}`), ['src/lib.rs:2']);
    assert.equal(warnings.length, 5);
  });

  it('scales linearly (not superlinearly) across adversarial whitespace and thousands of scopes (zero ReDoS)', async () => {
    const { assertNotSuperlinear } = require('./helpers/bounded-work');
    const buildSrc = (n) => {
      const blocks = [];
      for (let i = 0; i < n; i += 1) {
        blocks.push(
          `#[cfg(not(feature = "f${i}"))]\npub fn stub_${i}() { unimplemented!("only ${'a '.repeat(20)}is not supported"); }`,
          `#[test]\nfn test_${i}() { if true { unimplemented!(); } }`,
          `pub fn real_${i}() { let _ = ${i}; }`,
        );
      }
      blocks.push('pub fn sentinel_bug() { unimplemented!("real panic at EOF"); }');
      return `${blocks.join('\n')}\n`;
    };
    const roots = [];
    const makeWork = (n) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rust-lin-'));
      roots.push(root);
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/lib.rs'), buildSrc(n), 'utf8');
      return async () => {
        const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
        await new RustModule().run(result, { projectRoot: root });
        const errs = result.checks.filter((c) => !c.passed && c.severity === 'error' && ruleIdentity(c) === 'rust:unimplemented');
        assert.equal(errs.length, 1);
      };
    };
    try {
      await assertNotSuperlinear(assert, 'rust:unimplemented scope analyzer', makeWork, { sizes: [200, 1600], maxEscalation: 1 });
    } finally {
      for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
    }
  });
});
