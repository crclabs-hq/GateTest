'use strict';

// Shared fixtures for the bounded-work control tests (tests/bounded-work*.test.js): one definition of the
// linear, quadratic and tiny-constant-quadratic works, the sizes, and the CPU-deterministic disturbances.

const linear = (n) => () => { let s = 0; for (let i = 0; i < n * 400; i += 1) s += i % 7; return s; };
const quadratic = (n) => () => { let s = 0; const m = n * 4; for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) s += (i ^ j) & 1; return s; };
// The shape of the KI #40 bug: `\s*x` retried from every start over a run of spaces.
const regexQuadratic = (n) => {
  const text = ' '.repeat(n * 8) + 'y';
  return () => /\s*x/.test(text);
};
// The reviewer's plant (PR 7760): real linear work plus a quadratic with a tiny constant, ~n^2/40
// on top. At the callers' sizes the quadratic term is a few percent of the linear work, so the
// plain two-point ratio stays near k; only the size escalation exposes it.
const sneaky = (n) => {
  const m = n * 4; const lin = linear(n * 2); let sink = 0;
  return () => { lin(); for (let i = 0; i < m; i += 1) for (let j = 0; j < m / 20; j += 1) sink = (sink + (i ^ j)) | 0; return sink; };
};
const SIZES = [500, 4000];
// This file's own cases climb to a small CPU target with few runs: the control pair needs the shape of
// the verdict, not the callers' precision, and the whole file must stay a few seconds under load.
const FAST = { targetMs: 10, runs: 3, samplingBudgetMs: 80, maxRounds: 8 };

// Injected disturbance is deterministic in CPU terms: the burn is a multiple of the call's own CPU time and
// the burst window is measured in CPU time, never wall time, so the load on the machine running this file
// cannot change how much is injected (the first review: a wall-measured burn grew with the load).
const cpuNow = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
const stretch = (fn, factor) => () => { const t0 = cpuNow(); const out = fn(); const end = cpuNow() + (cpuNow() - t0) * (factor - 1); while (cpuNow() < end); return out; };

// A burst of CPU theft (the merge gate's shared runner, run 1432): every call made while the burst lasts is
// stretched, whichever size it is. The burst opens at the first call to the SMALL size, so a helper that times
// the small size in one contiguous block (after the large) takes the whole burst on the base of the ratio and
// judges planted quadratic work as linear; one that alternates the sizes hits both and keeps a clean sample.
const burst = (make, small, ms, factor) => {
  let opens = null;
  return (n) => {
    const fn = make(n);
    return () => {
      if (opens === null && n === small) opens = cpuNow() + ms;
      if (opens === null || cpuNow() >= opens) return fn();
      return stretch(fn, factor)();
    };
  };
};

module.exports = { linear, quadratic, regexQuadratic, sneaky, SIZES, FAST, cpuNow, stretch, burst };
