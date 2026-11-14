'use strict';
/**
 * ruby:system-interp, fourth layer (third review of bdd99afc): any mutating call
 * on a constant disqualifies it (bang methods with or without parentheses,
 * index assignment), reads do not; plus the statement cap, the heredoc marker
 * and the masked-text reading, each pinned so removing it fails a test.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

const sev = (src) => found('ruby', `${src}\n`, 'system-interp').map((c) => c.severity);
const stmt = (...lines) => sev(lines.join('\n'));
const withDir = (mutation) => stmt('DIR = +"/a"', mutation, 'system "ls #{DIR}"');

describe('a mutating call on a constant disqualifies it', () => {
  it('bang methods, with parentheses or a space, and index assignment, are errors', () => {
    assert.deepEqual(withDir('DIR.gsub!("a", params[:x])'), ['error']);
    assert.deepEqual(withDir('DIR.gsub! "a", params[:x]'), ['error']);
    assert.deepEqual(withDir('DIR.sub!(params[:x], "")'), ['error']);
    assert.deepEqual(withDir('DIR[0, 1] = params[:x]'), ['error']);
    assert.deepEqual(withDir('DIR[0] = x'), ['error']);
    assert.deepEqual(withDir('DIR[0] << x'), ['error']);
    assert.deepEqual(withDir('DIR[0] += x'), ['error']);
  });
  it('predicates and non-mutating reads do not disqualify; a never-mutated constant stays credited', () => {
    assert.deepEqual(withDir('DIR.frozen?'), ['warning']);
    assert.deepEqual(withDir('DIR.empty?'), ['warning']);
    assert.deepEqual(withDir('DIR.start_with?("/")'), ['warning']);
    assert.deepEqual(withDir('DIR[0] == "/"'), ['warning']);
    assert.deepEqual(withDir('x = DIR.upcase'), ['warning']);
    assert.deepEqual(stmt("DIR = '/srv'", 'system "ls #{DIR}"'), ['warning']);
  });
});

describe('the statement cap, the heredoc marker and the masked reading are load-bearing', () => {
  it('a long all-proven continuation past the cap is an error; a short one is a warning', () => {
    const lines = ['system "ls #{Rails.root} " \\', ...Array(11).fill('  "-v " \\'), '  "x"'];
    assert.deepEqual(stmt(...lines), ['error']);
    assert.deepEqual(stmt('system "ls #{Rails.root} " \\', '  "-v " \\', '  "x"'), ['warning']);
  });
  it('a heredoc marker after proven text is code the check never saw', () => {
    assert.deepEqual(stmt('system "ls #{Rails.root} " + <<~EOS', '  body', 'EOS'), ['error']);
  });
  it('a comment with an apostrophe is not command text (the masked line is read, not the raw one)', () => {
    assert.deepEqual(sev("system \"ls #{Rails.root}\" # don't"), ['warning']);
  });
});
