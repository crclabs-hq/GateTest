"use client";

import { useControlStream } from "./useControlStream";

const NC = "NOT CHECKED";
/** No control event carries these figures yet (the outbox holds action.* events only). */
const NO_EVENT = "no event carries it yet";

function Unchecked({ name, reason = NO_EVENT }: { name: string; reason?: string }) {
  return (
    <span title={`${name}: ${reason}`}>
      {name}: <span data-state={NC}>{NC}</span> ({reason})
    </span>
  );
}

/**
 * Fixed footer. Deploy SHA, health, queue depth and last tick stay NOT CHECKED, each with its
 * reason, until an event carries them. What the stream does provide is shown as it is.
 */
export function StatusBar() {
  const { phase, lastEvent, notChecked, retryInMs } = useControlStream();
  const stream =
    phase === "open" ? "live" : phase === "reconnecting" ? `reconnecting in ${Math.ceil((retryInMs ?? 0) / 1000)}s` : "connecting";
  return (
    <footer className="mc-status" role="contentinfo" aria-label="Status bar">
      <Unchecked name="Deploy" />
      <Unchecked name="Health" />
      <Unchecked name="Queue" />
      <Unchecked name="Last tick" />
      <span>
        Last event:{" "}
        {lastEvent ? <b className="mc-num">{lastEvent.kind} #{lastEvent.id}</b> : <span>none received yet</span>}
      </span>
      <span>
        Stream: {stream}
        {notChecked ? <> (<span data-state={NC}>{NC}</span>: {notChecked})</> : null}
      </span>
    </footer>
  );
}
