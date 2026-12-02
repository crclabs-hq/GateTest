'use strict';
/**
 * The ONE reader of a cached health or status measurement. Next's unstable_cache serves a stale entry first with no
 * age bound (2026-11-30: "Major outage" served 5.5 min after an incident ended). Here every entry carries the time it
 * was MEASURED; one older than `maxAgeMs` is never returned: it is measured again now, single-flight, under `ceilingMs`,
 * and when that fails the answer is "not checked" with the age of the last reading.
 */
const { createHmac, randomBytes } = require('node:crypto');

// Salted per process: the marker tells two configurations apart and can be neither reversed nor compared offline.
const SALT = randomBytes(32);
const CONFIG_NAMES = ['ANTHROPIC_API_KEY', 'AI_BASE_URL', 'AI_API_KEY', 'GATETEST_AI_MODE'];
const NOT_MEASURED = new Error('no reading could be taken');
const configMarker = (env) => createHmac('sha256', SALT).update(JSON.stringify(CONFIG_NAMES.map((n) => env[n] || ''))).digest('hex').slice(0, 16);

/** @template T
 * @param {{ cache: (fn: (marker: string) => Promise<{ value: T, at: number }>, keys: string[], opts: { revalidate: number }) => (marker: string) => Promise<{ value: T, at: number }>,
 *   key: string, ttlSeconds: number, maxAgeMs: number, ceilingMs: number, measure: () => Promise<T>, now?: () => number, env?: Record<string, string | undefined> }} o
 * @returns {() => Promise<{ value: T | null, at: number, notChecked: string | null }>} `at` is when the reading was taken */
function freshReading({ cache, key, ttlSeconds, maxAgeMs, ceilingMs, measure, now = Date.now, env = process.env }) {
  const inFlight = new Map();
  const measureOnce = (marker) => {
    if (!inFlight.has(marker)) {
      const at = now();
      let timer;
      const ceiling = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('no answer in time')), ceilingMs); });
      inFlight.set(marker, Promise.race([Promise.resolve().then(measure), ceiling])
        .then((value) => ({ value, at }), () => { throw NOT_MEASURED; })
        .finally(() => { clearTimeout(timer); inFlight.delete(marker); }));
    }
    return inFlight.get(marker);
  };
  const cached = cache(measureOnce, [key], { revalidate: ttlSeconds });
  return async function read() {
    const marker = configMarker(env);
    const asked = now();
    let entry = null;
    let failed = false; // a first measurement that just failed is not tried twice; a broken cache layer is
    try { entry = await cached(marker); } catch (err) { failed = err === NOT_MEASURED; }
    const age = entry && Number.isFinite(entry.at) ? now() - entry.at : NaN;
    if (age >= 0 && age <= maxAgeMs) return { value: entry.value, at: entry.at, notChecked: null };
    try {
      if (failed) throw NOT_MEASURED;
      return { ...(await measureOnce(marker)), notChecked: null };
    } catch {
      const last = age > 0 ? `the last reading is ${Math.round(age / 1000)} s old` : 'there is no earlier reading';
      return { value: null, at: age > 0 ? entry.at : asked, notChecked: `not checked: a new reading could not be taken and ${last}` };
    }
  };
}

module.exports = { freshReading, configMarker };
