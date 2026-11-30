'use strict';

/**
 * heap-aborts: V8 out-of-memory aborts of the web unit's engine children in the
 * last hour, read from the journal. 191 scans died this way in 8 days (about 60
 * a day at the peak) and nothing raised it (ADR-037 section 1).
 *
 * ok < 3 an hour; P1 at 3 or more; P0 at 15 or more. The journal unreadable
 * (no `systemd-journal` group, no journalctl) is not_checked, never zero.
 */

const { ok, breach, notChecked } = require('../lib');

const ID = 'heap-aborts';
const P1_PER_HOUR = 3;
const P0_PER_HOUR = 15;
// The engine-child line is the one record per abort; the dispatch line repeats it.
const ABORT_LINE = /\[engine-child\].*out-of-memory|Reached heap limit/;

async function run(ctx) {
  const r = await ctx.exec('journalctl', [
    '-u', 'gatetest-web', '--since', '1 hour ago', '-q', '--no-pager', '-o', 'short-iso',
    '-g', 'out-of-memory banner|Reached heap limit',
  ]);
  // journalctl -g exits 1 with nothing printed when nothing matched; any other failure is unreadable.
  if (!r.ok && !(r.code === 1 && !r.stdout && !r.stderr)) {
    return notChecked(ID, `journal unreadable: ${r.error || r.stderr || `exit ${r.code}`}`.slice(0, 200));
  }
  const lines = String(r.stdout || '').split('\n').filter((l) => ABORT_LINE.test(l));
  const count = lines.length;
  const evidence = { count, window: '1h', firstAt: lines[0] ? lines[0].slice(0, 25) : null, lastAt: count ? lines[count - 1].slice(0, 25) : null };
  const threshold = { p1: P1_PER_HOUR, p0: P0_PER_HOUR, unit: 'aborts/hour' };
  if (count < P1_PER_HOUR) return ok(ID, { value: count, threshold });
  const severity = count >= P0_PER_HOUR ? 'P0' : 'P1';
  return breach(ID, [{ key: 'web-unit', severity, summary: `${count} engine out-of-memory aborts in the last hour`, evidence }], { value: count, threshold });
}

module.exports = { id: ID, area: 'runtime', run, P1_PER_HOUR, P0_PER_HOUR };
