'use strict';

const path = require('node:path');

const SCAN_QUEUE_NOTIFY_CHANNEL = 'gatetest_scan_queue_ready';
const PG_CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_NOTIFY_PAYLOAD_BYTES = 1024;
const DEFAULT_NOTIFY_TIMEOUT_MS = 1000;
const UNLISTEN_TIMEOUT_MS = 1000;
const DEFAULTS = Object.freeze({
  reconnectMinMs: 250,
  reconnectMaxMs: 10000,
  connectTimeoutMs: 10000,
});

const isFiniteBound = (val, min) => typeof val === 'number' && Number.isFinite(val) && val >= min;

function isValidPgChannel(channel) {
  return typeof channel === 'string' && PG_CHANNEL_RE.test(channel);
}

function sanitizeReason(err, fallback = 'unknown error') {
  const raw = err && err.message ? String(err.message) : (err ? String(err) : fallback);
  return raw.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>').slice(0, 200) || fallback;
}

function truncateUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8').subarray(0, maxBytes);
  return buf.toString('utf8').replace(/\uFFFD+$/, '');
}

function serializeNotifyPayload(payload) {
  if (payload === null || payload === undefined) return '';
  if (typeof payload === 'string') return truncateUtf8(payload, MAX_NOTIFY_PAYLOAD_BYTES);
  if (typeof payload === 'object') {
    try {
      const json = JSON.stringify(payload);
      if (Buffer.byteLength(json, 'utf8') <= MAX_NOTIFY_PAYLOAD_BYTES) return json;
      const compact = JSON.stringify({ id: payload.id ?? null, truncated: true });
      return truncateUtf8(compact, MAX_NOTIFY_PAYLOAD_BYTES);
    } catch (_err) { // error-ok — unserializable metadata falls back to empty wake payload
      return '';
    }
  }
  return truncateUtf8(String(payload), MAX_NOTIFY_PAYLOAD_BYTES);
}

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

function raceWithTimeout(promise, timeoutMs, signal) {
  if (signal && signal.aborted) return Promise.resolve({ timedOut: false, aborted: true });
  let timer = null;
  let onAbort = null;
  const timed = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, aborted: false }), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      onAbort = () => resolve({ timedOut: false, aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([
    Promise.resolve(promise).then((value) => ({ timedOut: false, aborted: false, value })),
    timed,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function swallowDisposedClientError() { return false; }

function logWarn(logger, msg) {
  const fn = logger && typeof logger.warn === 'function' ? logger.warn.bind(logger) : console.warn;
  try { fn(msg); return true; } catch (_err) { return false; }
}

/**
 * Emit a PostgreSQL NOTIFY via a standalone `SELECT pg_notify($1, $2)` query.
 * Must be called strictly AFTER the enqueue transaction commits. Best-effort
 * fail-safe: never throws and never fails an already-committed enqueue.
 */
async function notifyScanQueueReady(payload, opts = {}) {
  const cfg = typeof opts === 'function' ? { sql: opts } : (opts && typeof opts === 'object' ? opts : {});
  const channel = cfg.channel === undefined ? SCAN_QUEUE_NOTIFY_CHANNEL : cfg.channel;
  if (!isValidPgChannel(channel)) {
    return { ok: false, notified: false, channel: null, payloadBytes: 0, reason: 'invalid notification channel identifier' };
  }
  const sql = cfg.sql || cfg.client || null;
  const isTagged = typeof sql === 'function';
  const isClient = Boolean(sql && typeof sql.query === 'function');
  if (!isTagged && !isClient) {
    return { ok: false, notified: false, channel, payloadBytes: 0, reason: 'sql client is required' };
  }
  const timeoutMs = isFiniteBound(cfg.timeoutMs, 1) ? cfg.timeoutMs : DEFAULT_NOTIFY_TIMEOUT_MS;
  const body = serializeNotifyPayload(payload);
  const payloadBytes = Buffer.byteLength(body, 'utf8');

  let queryPromise;
  try {
    queryPromise = Promise.resolve(
      isTagged
        ? sql`SELECT pg_notify(${channel}::text, ${body}::text)`
        : sql.query('SELECT pg_notify($1::text, $2::text)', [channel, body]),
    );
  } catch (err) { // error-ok — best-effort notify never fails an already-committed enqueue
    const reason = sanitizeReason(err, 'notify invocation failed');
    if (cfg.silent !== true) logWarn(cfg.logger, `[scan-queue-notify] notify failed (${channel}): ${reason}`);
    return { ok: false, notified: false, channel, payloadBytes, reason };
  }

  try {
    const res = await raceWithTimeout(queryPromise, timeoutMs);
    if (res.timedOut) {
      queryPromise.catch(() => {}); // error-ok — abandoned on timeout; late failure has no caller
      const reason = `notify timed out after ${timeoutMs} ms`;
      if (cfg.silent !== true) logWarn(cfg.logger, `[scan-queue-notify] ${reason} (${channel})`);
      return { ok: false, notified: false, channel, payloadBytes, reason };
    }
    return { ok: true, notified: true, channel, payloadBytes, reason: null };
  } catch (err) { // error-ok — best-effort notify never fails an already-committed enqueue
    const reason = sanitizeReason(err, 'notify query failed');
    if (cfg.silent !== true) logWarn(cfg.logger, `[scan-queue-notify] notify failed (${channel}): ${reason}`);
    return { ok: false, notified: false, channel, payloadBytes, reason };
  }
}

function loadPgClientCtor() {
  try {
    return require('pg').Client;
  } catch (_rootErr) { // error-ok — fallback to website's pg dependency when invoked from repo root
    const resolved = require.resolve('pg', { paths: [path.resolve(__dirname, '../../website')] });
    return require(resolved).Client;
  }
}

function buildListenStatement(verb, channel) {
  if (!isValidPgChannel(channel)) throw new Error('invalid notification channel identifier');
  if (channel === SCAN_QUEUE_NOTIFY_CHANNEL) {
    return verb === 'LISTEN' ? 'LISTEN "gatetest_scan_queue_ready"' : 'UNLISTEN "gatetest_scan_queue_ready"';
  }
  return [verb, `"${channel}"`].join(' ');
}

function makeInvalidListener(reason) {
  const snapshot = () => ({ status: 'NOT CHECKED', connected: false, channel: null, reason, metrics: { notifications: 0, reconnects: 0, disconnects: 0, errors: 0 } });
  return {
    ok: false,
    channel: null,
    reason,
    start: async () => ({ ok: false, connected: false, status: 'NOT CHECKED', reason }),
    close: async () => ({ ok: true, closed: true, metrics: snapshot().metrics }),
    subscribe: () => () => {},
    getState: snapshot,
  };
}

/**
 * Create a resilient PostgreSQL LISTEN client with bounded exponential
 * reconnect backoff, clean UNLISTEN + client.end() shutdown, and zero dangling timers.
 */
function createScanQueueListener(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const channel = opts.channel === undefined ? SCAN_QUEUE_NOTIFY_CHANNEL : opts.channel;
  if (!isValidPgChannel(channel)) return makeInvalidListener('invalid notification channel identifier');

  const hasFactory = typeof opts.clientFactory === 'function';
  const hasConn = typeof opts.connectionString === 'string' && opts.connectionString.trim().length > 0;
  if (!hasFactory && !hasConn) return makeInvalidListener('connectionString or clientFactory is required');

  const reconnectMinMs = opts.reconnectMinMs ?? DEFAULTS.reconnectMinMs;
  const reconnectMaxMs = opts.reconnectMaxMs ?? DEFAULTS.reconnectMaxMs;
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs;
  if (!isFiniteBound(reconnectMinMs, 1) || !isFiniteBound(reconnectMaxMs, reconnectMinMs) || !isFiniteBound(connectTimeoutMs, 1)) {
    return makeInvalidListener('invalid reconnect or connect timeout bounds');
  }

  const sleepFn = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const subscribers = new Set();
  if (typeof opts.onWake === 'function') subscribers.add(opts.onWake);

  const metrics = { notifications: 0, reconnects: 0, disconnects: 0, errors: 0 };
  const closeCtrl = new AbortController();
  const disposedClients = new WeakSet();
  let status = 'IDLE';
  let connected = false;
  let closed = false;
  let started = false;
  let activeClient = null;
  let connectingClient = null;
  let startPromise = null;
  let reconnectPromise = null;
  let closePromise = null;
  let backoffMs = reconnectMinMs;

  function reportError(err) {
    metrics.errors += 1;
    if (!onError) return false;
    try { onError(err); return true; } catch (_cbErr) { return false; }
  }

  function createClient() {
    if (hasFactory) return opts.clientFactory({ connectionString: opts.connectionString, connectTimeoutMs, channel });
    const Client = loadPgClientCtor();
    return new Client({
      connectionString: opts.connectionString,
      connectionTimeoutMillis: connectTimeoutMs,
      keepAlive: true,
      application_name: 'gatetest-scan-worker-listen',
    });
  }

  async function disposeClient(client, shouldUnlisten) {
    if (!client || disposedClients.has(client)) return false;
    disposedClients.add(client);
    let hadError = false;
    if (shouldUnlisten && typeof client.query === 'function') {
      try {
        const p = Promise.resolve(client.query(buildListenStatement('UNLISTEN', channel)));
        const r = await raceWithTimeout(p, UNLISTEN_TIMEOUT_MS);
        if (r.timedOut) p.catch(() => {}); // error-ok — best-effort UNLISTEN on shutdown
      } catch (_err) { hadError = true; }
    }
    if (typeof client.removeAllListeners === 'function') {
      client.removeAllListeners('notification');
      client.removeAllListeners('end');
      client.removeAllListeners('error');
    }
    if (typeof client.on === 'function') {
      client.on('error', swallowDisposedClientError);
    }
    if (typeof client.end === 'function') {
      try {
        const endP = Promise.resolve(client.end());
        const r = await raceWithTimeout(endP, UNLISTEN_TIMEOUT_MS);
        if (r.timedOut) endP.catch(() => {}); // error-ok — client end timed out during teardown
      } catch (_err) { hadError = true; }
    }
    return !hadError;
  }

  function handleNotification(msg) {
    if (closed || !msg || msg.channel !== channel) return;
    const rawPayload = typeof msg.payload === 'string' ? msg.payload : '';
    let parsedPayload = null;
    if (rawPayload) {
      try { parsedPayload = JSON.parse(rawPayload); } catch (_err) { parsedPayload = null; } // error-ok — raw non-JSON notify payload is allowed
    }
    metrics.notifications += 1;
    const event = { channel: msg.channel, payload: rawPayload, parsedPayload, receivedAt: Date.now() };
    for (const cb of [...subscribers]) {
      try { cb(event); } catch (err) { reportError(err); }
    }
  }

  async function connectAndListen() {
    const client = createClient();
    if (!client || typeof client.connect !== 'function' || typeof client.query !== 'function') {
      throw new Error('clientFactory must return a pg-compatible Client');
    }
    let settled = false;
    const onClientDrop = (err) => {
      if (closed || activeClient !== client) return;
      activeClient = null;
      connected = false;
      status = 'RECONNECTING';
      metrics.disconnects += 1;
      if (err) reportError(err);
      disposeClient(client, false).catch(() => {}); // error-ok — dead client cleanup
      scheduleReconnect();
    };
    const onPreReadyError = (err) => {
      if (!settled) reportError(err);
    };
    if (typeof client.on === 'function') {
      client.on('notification', handleNotification);
      client.on('error', (err) => { if (settled) onClientDrop(err); else onPreReadyError(err); });
      client.on('end', () => { if (settled) onClientDrop(null); });
    }
    connectingClient = client;
    try {
      const connectP = Promise.resolve(client.connect());
      const connRes = await raceWithTimeout(connectP, connectTimeoutMs, closeCtrl.signal);
      if (connRes.aborted || closed) {
        connectP.catch(() => {}); // error-ok — listener closed during connect
        await disposeClient(client, false);
        return false;
      }
      if (connRes.timedOut) {
        connectP.catch(() => {}); // error-ok — listener connect timed out
        throw new Error(`listener connect timed out after ${connectTimeoutMs} ms`);
      }

      const listenP = Promise.resolve(client.query(buildListenStatement('LISTEN', channel)));
      const listenRes = await raceWithTimeout(listenP, connectTimeoutMs, closeCtrl.signal);
      if (listenRes.aborted || closed) {
        listenP.catch(() => {}); // error-ok — listener closed during LISTEN
        await disposeClient(client, true);
        return false;
      }
      if (listenRes.timedOut) {
        listenP.catch(() => {}); // error-ok — LISTEN timed out
        throw new Error(`listener LISTEN timed out after ${connectTimeoutMs} ms`);
      }

      activeClient = client;
      settled = true;
      connected = true;
      status = 'CONNECTED';
      backoffMs = reconnectMinMs;
      return true;
    } catch (err) {
      await disposeClient(client, false);
      throw err;
    } finally {
      if (connectingClient === client) connectingClient = null;
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectPromise) return;
    reconnectPromise = (async () => {
      while (!closed && !connected) {
        const waitMs = backoffMs;
        backoffMs = Math.min(reconnectMaxMs, backoffMs * 2);
        try { await sleepFn(waitMs, closeCtrl.signal); } catch (_err) { break; } // error-ok — aborted on close
        if (closed || closeCtrl.signal.aborted) break;
        try {
          const ok = await connectAndListen();
          if (ok) { metrics.reconnects += 1; break; }
        } catch (err) { // error-ok — bounded reconnect backoff keeps retrying until close()
          reportError(err);
          status = closed ? 'CLOSED' : 'RECONNECTING';
        }
      }
    })().finally(() => {
      reconnectPromise = null;
    });
  }

  function subscribe(cb) {
    if (typeof cb !== 'function') return () => {};
    subscribers.add(cb);
    return () => { subscribers.delete(cb); };
  }

  function start() {
    if (closed) return Promise.resolve({ ok: false, connected: false, status: 'CLOSED', reason: 'listener closed' });
    if (startPromise) return startPromise;
    started = true;
    status = 'CONNECTING';
    startPromise = (async () => {
      try {
        const ok = await connectAndListen();
        return { ok, connected: ok, status, reason: ok ? null : 'listener closed during start' };
      } catch (err) { // error-ok — fail-safe degradation to polling while reconnect loop recovers
        const reason = sanitizeReason(err, 'listener connect failed');
        reportError(err);
        connected = false;
        status = closed ? 'CLOSED' : 'RECONNECTING';
        if (!closed) scheduleReconnect();
        return { ok: false, connected: false, status, reason };
      }
    })();
    return startPromise;
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    status = 'CLOSED';
    const wasConnected = connected;
    connected = false;
    closeCtrl.abort();
    const client = activeClient;
    activeClient = null;
    const pending = connectingClient;
    connectingClient = null;
    subscribers.clear();
    closePromise = (async () => {
      await disposeClient(client, wasConnected);
      if (pending && pending !== client) await disposeClient(pending, false);
      if (reconnectPromise) await reconnectPromise;
      if (started && startPromise) {
        try { await startPromise; } catch (_err) { status = 'CLOSED'; }
      }
      status = 'CLOSED';
      return { ok: true, closed: true, metrics: { ...metrics } };
    })();
    return closePromise;
  }

  return {
    ok: true,
    channel,
    reason: null,
    start,
    close,
    subscribe,
    getState: () => ({ status, connected, channel, reason: null, metrics: { ...metrics } }),
  };
}

module.exports = {
  SCAN_QUEUE_NOTIFY_CHANNEL,
  MAX_NOTIFY_PAYLOAD_BYTES,
  DEFAULT_NOTIFY_TIMEOUT_MS,
  isValidPgChannel,
  serializeNotifyPayload,
  notifyScanQueueReady,
  createScanQueueListener,
};
