const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RustModule = require('../src/modules/rust-lang');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('RustModule — baseline shape', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rust-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exposes the expected BaseModule shape', () => {
    const mod = new RustModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });

  it('runs without throwing on an empty project root', async () => {
    const mod = new RustModule();
    const result = makeResult();
    await assert.doesNotReject(mod.run(result, { projectRoot: tmp }));
  });
});

// 2026-09-05, tokio-rs/axum: 13 of 28 blocking findings were `todo!()` /
// `unimplemented!()` inside `#[cfg(test)] mod tests` at the bottom of a
// source file — test code the path pattern cannot see.
describe('RustModule — #[cfg(test)] opens test scope for the rest of the file', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rust-cfg-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function scan(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), source);
    const result = makeResult();
    await new RustModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && /rust:(?:todo-macro|unimplemented)/.test(c.name));
  }
  it('a todo!() under #[cfg(test)] is a warning, one above it is an error', async () => {
    const found = await scan([
      'pub fn real() -> u32 { unimplemented!() }',
      '',
      '#[cfg(test)]',
      'mod tests {',
      '    fn helper() -> u32 { todo!() }',
      '}',
      '',
    ].join('\n'));
    const bySev = Object.fromEntries(found.map((c) => [c.line, c.severity]));
    assert.strictEqual(bySev[1], 'error', 'shipped code keeps blocking');
    assert.strictEqual(bySev[5], 'warning', 'test module is reported, not blocking');
  });
});

// axum @8b30afbf axum-macros/src/from_request/mod.rs:337-348 — the derive
// macro EMITS `::std::unimplemented!()` into the user's generated impl when a
// field type cannot be inferred. It is a token in a `quote!{}` body, not a
// panic in the macro crate. Corpus: axum 5 -> 4 blocking.
describe('RustModule — tokens inside quote!{} are generated code, not this crate\'s panic', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rust-quote-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  async function errorLines(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'lib.rs'), source);
    const result = makeResult();
    await new RustModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.severity === 'error' && /rust:(?:todo-macro|unimplemented)/.test(c.name)).map((c) => c.line);
  }
  const AXUM = [
    'fn impl_struct(state: &State) -> syn::Result<TokenStream> {',
    '    let trait_fn_body = if matches!(state, State::CannotInfer) {',
    '        quote! {',
    '            ::std::unimplemented!()',
    '        }',
    '    } else {',
    '        quote! {',
    '            ::std::result::Result::Ok(Self { #(#extract_fields)* })',
    '        }',
    '    };',
    '    Ok(trait_fn_body)',
    '}',
    '',
  ].join('\n');

  it('the axum shape is quiet', async () => {
    assert.deepStrictEqual(await errorLines(AXUM), []);
  });

  it('quote_spanned!(..) and nested braces inside a quote are quiet', async () => {
    assert.deepStrictEqual(await errorLines([
      'fn f() -> TokenStream {',
      '    quote_spanned!(span=> fn go() { if x { todo!() } })',
      '}',
      '',
    ].join('\n')), []);
  });

  it('CONTROL: unimplemented!() in real runtime code of the same function still fires', async () => {
    const src = AXUM.replace('    Ok(trait_fn_body)', '    if broken { unimplemented!() }\n    Ok(trait_fn_body)');
    assert.deepStrictEqual(await errorLines(src), [11]);
  });

  it('CONTROL: unimplemented!() AFTER a closed quote! block still fires', async () => {
    assert.deepStrictEqual(await errorLines([
      'fn f() {',
      '    let t = quote! { Ok(()) };',
      '    unimplemented!()',
      '}',
      '',
    ].join('\n')), [3]);
  });

  it('CONTROL: todo!() in a plain function, no quote! anywhere, still fires', async () => {
    assert.deepStrictEqual(await errorLines('pub fn f() -> u8 {\n    todo!()\n}\n'), [2]);
  });

  // Review of 2b0a3f15: the bracket walk ignored block comments.
  it('CONTROL: `quote! {` inside a block comment does not open a scope', async () => {
    assert.deepStrictEqual(await errorLines('fn f() {\n    /* quote! { */ unimplemented!()\n}\n'), [2]);
  });

  it('CONTROL: `quote! {` inside a block comment spanning lines does not open a scope', async () => {
    assert.deepStrictEqual(await errorLines('fn f() {\n    /* quote! {\n       still comment */\n    unimplemented!()\n}\n'), [4]);
  });

  it('CONTROL: `quote! {` inside a line comment does not open a scope', async () => {
    assert.deepStrictEqual(await errorLines('fn f() {\n    // quote! {\n    unimplemented!()\n}\n'), [3]);
  });

  it('a lifetime tick earlier on the line does not hide a real quote! scope', async () => {
    assert.deepStrictEqual(await errorLines([
      "fn f<'a>(x: &'a str) -> TokenStream { quote! {",
      '    ::std::unimplemented!()',
      '} }',
      '',
    ].join('\n')), []);
  });

  it('a char literal holding a brace does not unbalance the walk', async () => {
    assert.deepStrictEqual(await errorLines([
      'fn f() -> TokenStream {',
      "    let open = '{';",
      '    quote! { ::std::todo!() }',
      '}',
      '',
    ].join('\n')), []);
  });

  it('CONTROL: a braces-in-a-string line does not open a phantom quote scope', async () => {
    assert.deepStrictEqual(await errorLines([
      'fn f() {',
      '    let s = "quote! {";',
      '    unimplemented!()',
      '}',
      '',
    ].join('\n')), [3]);
  });
});
