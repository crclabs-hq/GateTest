'use strict';
/**
 * Ruby masker: `?c` character literals (`?'`, `?"`, `?\'`) are not string
 * openers. Without this, `x = ?'` opened a string that swallowed the code after
 * it and a real finding 20 lines later went quiet (error on main).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');

const tail = 'system "ls #{params[:x]}"\n';
const pad = 'y = 1\n'.repeat(20);

describe('ruby masker: character literals', () => {
  for (const lit of ["x = ?'", 'x = ?"', "x = ?\\'", "x = ?a + ?'", 'x = ?\\n + ?"', 'x = ?\\C-a + ?\\x41']) {
    it(`control (fires): ${lit} then a real finding`, () => {
      assert.equal(found('ruby', `${lit}\n${pad}${tail}`, 'system-interp').length, 1);
    });
  }
  for (const lit of ["puts ?'", 'print ?"', "p ?'", "puts ?' + 'x'", "return ?'", "when ?'"]) {
    it(`control (fires): the command-word form ${lit} then a real finding`, () => {
      assert.equal(found('ruby', `${lit}\n${pad}${tail}`, 'system-interp').length, 1);
    });
  }
  it('control (quiet): a command word before a ternary keeps masking: p ?\'a\':\'b\'', () => {
    assert.equal(maskLanguage('ruby', "p ?'a':'b'"), "p ?' ':' '");
    assert.equal(maskLanguage('ruby', "x = cond ?'a':'b'"), "x = cond ?' ':' '");
  });
  it('control (quiet): a ternary keeps masking its quoted strings; a char literal is consumed whole', () => {
    const m = maskLanguage('ruby', 'x = cond ? \'a\' : "b #{y}"\nz = ?\'\n').split('\n');
    assert.equal(m[0], 'x = cond ? \' \' : "  #{y}"');
    assert.equal(m[1], "z = ?'");
  });
  it('the ambiguous no-space ternary `x ?\'a\':\'b\'` is read as a ternary (a local variable makes Ruby do the same)', () => {
    assert.equal(maskLanguage('ruby', "puts(x ?'a':'b')"), "puts(x ?' ':' ')");
  });
});
