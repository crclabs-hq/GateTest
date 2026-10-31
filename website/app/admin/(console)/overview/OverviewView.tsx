import { Tile } from "../_ui/Tile";

const REASON = "The read model ships in Stage 1, so this is not measured yet.";

/**
 * The Overview grid (ADR-008 section 2.2). Every tile is honestly NOT CHECKED:
 * three-state rendering, no numbers and no demo arrays. A tile becomes LIVE
 * when its read model lands, and only then.
 */
const TILES: ReadonlyArray<{ title: string }> = [
  { title: "Deploy SHA" },
  { title: "Health" },
  { title: "Scan queue" },
  { title: "Worker ticks" },
  { title: "Estate blocking findings" },
  { title: "Precision" },
  { title: "Spend vs ceiling" },
];

export function OverviewView() {
  return (
    <>
      <h1 className="mc-h1">Overview</h1>
      <p className="mc-sub">
        Every figure on this page is NOT CHECKED until its read model exists. Nothing here is a placeholder number.
      </p>
      <div className="mc-grid">
        {TILES.map((t) => (
          <Tile key={t.title} title={t.title} state="NOT CHECKED" reason={REASON} />
        ))}
      </div>
    </>
  );
}
