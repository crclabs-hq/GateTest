'use strict';

const DEFAULTS = { pollMinMs: 250, pollMaxMs: 5000, heartbeatIntervalMs: 15000, shutdownGraceMs: 30000, workerId: 'scan-worker' };
const SHUTDOWN_RELEASE_REASON = 'worker_shutdown';

function defaultSleep(ms, signal) {
  if (signal && signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

const isFiniteBound = (val, min) => typeof val === 'number' && Number.isFinite(val) && val >= min;
const isLeaseLost = (res) => Boolean(res && res.ok === false && res.lost === true);
const isValidJob = (job) => Boolean(job && typeof job === 'object' && job.id !== undefined && job.id !== null && job.id !== '');

function validateConfig(raw) {
  const opts = raw && typeof raw === 'object' ? raw : {};
  const missing = ['claimNextJob', 'executeJob'].filter((k) => typeof opts[k] !== 'function');
  if (missing.length > 0) return { ok: false, reason: `missing required callbacks: ${missing.join(', ')}` };

  const pollMinMs = opts.pollMinMs ?? DEFAULTS.pollMinMs;
  const pollMaxMs = opts.pollMaxMs ?? DEFAULTS.pollMaxMs;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULTS.heartbeatIntervalMs;
  const shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULTS.shutdownGraceMs;
  if (!isFiniteBound(pollMinMs, 1) || !isFiniteBound(pollMaxMs, pollMinMs)) {
    return { ok: false, reason: 'invalid poll interval bounds' };
  }
  if (!isFiniteBound(heartbeatIntervalMs, 1) || !isFiniteBound(shutdownGraceMs, 0)) {
    return { ok: false, reason: 'invalid heartbeat or shutdown grace timing' };
  }
  if (opts.subscribeWake !== undefined && opts.subscribeWake !== null && typeof opts.subscribeWake !== 'function') {
    return { ok: false, reason: 'invalid subscribeWake callback' };
  }
  if (opts.wakeSource !== undefined && opts.wakeSource !== null && typeof opts.wakeSource.subscribe !== 'function') {
    return { ok: false, reason: 'invalid wakeSource: subscribe function required' };
  }
  const workerId = typeof opts.workerId === 'string' && opts.workerId.trim() ? opts.workerId.trim() : DEFAULTS.workerId;
  const fn = (k) => (typeof opts[k] === 'function' ? opts[k] : null);
  const subscribeWake = fn('subscribeWake') || (opts.wakeSource ? (cb) => opts.wakeSource.subscribe(cb) : null);
  return {
    ok: true,
    cfg: {
      workerId, claimNextJob: opts.claimNextJob, executeJob: opts.executeJob,
      renewLease: fn('renewLease'), completeJob: fn('completeJob'), failJob: fn('failJob'), releaseJob: fn('releaseJob'),
      subscribeWake,
      sleepFn: fn('sleep') || defaultSleep, nowFn: fn('now') || (() => Date.now()),
      pollMinMs, pollMaxMs, heartbeatIntervalMs, shutdownGraceMs,
    },
  };
}

async function runHeartbeatLoop({ job, cfg, hbSignal, jobSignal, onLeaseLost, onError }) {
  while (!hbSignal.aborted && !jobSignal.aborted) {
    try { await cfg.sleepFn(cfg.heartbeatIntervalMs, hbSignal, 'heartbeat'); } catch (_err) { break; }
    if (hbSignal.aborted || jobSignal.aborted) break;
    try {
      const res = await cfg.renewLease(job.id, cfg.workerId);
      if (hbSignal.aborted || jobSignal.aborted) break;
      if (isLeaseLost(res)) { onLeaseLost(); break; }
    } catch (_err) {
      onError();
    }
  }
}

async function watchGraceExpiry(cfg, graceSignal, onExpired) {
  try { await cfg.sleepFn(cfg.shutdownGraceMs, graceSignal, 'shutdown-grace'); } catch (_err) { return; }
  if (!graceSignal.aborted) onExpired();
}

async function invokeSafe(fn, args, metrics) {
  if (!fn) return true;
  try { await fn(...args); return true; } catch (_err) { metrics.consecutiveErrors += 1; return false; }
}

async function finalizeJobOutcome({ outcome, job, value, error, cfg, metrics }) {
  if (outcome === 'lease_lost') { metrics.leaseLost += 1; return; }
  if (outcome === 'grace_expired') {
    if (await invokeSafe(cfg.releaseJob, [job.id, SHUTDOWN_RELEASE_REASON], metrics)) metrics.released += 1;
    return;
  }
  if (outcome === 'completed') {
    if (await invokeSafe(cfg.completeJob, [job.id, value], metrics)) metrics.completed += 1;
    return;
  }
  metrics.failed += 1;
  await invokeSafe(cfg.failJob, [job.id, error], metrics);
}

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

async function runActiveJob(job, cfg, metrics, state) {
  const jobCtrl = new AbortController();
  const hbCtrl = new AbortController();
  const graceCtrl = new AbortController();
  const flags = { leaseLost: false, graceExpired: false, graceArmed: false };
  const grace = createDeferred();
  const lease = createDeferred();

  const armGraceTimer = () => {
    if (flags.graceArmed || graceCtrl.signal.aborted) return;
    flags.graceArmed = true;
    watchGraceExpiry(cfg, graceCtrl.signal, () => {
      flags.graceExpired = true;
      jobCtrl.abort(new Error(SHUTDOWN_RELEASE_REASON));
      grace.resolve({ outcome: 'grace_expired' });
    });
  };

  state.activeJob = { id: job.id, startedAt: cfg.nowFn(), armGraceTimer };
  if (state.shutdownRequested) { metrics.status = 'DRAINING'; armGraceTimer(); }

  const hbPromise = cfg.renewLease ? runHeartbeatLoop({
    job, cfg, hbSignal: hbCtrl.signal, jobSignal: jobCtrl.signal,
    onLeaseLost: () => { flags.leaseLost = true; jobCtrl.abort(new Error('lease_lost')); lease.resolve({ outcome: 'lease_lost' }); },
    onError: () => { metrics.consecutiveErrors += 1; },
  }) : null;

  const execPromise = Promise.resolve()
    .then(() => cfg.executeJob(job, { signal: jobCtrl.signal, workerId: cfg.workerId }))
    .then((value) => ({ outcome: 'completed', value }), (error) => ({ outcome: 'failed', error }));

  const race = await Promise.race([execPromise, grace.promise, lease.promise]);
  hbCtrl.abort();
  graceCtrl.abort();
  if (hbPromise) await hbPromise;
  state.activeJob = null;

  const outcome = flags.leaseLost ? 'lease_lost' : (flags.graceExpired ? 'grace_expired' : race.outcome);
  await finalizeJobOutcome({ outcome, job, value: race.value, error: race.error, cfg, metrics });
}

async function sleepWithBackoff(cfg, state, allowWake) {
  if (allowWake && state.wakePending) {
    state.wakePending = false;
    state.idleDelayMs = cfg.pollMinMs;
    return;
  }
  const waitMs = state.idleDelayMs;
  state.idleDelayMs = Math.min(cfg.pollMaxMs, state.idleDelayMs * 2);
  if (!allowWake) {
    try { await cfg.sleepFn(waitMs, state.shutdownController.signal, 'poll'); } catch (_err) { return; }
    return;
  }
  if (state.shutdownController.signal.aborted) return;
  const sleepCtrl = new AbortController();
  const onShutdown = () => { sleepCtrl.abort(); };
  state.shutdownController.signal.addEventListener('abort', onShutdown, { once: true });
  state.wakeSleepCtrl = sleepCtrl;
  try {
    await cfg.sleepFn(waitMs, sleepCtrl.signal, 'poll');
  } catch (_err) {
    state.wakeSleepCtrl = null;
  } finally {
    state.wakeSleepCtrl = null;
    state.shutdownController.signal.removeEventListener('abort', onShutdown);
  }
  if (state.wokeCurrentSleep && !state.shutdownRequested) {
    state.wokeCurrentSleep = false;
    state.wakePending = false;
    state.idleDelayMs = cfg.pollMinMs;
  }
}

async function runWorkerLoop(cfg, metrics, state, triggerWake, detachWake) {
  metrics.status = state.shutdownRequested ? 'DRAINING' : 'RUNNING';
  if (cfg.subscribeWake && !state.shutdownRequested) {
    try {
      const unsub = cfg.subscribeWake(() => { triggerWake(); });
      if (typeof unsub === 'function') state.unsubscribeWake = unsub;
    } catch (_err) {
      state.unsubscribeWake = null;
    }
  }
  try {
    while (!state.shutdownRequested) {
      state.wakePending = false;
      let job;
      let claimFailed = false;
      try { job = await cfg.claimNextJob(cfg.workerId); } catch (_err) { claimFailed = true; }
      if (claimFailed || (job !== null && job !== undefined && !isValidJob(job))) {
        metrics.consecutiveErrors += 1;
        if (!state.shutdownRequested) await sleepWithBackoff(cfg, state, false);
        continue;
      }
      if (job === null || job === undefined) {
        metrics.consecutiveErrors = 0;
        if (!state.shutdownRequested) await sleepWithBackoff(cfg, state, true);
        continue;
      }
      metrics.consecutiveErrors = 0;
      state.idleDelayMs = cfg.pollMinMs;
      metrics.claimed += 1;
      await runActiveJob(job, cfg, metrics, state);
    }
  } finally {
    detachWake();
  }
  metrics.status = metrics.consecutiveErrors > 0 ? 'BLOCKED' : 'PASSED';
}

function createLongLivedScanWorker(options) {
  const validated = validateConfig(options);
  const metrics = {
    claimed: 0, completed: 0, failed: 0, released: 0, leaseLost: 0, consecutiveErrors: 0,
    status: validated.ok ? 'IDLE' : 'NOT CHECKED',
  };
  const reason = validated.ok ? null : validated.reason;
  const workerId = validated.ok ? validated.cfg.workerId : DEFAULTS.workerId;
  const state = {
    shutdownRequested: false, shutdownController: new AbortController(), activeJob: null,
    idleDelayMs: validated.ok ? validated.cfg.pollMinMs : DEFAULTS.pollMinMs, runPromise: null,
    wakePending: false, wakeSleepCtrl: null, wokeCurrentSleep: false, unsubscribeWake: null, wakes: 0,
  };
  const getMetrics = () => ({ ...metrics });
  const getWakeStats = () => ({ wakes: state.wakes, subscribed: Boolean(state.unsubscribeWake) });
  const snapshot = () => ({ status: metrics.status, reason, workerId, metrics: getMetrics() });

  function detachWake() {
    const unsub = state.unsubscribeWake;
    if (!unsub) return false;
    state.unsubscribeWake = null;
    try {
      unsub();
      return true;
    } catch (_err) {
      return false;
    }
  }

  function triggerWake() {
    if (!validated.ok || state.shutdownRequested) return false;
    state.wakes += 1;
    if (state.wakeSleepCtrl) {
      state.wokeCurrentSleep = true;
      state.wakeSleepCtrl.abort();
    } else {
      state.wakePending = true;
    }
    return true;
  }

  function requestShutdown() {
    if (!validated.ok || state.shutdownRequested) return state.runPromise || Promise.resolve(snapshot());
    state.shutdownRequested = true;
    detachWake();
    if (state.wakeSleepCtrl) state.wakeSleepCtrl.abort();
    state.shutdownController.abort();
    if (state.activeJob) { metrics.status = 'DRAINING'; state.activeJob.armGraceTimer(); }
    return state.runPromise || Promise.resolve(snapshot());
  }

  function start() {
    if (!validated.ok) return Promise.resolve(snapshot());
    if (state.runPromise) return state.runPromise;
    state.runPromise = runWorkerLoop(validated.cfg, metrics, state, triggerWake, detachWake).then(() => snapshot());
    return state.runPromise;
  }

  return {
    workerId, start, requestShutdown, stop: requestShutdown, triggerWake,
    getMetrics, getWakeStats,
    isRunning: () => metrics.status === 'RUNNING' || metrics.status === 'DRAINING',
  };
}

function attachShutdownSignals(worker, targetProcess = process) {
  const onSignal = () => { worker.requestShutdown(); };
  targetProcess.on('SIGTERM', onSignal);
  targetProcess.on('SIGINT', onSignal);
  return () => {
    targetProcess.removeListener('SIGTERM', onSignal);
    targetProcess.removeListener('SIGINT', onSignal);
  };
}

module.exports = { createLongLivedScanWorker, attachShutdownSignals, SHUTDOWN_RELEASE_REASON };
