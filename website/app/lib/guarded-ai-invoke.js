'use strict';

const { scanOutputForLeaks } = require('./prompt-injection-guard');

/**
 * Invoke an injected AI completion function, catch provider errors, and screen
 * the raw output through scanOutputForLeaks before returning the redacted text.
 */
async function invokeGuardedAi(askFn, prompt) {
  let raw;
  try {
    raw = await askFn(prompt);
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    return { ok: false, kind: 'provider', detail, reason: `AI provider error: ${detail}` };
  }
  const leakScan = scanOutputForLeaks(raw);
  if (!leakScan.safe) {
    const detail = leakScan.leaks.map((l) => l.id).join(', ');
    return { ok: false, kind: 'leak', detail, reason: `output suppressed — leak detected: ${detail}` };
  }
  return { ok: true, raw: leakScan.redacted };
}

module.exports = { invokeGuardedAi };
