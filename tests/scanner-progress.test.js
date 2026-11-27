'use strict';
/**
 * Onboarding PR 3 (docs/onboarding-audit/05-synthesis.md §3, §7): "progress
 * counts only module:end". Measured 2026-10-08: /playground counted
 * `module:end` PLUS every `module:locked`, and the stream sends the locked
 * catalogue before any module finishes, so a scan with nothing done read
 * "118/122 modules · 97%".
 *
 * website/app/lib/scan-progress.js is the one definition; these run it on
 * event sequences shaped like the real stream (route.ts sends start, the
 * locked catalogue, then one module:end per free module as each finishes).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initialProgress, reduceProgress, progressView, moduleOutcome } = require('../website/app/lib/scan-progress.js');

const FREE = ['syntax', 'lint', 'secrets', 'codeQuality'];
const START = { totalModules: 122, freeModules: 4, modules: FREE };
const locked = (n) => Array.from({ length: n }, (_, i) => ['module:locked', { name: `locked${i}`, category: 'x' }]);
const end = (name, extra = {}) => ['module:end', { name, status: 'passed', checks: 3, issues: 0, ...extra }];

/** Fold events, recording the progressbar's value after each one. */
function run(events) {
  let s = initialProgress();
  const trace = [];
  for (const [e, d] of events) {
    s = reduceProgress(s, e, d);
    const v = progressView(s);
    trace.push({ event: e, now: v.now, max: v.max });
  }
  return { state: s, trace };
}

describe('progress counts finished modules only', () => {
  it('the locked catalogue never moves the bar (the 2026-10-08 bug: 118 of 122 before anything finished)', () => {
    const { trace } = run([['start', START], ...locked(118)]);
    assert.ok(trace.every((t) => t.now === 0), 'a locked module was counted as progress');
    assert.equal(trace.at(-1).max, 4, 'the bar runs to the free suite, not the catalogue');
  });

  it('aria-valuenow never exceeds the modules finished so far and never decreases, in any order', () => {
    const events = [['start', START], ...locked(60), end('secrets'), ...locked(58), end('syntax'), end('syntax'), end('codeQuality', { status: 'failed', issues: 2, severity: 'warning' }), ['keepalive', {}], end('lint')];
    const { trace } = run(events);
    const seen = new Set();
    let prev = 0;
    events.forEach(([e, d], i) => {
      if (e === 'module:end') seen.add(d.name);
      assert.ok(trace[i].now <= seen.size, `after event ${i} (${e}) now ${trace[i].now} > finished ${seen.size}`);
      assert.ok(trace[i].now >= prev, `after event ${i} now decreased ${prev} → ${trace[i].now}`);
      assert.ok(trace[i].now <= trace[i].max, 'now never above max');
      prev = trace[i].now;
    });
    assert.equal(trace.at(-1).now, 4);
  });

  it('a repeated module:end changes nothing (same object, so React skips the render)', () => {
    let s = reduceProgress(initialProgress(), 'start', START);
    s = reduceProgress(s, ...end('syntax'));
    const again = reduceProgress(s, ...end('syntax'));
    assert.equal(again, s);
  });

  it('a module the server did not announce still counts once, and max grows to hold it', () => {
    const { trace, state } = run([['start', { totalModules: 122, freeModules: 1, modules: ['syntax'] }], end('syntax'), end('lint')]);
    assert.deepEqual(trace.at(-1), { event: 'module:end', now: 2, max: 2 });
    assert.deepEqual(progressView(state).rows.map((r) => r.name), ['syntax', 'lint']);
  });

  it('malformed events are ignored, never counted', () => {
    const { trace } = run([['start', START], ['module:end', null], ['module:end', {}], ['module:end', { name: '' }], ['module:end', 'syntax']]);
    assert.ok(trace.every((t) => t.now === 0));
  });

  it('the panel text is a count, never a percentage or a timer', () => {
    const { state } = run([['start', START], end('syntax'), end('lint')]);
    const v = progressView(state);
    assert.equal(v.text, '2 of 4 modules done');
    assert.doesNotMatch(v.text, /%|\bs\b|second|minute/);
    assert.equal(v.notInSuite, 118, 'the catalogue not in the free suite is reported, as a separate number');
  });
});

describe('each row says what happened to its module, by shape and word', () => {
  it('unfinished modules are running; finished ones carry their outcome', () => {
    const { state } = run([['start', START], end('syntax'), end('lint', { status: 'failed', issues: 3, severity: 'warning' })]);
    assert.deepEqual(progressView(state).rows.map((r) => [r.name, r.glyph, r.word]), [
      ['syntax', 'pass', 'passed'],
      ['lint', 'medium', '3 warnings'],
      ['secrets', 'running', 'running'],
      ['codeQuality', 'running', 'running'],
    ]);
  });

  it('a module that ran no check is never "passed": thrown is failed to run, skipped is not checked with its reason', () => {
    assert.deepEqual(moduleOutcome({ name: 'x', status: 'failed', checks: 0, issues: 1 }), { glyph: 'failed', word: 'failed to run' });
    assert.deepEqual(moduleOutcome({ name: 'x', status: 'skipped', checks: 0, skipped: 'scan time budget exceeded' }), { glyph: 'notChecked', word: 'not checked: the scan ran out of time before this check could start' });
    assert.deepEqual(moduleOutcome({ name: 'x', status: 'what' }), { glyph: 'notChecked', word: 'cannot tell' });
  });

  it('a module from the engine carries the severity map\'s band counts and is read from them, worst band first', () => {
    const { bandInfo } = require('../src/core/severity-map');
    assert.deepEqual(moduleOutcome({ name: 'lint', status: 'failed', checks: 5, issues: 3, bands: { blocking: 0, held: 0, warning: 3, info: 0 } }), { glyph: 'medium', word: '3 warnings' });
    assert.deepEqual(moduleOutcome({ name: 'secrets', status: 'failed', checks: 5, issues: 2, bands: { blocking: 1, held: 0, warning: 0, info: 1 } }), { glyph: 'blocking', word: '1 blocking · 1 info' });
    assert.deepEqual(moduleOutcome({ name: 'x', status: 'failed', checks: 5, issues: 1, bands: { blocking: 0, held: 1, warning: 0, info: 0 } }), { glyph: bandInfo('held').glyphState, word: `1 ${bandInfo('held').word}` });
    // No module-level severity on an engine row: bands decide, never a "blocking" default.
    assert.notEqual(moduleOutcome({ name: 'lint', status: 'failed', checks: 5, issues: 3, bands: { warning: 3 } }).glyph, 'blocking');
  });

  it('control pair: an error-severity finding is blocking; a warning never is', () => {
    assert.equal(moduleOutcome({ name: 'secrets', status: 'failed', checks: 5, issues: 1, severity: 'error' }).glyph, 'blocking');
    assert.equal(moduleOutcome({ name: 'lint', status: 'failed', checks: 5, issues: 1, severity: 'warning' }).word, '1 warning');
  });
});

describe('the stream route announces the free suite from the one definition', () => {
  const route = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/playground/scan/stream/route.ts'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/playground/page.tsx'), 'utf8');
  it('route: the free suite is the engine\'s answer per request (hostedModulesForTier), and the start event carries the names', () => {
    // Until onboarding PR 12 the names were `TIERS.quick`, a static import;
    // they are now what the engine says it will run (free-suite-run-honesty).
    assert.doesNotMatch(route, /const QUICK_MODULES\s*=/);
    assert.match(route, /const expected = hostedModulesForTier\(freeSuite\.FREE_SUITE_TIER\);/);
    assert.match(route, /\.\.\.\(announced \? \{ modules: announced \} : \{\}\)/, 'the expected names ride on `start` for the progress rows');
  });
  it('page: no typed list of the free suite, and no bar that adds locked modules', () => {
    assert.doesNotMatch(page, /\["syntax", "lint", "secrets", "codeQuality"\]/);
    assert.doesNotMatch(page, /lockedModules\.length\s*\}/);
    assert.doesNotMatch(page, /liveModules\.length \+ lockedModules\.length/);
    assert.match(page, /scanProgress\.reduceProgress\(p, event, data\)/);
  });
  it('the progressbar is described by the sibling module list, not wrapped around it', () => {
    const comp = fs.readFileSync(path.join(__dirname, '..', 'website/app/playground/_components/ScanProgress.tsx'), 'utf8');
    assert.match(comp, /role="progressbar"[\s\S]*aria-describedby=\{listId\}[\s\S]*<\/div>\s*<ul id=\{listId\}/);
    assert.doesNotMatch(comp, /%\}|toFixed|setInterval|Date\.now/);
  });
});
