"use client";

import { useControlStream } from "./useControlStream";

const NC = "NOT CHECKED";

function Cell({ name, value }: { name: string; value: string | undefined }) {
  return (
    <span>
      {name}: {value === undefined ? <span data-state={NC}>{NC}</span> : <b className="mc-num">{value}</b>}
    </span>
  );
}

/** Fixed footer. Every value is NOT CHECKED until the control stream provides it. */
export function StatusBar() {
  const { phase, status, retryInMs } = useControlStream();
  const stream =
    phase === "open" ? "live" : phase === "reconnecting" ? `reconnecting in ${Math.ceil((retryInMs ?? 0) / 1000)}s` : "connecting";
  return (
    <footer className="mc-status" role="contentinfo" aria-label="Status bar">
      <Cell name="Deploy" value={status.deploySha?.slice(0, 8)} />
      <Cell name="Health" value={status.health} />
      <Cell name="Queue" value={status.queueDepth === undefined ? undefined : String(status.queueDepth)} />
      <Cell name="Last tick" value={status.lastTickAt} />
      <span>Stream: {stream}</span>
    </footer>
  );
}
