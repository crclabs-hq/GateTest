import { controlSql } from "@/app/lib/control/contracts";
import { readEstateFreshnessSummary } from "@/app/lib/control/read/estate-freshness";
import { EstateFreshnessPanel } from "../../components/EstateFreshnessPanel";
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
  { title: "Precision" },
  { title: "Spend vs ceiling" },
];

export async function OverviewView() {
  const estateFreshness = await readEstateFreshnessSummary(controlSql());
  const blockingTotal = estateFreshness.platforms.reduce((sum, p) => sum + (p.blockingCount ?? 0), 0);
  const estateState = !estateFreshness.checked ? "NOT CHECKED" : estateFreshness.status === "alert" || blockingTotal > 0 ? "FLAGGED" : "LIVE";
  return (
    <>
      <h1 className="mc-h1">Overview</h1>
      <p className="mc-sub">Every figure on this page is NOT CHECKED until its read model exists. Nothing here is a placeholder number.</p>
      <div className="mc-grid">
        {TILES.map((t) => <Tile key={t.title} title={t.title} state="NOT CHECKED" reason={REASON} />)}
        <Tile title="Estate blocking findings" state={estateState} reason={`Daily intake unreadable (${estateFreshness.reason}).`} value={blockingTotal}>
          <p className="mc-tile-reason">{estateFreshness.freshCount}/{estateFreshness.totalCount} fresh within {estateFreshness.slaHours}h SLA</p>
        </Tile>
      </div>
      <EstateFreshnessPanel summary={estateFreshness} />
    </>
  );
}
