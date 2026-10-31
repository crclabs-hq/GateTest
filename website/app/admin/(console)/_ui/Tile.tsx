import type { ReactNode } from "react";
import { StatusDot } from "./StatusDot";
import type { TileState } from "./states";

interface TileProps {
  title: string;
  state: TileState;
  /** Say why when the state is NOT CHECKED or EMPTY; never leave it blank. */
  reason?: string;
  /** Rendered only for LIVE and FLAGGED; a figure on a NOT CHECKED tile is a lie. */
  value?: ReactNode;
  children?: ReactNode;
  /** The query behind the number (ADR-008 section 2.2: every number links to its source). */
  sourceHref?: string;
  sourceLabel?: string;
}

/** Fixed-size tile with an explicit state badge. Server component. */
export function Tile({ title, state, reason, value, children, sourceHref, sourceLabel }: TileProps) {
  const showsData = state === "LIVE" || state === "FLAGGED";
  return (
    <section className="mc-tile" data-state={state} aria-label={`${title}: ${state}`}>
      <div className="mc-tile-head">
        <h3 className="mc-tile-title">{title}</h3>
        <StatusDot state={state} />
      </div>
      <div className="mc-tile-body">
        {showsData ? (
          <>
            <div className="mc-tile-value mc-num">{value}</div>
            {children}
          </>
        ) : (
          <p className="mc-tile-reason">{reason ?? "No reason recorded."}</p>
        )}
      </div>
      <div className="mc-tile-foot">
        {sourceHref ? <a href={sourceHref}>{sourceLabel ?? "Source"}</a> : null}
      </div>
    </section>
  );
}
