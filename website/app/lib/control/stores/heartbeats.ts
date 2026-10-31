/**
 * control_heartbeats store (ADR-008 2.3): one row per beat source, upserted.
 * The table is created by core's migration; this file only writes and reads.
 *
 * beat() never throws and never fails its caller: the result is the
 * `persistence` note a tick puts in its response.
 */

import { guarded, type Persistence, type Sql, type StoreDeps } from "./migrate-contract";

// One definition of the medic's staleness window (lib/medic/cases.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { HEARTBEAT_STALE_MINUTES: MEDIC_STALE } = require("@/app/lib/medic/cases") as { HEARTBEAT_STALE_MINUTES: number };

/** Per-source staleness limits in minutes: a few times the timer period. */
export const STALE_AFTER_MINUTES: Record<string, number> = {
  worker_tick: 10, // gatetest-tick.timer fires every 2 min
  watches_tick: 20, // gatetest-watches.timer fires every 5 min
  medic: MEDIC_STALE,
};
export const DEFAULT_STALE_AFTER_MINUTES = 60;
export const KNOWN_SOURCES = Object.keys(STALE_AFTER_MINUTES);

export type BeatStatus = "fresh" | "stale" | "not_checked";
export interface SourceBeat {
  status: BeatStatus;
  ageMinutes: number | null;
  staleAfterMinutes: number;
  state?: string;
  detail?: unknown;
  reason?: string;
}

const SOURCE_RE = /^[a-z][a-z0-9_]{0,63}$/;

export async function beat(
  sql: Sql | null | undefined,
  source: string,
  state: string,
  detail: Record<string, unknown> = {},
  deps?: StoreDeps & { now?: Date },
): Promise<Persistence> {
  if (!SOURCE_RE.test(source)) return { state: "not_checked", reason: "invalid heartbeat source" };
  const at = (deps?.now ?? new Date()).toISOString();
  const json = JSON.stringify(detail ?? {});
  const r = await guarded(sql, deps, `heartbeat ${source}`, async () => {
    await sql!`
      INSERT INTO control_heartbeats (source, beat_at, state, detail)
      VALUES (${source}, ${at}, ${String(state).slice(0, 32)}, ${json}::jsonb)
      ON CONFLICT (source) DO UPDATE
        SET beat_at = EXCLUDED.beat_at, state = EXCLUDED.state, detail = EXCLUDED.detail
    `;
  });
  return r.persistence;
}

export function classify(beatAt: Date | null, staleAfterMinutes: number, now: Date): { status: BeatStatus; ageMinutes: number | null } {
  if (!beatAt || Number.isNaN(beatAt.getTime())) return { status: "not_checked", ageMinutes: null };
  const ageMinutes = Math.max(0, Math.round((now.getTime() - beatAt.getTime()) / 60000));
  return { status: ageMinutes > staleAfterMinutes ? "stale" : "fresh", ageMinutes };
}

export async function read(
  sql: Sql | null | undefined,
  deps?: StoreDeps & { now?: Date },
): Promise<{ persistence: Persistence; sources: Record<string, SourceBeat> }> {
  const now = deps?.now ?? new Date();
  const r = await guarded(sql, deps, "heartbeat read", async () => {
    return (await sql!`SELECT source, beat_at, state, detail FROM control_heartbeats ORDER BY source LIMIT 200`) as Array<{
      source: string; beat_at: string | Date; state: string; detail: unknown;
    }>;
  });
  const sources: Record<string, SourceBeat> = {};
  const reason = r.persistence.state === "ok" ? "no heartbeat ever recorded" : (r.persistence as { reason: string }).reason;
  for (const s of KNOWN_SOURCES) {
    sources[s] = { status: "not_checked", ageMinutes: null, staleAfterMinutes: STALE_AFTER_MINUTES[s], reason };
  }
  for (const row of r.value ?? []) {
    const limit = STALE_AFTER_MINUTES[row.source] ?? DEFAULT_STALE_AFTER_MINUTES;
    const c = classify(row.beat_at ? new Date(row.beat_at) : null, limit, now);
    sources[row.source] = { ...c, staleAfterMinutes: limit, state: row.state, detail: row.detail };
  }
  return { persistence: r.persistence, sources };
}
