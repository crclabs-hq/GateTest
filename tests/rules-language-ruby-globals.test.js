'use strict';
/**
 * Ruby masker: `$'`, `$"` and `` $` `` are special globals, not string
 * openers. Real line: rails railties/test/isolation/abstract_unit.rb:492
 * (`f.puts $` + $1 + "\n#{str}\n" + $'`), after which the masker blanked the
 * next 200 lines and the rule below went quiet on code it should read.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');

describe('ruby masker: special globals are not string openers', () => {
  it('control (fires): code after a line with $` and $\' is still read', () => {
    const src = 'f.puts $` + $1 + "\\n#{str}\\n" + $\'\ndef sh(cmd)\n  out = `#{cmd}`\nend\n';
    assert.equal(found('ruby', src, 'system-interp').length, 1);
  });
  it('control (quiet): the line after is not blanked, and a real string still is', () => {
    const masked = maskLanguage('ruby', "x = $'\ny = 'eval(z)'\n").split('\n');
    assert.equal(masked[0], 'x = $\'');
    assert.equal(masked[1], "y = '       '");
  });
  it('$" and $\' do not swallow the rest of the file', () => {
    assert.equal(found('ruby', 'a = $"\nsystem "ls #{dir}"\n', 'system-interp').length, 1);
    assert.equal(found('ruby', "a = $'\nsystem \"ls #{dir}\"\n", 'system-interp').length, 1);
  });
});
