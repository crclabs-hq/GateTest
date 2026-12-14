'use strict';

/**
 * The launch page's refresh loop (KI 134). It runs only while work is in flight and holds NO UI state:
 * it hands each answer to `onData` and never after `stop()`, so an answer that lands after the page
 * unmounted, or after a newer loop replaced this one, is dropped instead of written into a stale
 * setter. It stops by itself when nothing is in flight, when a read fails, and after `maxTicks`
 * reads, so a job nobody drains cannot keep the page polling forever.
 *
 * @param {{ load: () => Promise<unknown>, onData: (d: unknown) => void, keepGoing: (d: unknown) => boolean,
 *   intervalMs?: number, maxTicks?: number, setTimer?: Function, clearTimer?: Function }} o
 * @returns {{ stop: () => void }}
 */
function startPollLoop({ load, onData, keepGoing, intervalMs = 3000, maxTicks = 60, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let stopped = false;
  let timer = null;
  let ticks = 0;
  const tick = async () => {
    timer = null;
    ticks += 1;
    let data = null;
    try {
      data = await load();
    } catch {
      data = null; // error-ok: a failed read ends the loop and is shown as not checked
    }
    if (stopped) return;
    onData(data);
    if (data !== null && ticks < maxTicks && keepGoing(data)) timer = setTimer(tick, intervalMs);
  };
  tick();
  return {
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { startPollLoop };
