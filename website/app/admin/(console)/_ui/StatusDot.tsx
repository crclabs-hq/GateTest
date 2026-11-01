import { STATE_SHAPE, type TileState } from "./states";

/** A shape plus the state's word. Server component. */
export function StatusDot({ state, label }: { state: TileState; label?: string }) {
  return (
    <span className="mc-badge" data-state={state}>
      <span className="mc-dot" data-shape={STATE_SHAPE[state]} aria-hidden="true" />
      {label ?? state}
    </span>
  );
}
