/** The four honest states a tile (or any figure) can be in. */
export const TILE_STATES = ["LIVE", "FLAGGED", "NOT CHECKED", "EMPTY"] as const;
export type TileState = (typeof TILE_STATES)[number];

/** Shape per state: a state is never carried by colour alone. */
export const STATE_SHAPE: Record<TileState, "solid" | "diamond" | "dash" | "ring"> = {
  LIVE: "solid",
  FLAGGED: "diamond",
  "NOT CHECKED": "dash",
  EMPTY: "ring",
};
