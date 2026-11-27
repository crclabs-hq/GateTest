'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { refcellDoubleBorrow } = require('../src/core/rust-borrow-scope');
const { nilMapWrite } = require('../src/core/go-nil-map-flow');

function runRule(code, detect) {
  const lines = code.split('\n');
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    const ctx = { raw: lines[i], masked: lines[i], rawLines: lines, maskedLines: lines, index: i };
    if (detect(ctx)) hits.push(i + 1);
  }
  return hits;
}

describe('Rust refcellDoubleBorrow — lexical borrow-scope control pairs', () => {
  it('FIRES on overlapping borrow_mut() and borrow()+borrow_mut() in the same scope', () => {
    const bad1 = [
      'impl Log {',
      '    pub fn record_twice(&self, m: &str) {',
      '        let mut first = self.entries.borrow_mut();',
      '        let mut second = self.entries.borrow_mut();',
      '        first.push(m.to_string());',
      '    }',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(bad1, refcellDoubleBorrow), [4]);

    const bad2 = [
      'fn read_then_write(cell: &RefCell<Vec<i32>>) {',
      '    let r = cell.borrow();',
      '    let mut w = cell.borrow_mut();',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(bad2, refcellDoubleBorrow), [3]);
  });

  it('QUIET on scoped drop, explicit drop(), temporary calls, two immutable borrows, different receivers, and try_borrow_mut', () => {
    const safe = [
      'impl Log {',
      '    pub fn safe_patterns(&self, m: &str) {',
      '        {',
      '            let mut first = self.entries.borrow_mut();',
      '            first.push(m.to_string());',
      '        }',
      '        self.entries.borrow_mut().push(m.to_string());',
      '        self.entries.borrow_mut().push(m.to_string());',
      '        let g = self.entries.borrow_mut();',
      '        drop(g);',
      '        let mut g2 = self.entries.borrow_mut();',
      '        drop(g2);',
      '        let r1 = self.entries.borrow();',
      '        let r2 = self.entries.borrow();',
      '        let other = self.meta.borrow_mut();',
      '        let _ = self.entries.try_borrow_mut();',
      '    }',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(safe, refcellDoubleBorrow), []);
  });
});

describe('Go nilMapWrite — struct & local map flow control pairs', () => {
  it('FIRES on uninitialized struct map field write and local var nil map write', () => {
    const badStruct = [
      'package counter',
      'type Counter struct {',
      '\thits map[string]int',
      '}',
      'func (c *Counter) Hit(path string) {',
      '\tc.hits[path]++',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(badStruct, nilMapWrite), [6]);

    const badLocal = [
      'package main',
      'func run() {',
      '\tvar m map[string]int',
      '\tm["k"] = 1',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(badLocal, nilMapWrite), [4]);
  });

  it('QUIET on lazy nil guard, constructor-initialized struct map, make()-allocated local map, and slice writes', () => {
    const safeLazy = [
      'package counter',
      'type Counter struct {',
      '\thits map[string]int',
      '\titems []int',
      '}',
      'func (c *Counter) Hit(path string) {',
      '\tif c.hits == nil {',
      '\t\tc.hits = make(map[string]int)',
      '\t}',
      '\tc.hits[path]++',
      '\tc.items[0]++',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(safeLazy, nilMapWrite), []);

    const safeCtor = [
      'package counter',
      'type Counter struct {',
      '\thits map[string]int',
      '}',
      'func NewCounter() *Counter {',
      '\treturn &Counter{hits: make(map[string]int)}',
      '}',
      'func (c *Counter) Hit(path string) {',
      '\tc.hits[path]++',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(safeCtor, nilMapWrite), []);

    const safeLocal = [
      'package main',
      'func run() {',
      '\tm := make(map[string]int)',
      '\tm["k"] = 1',
      '\tvar m2 map[string]int',
      '\tm2 = map[string]int{}',
      '\tm2["k"] = 2',
      '}',
    ].join('\n');
    assert.deepEqual(runRule(safeLocal, nilMapWrite), []);
  });
});
