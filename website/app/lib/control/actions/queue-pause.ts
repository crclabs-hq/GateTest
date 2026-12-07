/**
 * `queue.pause` (KI 129 / GT-S.5 / ADR-015 §3.3 & §6.1).
 *
 * Reversible operator kill switch for the hosted scan queue. Writes the
 * `scan_queue_paused` flag in `medic_controls` (`on` / `off`) inside the
 * audited action transaction. Declares no destructive/spend effects so it
 * needs no step-up grant (ADR-015 §6.1: kill switches stop GateTest's own
 * work and never drop queued jobs).
 */

import { defineAction, isRecord, logFailure, notChecked, ok, type Validated } from "../contracts";

const CONTROL_KEY = "scan_queue_paused";
const PAUSED_VALUES = new Set(["1", "true", "on", "paused", "yes"]);
const MAX_REASON_LEN = 200;

interface QueuePauseInput {
  paused: boolean;
  reason?: string;
}

interface QueuePauseBefore {
  key: string;
  paused: boolean;
  value: string | null;
}

function validate(input: unknown): Validated<QueuePauseInput> {
  if (!isRecord(input) || typeof input.paused !== "boolean") {
    return { ok: false, reason: "paused must be a boolean (true to pause, false to resume)" };
  }
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== "string" || input.reason.trim().length === 0 || input.reason.length > MAX_REASON_LEN) {
      return { ok: false, reason: `reason must be a non-empty string of at most ${MAX_REASON_LEN} characters` };
    }
    return { ok: true, value: { paused: input.paused, reason: input.reason.trim() } };
  }
  return { ok: true, value: { paused: input.paused } };
}

export const queuePause = defineAction<QueuePauseInput, QueuePauseBefore>({
  name: "queue.pause",
  rowExpectation: "not-applicable", // idempotent UPSERT into medic_controls
  role: "operator",
  stepUp: false,
  effects: [],
  validate,
  async load(sql) {
    try {
      const rows = await sql`SELECT value FROM medic_controls WHERE key = ${CONTROL_KEY} LIMIT 1`;
      const raw = rows[0] && rows[0].value !== undefined && rows[0].value !== null ? String(rows[0].value) : null;
      const paused = raw !== null && PAUSED_VALUES.has(raw.trim().toLowerCase());
      return ok<QueuePauseBefore>({ key: CONTROL_KEY, paused, value: raw });
    } catch (err) {
      return notChecked<QueuePauseBefore>(logFailure("queue_pause_control_unreadable", err));
    }
  },
  blastRadius: (input) =>
    input.paused
      ? "pauses scan_queue claiming across all workers (answers not checked: paused); waiting jobs stay queued and are never dropped"
      : "resumes scan_queue claiming across all workers; queued jobs will drain normally",
  apply(sql, input) {
    const nextValue = input.paused ? "on" : "off";
    const upsert = sql`
      INSERT INTO medic_controls (key, value, updated_at)
      VALUES (${CONTROL_KEY}, ${nextValue}, NOW())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `;
    return {
      queries: [upsert],
      after: { key: CONTROL_KEY, paused: input.paused, value: nextValue, reason: input.reason ?? null },
    };
  },
  describe: (input) => (input.paused ? "pause scan queue claiming" : "resume scan queue claiming"),
});
