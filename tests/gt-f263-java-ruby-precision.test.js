'use strict';
/**
 * GT-F.263 — Real-OSS false-positive elimination with strict control pairs:
 *   1. `java:empty-catch` on FasterXML/jackson-core:
 *      - NumberInput.java:280, 319, 350 (parse-or-default fallback)
 *      - UTF8StreamJsonParser.java:2253 (documented best-effort refinement)
 *   2. `ruby:eval` on ruby/tk:
 *      - lib/tk.rb:1202-1228 (unindented `<<EOS` heredoc after method call)
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const javaEmptyCatch = (src) => found('java', src, 'empty-catch', { rel: 'src/App.java' });
const rubyEval = (src) => found('ruby', src, 'eval');

describe('GT-F.263 java:empty-catch — parse-or-default fallback (jackson-core NumberInput)', () => {
  it('QUIET: narrow parse-or-default return fallback idioms', () => {
    const quiet = [
      'class N {\n  int p(String s, int def) {\n    try {\n      return Integer.parseInt(s);\n    } catch (NumberFormatException e) { }\n    return def;\n  }\n}\n',
      'class N {\n  long p(String s, long def) {\n    try {\n      return Long.parseLong(s);\n    } catch (NumberFormatException e) { }\n    return def;\n  }\n}\n',
      'class N {\n  double p(String s, double def, boolean fast) {\n    try {\n      return parseDouble(s, fast);\n    } catch (NumberFormatException e) { }\n    return def;\n  }\n}\n',
      'class N {\n  LocalDate p(String s, LocalDate def) {\n    try { return LocalDate.parse(s); } catch (DateTimeParseException e) {}\n    return def;\n  }\n}\n',
      'class N {\n  URI p(String s) {\n    try {\n      return new URI(s);\n    } catch (final java.net.URISyntaxException e) {\n    }\n    return null;\n  }\n}\n',
    ];
    for (const src of quiet) assert.equal(javaEmptyCatch(src).length, 0, src);
  });

  it('FIRES: broad/IO/SQL catches, mixed multi-catch, side effects, or missing return fallback', () => {
    const realSwallows = [
      // Broad Exception
      'class N { int p(String s, int def) { try { return Integer.parseInt(s); } catch (Exception e) {} return def; } }\n',
      // IOException / SQLException are not pure parse fallbacks
      'class N { String p(Path f) { try { return Files.readString(f); } catch (IOException e) {} return ""; } }\n',
      'class N { User p(String id) { try { return db.find(id); } catch (SQLException e) {} return null; } }\n',
      // Mixed multi-catch (Wave 14 real TP shape)
      'class N { int p(String s, int def) { try { return Integer.parseInt(s); } catch (NumberFormatException | ArrayIndexOutOfBoundsException e) {} return def; } }\n',
      // Side effect before return inside try
      'class N { int p(String s, int def) { try { audit(s); return Integer.parseInt(s); } catch (NumberFormatException e) {} return def; } }\n',
      // Try body does not return
      'class N { int p(String s, int def) { try { Integer.parseInt(s); } catch (NumberFormatException e) {} return def; } }\n',
      // No return fallback immediately after catch
      'class N { void p(String s) { try { return Integer.parseInt(s); } catch (NumberFormatException e) {} log.info("done"); } }\n',
      // Bare void return after catch
      'class N { void p(String s) { try { return Integer.parseInt(s); } catch (NumberFormatException e) {} return; } }\n',
      // Chained catch clause
      'class N {\n  int p(String s, int def) {\n    try { return Integer.parseInt(s); }\n    catch (IllegalStateException a) { log(a); }\n    catch (NumberFormatException e) {}\n    return def;\n  }\n}\n',
    ];
    for (const src of realSwallows) {
      const hits = javaEmptyCatch(src);
      assert.equal(hits.length, 1, `expected 1 finding for:\n${src}`);
      assert.equal(hits[0].severity, 'error');
    }
  });
});

describe('GT-F.263 java:empty-catch — documented best-effort refinement (jackson-core UTF8StreamJsonParser)', () => {
  it('QUIET: contiguous fallback comment above single-assignment try read after catch', () => {
    const jacksonShape = [
      'class P {',
      '  void report(int ch) {',
      '    if (ch > 0x7F) {',
      '      // Decode multi-byte character for better error message;',
      '      // but if input ends mid-sequence, report lead byte as-is',
      '      try {',
      '        ch = _decodeCharForError(ch);',
      '      } catch (UnexpectedEndOfInputException e) { }',
      '    }',
      '    _reportMissingRootWS(ch);',
      '  }',
      '}',
      '',
    ].join('\n');
    const simpleShape = [
      'class P {',
      '  String norm(String v) {',
      '    // Best-effort normalization; keep existing value on failure',
      '    try {',
      '      v = refine(v);',
      '    } catch (DecodeException e) {}',
      '    return v;',
      '  }',
      '}',
      '',
    ].join('\n');
    assert.equal(javaEmptyCatch(jacksonShape).length, 0);
    assert.equal(javaEmptyCatch(simpleShape).length, 0);
  });

  it('FIRES: void call, broad/IO/SQL exception, non-fallback comment, blank gap, or unread/cross-method var', () => {
    const realSwallows = [
      // Void side-effect call, not variable refinement
      'class P { void f(User u) { // Best-effort: ignore failure\n  try { db.save(u); } catch (StorageException e) {} } }\n',
      // Broad Exception even with fallback comment
      'class P { int f(int ch) { // Best-effort: keep existing value\n  try { ch = decode(ch); } catch (Exception e) {} return ch; } }\n',
      // IOException / SQLException / InterruptedException excluded
      'class P { String f(String s) { // Best-effort: keep existing value\n  try { s = read(s); } catch (IOException e) {} return s; } }\n',
      'class P { String f(String s) { // Best-effort: keep existing value\n  try { s = query(s); } catch (SQLException e) {} return s; } }\n',
      'class P { int f(int x) { // Best-effort: keep existing value\n  try { x = waitNext(); } catch (InterruptedException e) {} return x; } }\n',
      // Comment describes happy path ("default config"), NOT fallback behavior
      'class P { Config f(Config cfg) { // Load default config from cache\n  try { cfg = cache.load(); } catch (CacheCorruptException e) {} return cfg; } }\n',
      // Blank line breaks contiguity between comment and try
      'class P { int f(int ch) {\n  // Best-effort: leave as-is\n\n  try { ch = decode(ch); } catch (DecodeException e) {}\n  return ch;\n} }\n',
      // Reassigned variable is never read after catch (or overwritten unconditionally)
      'class P { int f(int ch) { // Best-effort: leave as-is\n  try { ch = decode(ch); } catch (DecodeException e) {}\n  return 0;\n} }\n',
      'class P { int f(int ch) { // Best-effort: leave as-is\n  try { ch = decode(ch); } catch (DecodeException e) {}\n  ch = 0;\n  return ch;\n} }\n',
      // Read happens only in a DIFFERENT method after closing the enclosing method
      'class P {\n  void f(int ch) {\n    if (ch > 0) {\n      // Best-effort: leave as-is\n      try { ch = decode(ch); } catch (DecodeException e) {}\n    }\n  }\n  void g(int ch) { report(ch); }\n}\n',
      // Multiple statements inside try
      'class P { int f(int ch) { // Best-effort: leave as-is\n  try { ch = decode(ch); track(ch); } catch (DecodeException e) {}\n  return ch;\n} }\n',
    ];
    for (const src of realSwallows) {
      const hits = javaEmptyCatch(src);
      assert.equal(hits.length, 1, `expected 1 finding for:\n${src}`);
      assert.equal(hits[0].severity, 'error');
    }
  });
});

describe('GT-F.263 ruby:eval — unindented method/command heredoc masking (ruby/tk lib/tk.rb:1206)', () => {
  it('QUIET: eval words inside unindented heredoc passed to method call or command', () => {
    const tkShape = [
      'interp._eval <<EOS',
      'wm withdraw .',
      'proc wm {subcmd win args} {',
      '  set val [eval [list __wm_orig__ $subcmd $win] $args]',
      '}',
      'EOS',
      '',
    ].join('\n');
    const quiet = [
      tkShape,
      'obj.run <<\'EOF\'\n  eval(user_input)\n  #{eval(user_input)}\nEOF\n',
      'Mod::dispatch <<SQL\n  eval(x)\nSQL\n',
      'puts <<DOC\n  instance_eval(x)\nDOC\n',
      'return <<TXT\n  class_eval(x)\nTXT\n',
    ];
    for (const src of quiet) assert.equal(rubyEval(src).length, 0, src);
  });

  it('FIRES: real dynamic eval, interpolated eval in heredoc, operator <<, and unclosed heredoc', () => {
    const realEvals = [
      // Real dynamic eval calls (including ruby/tk msgcat.rb & demo.rb TPs)
      'eval(IO.read(file))\n',
      'eval(params[:code])\n',
      'instance_eval(user_input)\n',
      'class_eval(dynamic_code)\n',
      // Real Ruby eval inside interpolation hole of a bare heredoc
      'interp._eval <<EOS\n  #{eval(user_input)}\nEOS\n',
      // Real eval immediately after heredoc terminator
      'interp._eval <<EOS\n  set x [eval a]\nEOS\neval(user_input)\n',
      // Local variable `<<` append operator (NOT a dotted method or keyword)
      'arr = []\narr <<EOS\neval(user_input)\nEOS\n',
      // No whitespace before `<<` (operator, not heredoc)
      'obj.run<<EOS\neval(user_input)\nEOS\n',
      // Preceded by `)` (operator, not heredoc)
      'obj.run(a) <<EOS\neval(user_input)\nEOS\n',
      // Missing closing terminator line — fail closed, must NOT blank to EOF
      'interp._eval <<EOS\n  eval(user_input)\n',
    ];
    for (const src of realEvals) {
      const hits = rubyEval(src);
      assert.equal(hits.length, 1, `expected 1 finding for:\n${src}`);
      assert.equal(hits[0].severity, 'error');
    }
  });
});
