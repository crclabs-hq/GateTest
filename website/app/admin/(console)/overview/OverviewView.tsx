import { controlSql, logFailure, type Sql } from "@/app/lib/control/contracts";
import { readEstateFreshnessSummary } from "@/app/lib/control/read/estate-freshness";
import { EstateFreshnessPanel } from "../../components/EstateFreshnessPanel";
import { Tile } from "../_ui/Tile";

const REASON = "The read model ships in Stage 1, so this is not measured yet.";
const TILES: ReadonlyArray<{ title: string }> = [
  { title: "Deploy SHA" }, { title: "Health" }, { title: "Scan queue" },
  { title: "Worker ticks" }, { title: "Precision" }, { title: "Spend vs ceiling" },
];

export async function OverviewView() {
  let sql: Sql | null = null;
  try { sql = controlSql(); } catch (err) { logFailure("estate_freshness_unreadable", err); }
  const ef = await readEstateFreshnessSummary(sql);
  let blockingTotal = 0;
  let reportedCount = 0;
  for (const p of ef.platforms) {
    if (p.acceptedAt !== null && typeof p.blockingCount === "number" && Number.isFinite(p.blockingCount) && p.blockingCount >= 0) {
      blockingTotal += p.blockingCount;
      reportedCount += 1;
    }
  }
  const incomplete = ef.overdueCount > 0 || reportedCount < ef.totalCount;
  const estateState = !ef.checked ? "NOT CHECKED" : ef.status === "alert" || incomplete || blockingTotal > 0 ? "FLAGGED" : "LIVE";
  const tileValue = reportedCount === 0 || (blockingTotal === 0 && incomplete) ? "—" : incomplete ? `${blockingTotal}+` : blockingTotal;
  const tileNote = incomplete
    ? `Incomplete coverage (${reportedCount}/${ef.totalCount} reported; ${ef.freshCount}/${ef.totalCount} fresh within ${ef.slaHours}h SLA)`
    : `${ef.freshCount}/${ef.totalCount} fresh within ${ef.slaHours}h SLA`;
  return (
    <>
      <h1 className="mc-h1">Overview</h1>
      <p className="mc-sub">Every figure on this page is NOT CHECKED until its read model exists. Nothing here is a placeholder number.</p>
      <div className="mc-grid">
        {TILES.map((t) => <Tile key={t.title} title={t.title} state="NOT CHECKED" reason={REASON} />)}
        <Tile title="Estate blocking findings" state={estateState} reason={`Daily intake unreadable (${ef.reason}).`} value={tileValue}>
          <p className="mc-tile-reason">{tileNote}</p>
        </Tile>
      </div>
      <EstateFreshnessPanel summary={ef} />
    </>
  );
}
