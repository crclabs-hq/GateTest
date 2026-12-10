/**
 * Scan-telemetry store — central sink for anonymized per-scan finding signal.
 *
 * Client machines (CLI/MCP) flush batches of anonymized records here via
 * POST /api/telemetry/scan; the website records its own scans directly. Each
 * record is which modules ran + integer error/warning counts + gate status —
 * NEVER code, file paths, finding text, or repo identity (enforced both at the
 * recorder, src/core/scan-telemetry.js, and again at the route as defense in
 * depth).
 *
 * This is the aggregate signal the flywheel tunes on: fire-rate per module
 * across the whole customer base, so we can see which checks are noisy and
 * calibrate confidence. Pairs with finding_dismissals (finding-feedback-store)
 * — that captures WHICH findings customers reject; this captures HOW OFTEN
 * modules fire in the first place.
 *
 * GRACEFUL DEGRADATION: when DATABASE_URL is unset or a query throws, every
 * function returns a soft failure and logs — never blocks the caller. This is
 * how it behaves today while gatetest.io is stale (endpoint reachable, DB may
 * not be) — records simply aren't persisted yet, and the client keeps buffering.
 */

import { getDb } from "./db";
import { loggedFailure } from "./api-error";
// Pure PII-rejection sanitizer, shared with the unit tests (plain JS so it's
// require()-able from node --test without compiling TS).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sanitizeRecord, PUBLIC_FIGURE_SOURCES } = require("./scan-telemetry-sanitize") as {
  sanitizeRecord: (raw: unknown) => SanitizeResult;
  PUBLIC_FIGURE_SOURCES: readonly string[];
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { classListAvailable, CLASS_LIST_NOT_CHECKED } = require("../../../src/core/rule-identity") as {
  classListAvailable: () => boolean;
  CLASS_LIST_NOT_CHECKED: string;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { orgHashFor } = require("./org-hash") as { orgHashFor: (identity: unknown) => string | null };

const MAX_RECORDS_PER_BATCH = 500;
const ORG_HASH_SCHEMA = 20;

// The table and its indexes are owned by website/migrations/schema (ADR-003); this store only asks
// the ledger. A database behind the schema answers not-checked, never a quiet success.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { requireSchema } = require("./migrate/require-schema") as {
  requireSchema: (minVersion: number) => Promise<{ ok: true } | { ok: false; state: "not_checked"; reason: string }>;
};

// ---------------------------------------------------------------------------
// Validation / sanitisation — delegated to the shared pure sanitizer
// (scan-telemetry-sanitize.js), unit-tested directly.
// ---------------------------------------------------------------------------

interface SanitizedScanRecord {
  source: string;
  suite: string;
  gateStatus: string;
  durationMs: number;
  moduleCount: number;
  totalErrors: number;
  totalWarnings: number;
  modules: Array<{ name: string; errors: number; warnings: number; soft: number; status: string }>;
  rules: Array<{ id: string; fired: number; silenced: number; fixed?: number; dismissed?: number }>;
}

type SanitizeResult =
  | { ok: true; record: SanitizedScanRecord; rulesRefused: number }
  | { ok: false; reason: string };

// sanitizeRecord is imported from ./scan-telemetry-sanitize (top of file) —
// the pure PII-rejection guard, unit-tested at tests/scan-telemetry-store.test.js.

interface IngestResult {
  ok: boolean;
  accepted: number;
  rejected: number;
  /** Rule ids that were not class ids: dropped, counted here and in the log, never stored. */
  rulesRefused: number;
  reason?: string;
}

/**
 * Persist a batch of already-sanitized records. Degrades softly when the DB
 * is unavailable (returns ok:false, never throws).
 */
export async function recordScanBatch(rawRecords: unknown[], opts: { org?: string | null } = {}): Promise<IngestResult> {
  if (!Array.isArray(rawRecords) || rawRecords.length === 0) {
    return { ok: false, accepted: 0, rejected: 0, rulesRefused: 0, reason: "empty-batch" };
  }
  if (!classListAvailable()) return { ok: false, accepted: 0, rejected: 0, rulesRefused: 0, reason: CLASS_LIST_NOT_CHECKED };
  if (rawRecords.length > MAX_RECORDS_PER_BATCH) {
    return { ok: false, accepted: 0, rejected: rawRecords.length, rulesRefused: 0, reason: "batch-too-large" };
  }

  const clean: SanitizedScanRecord[] = [];
  let rejected = 0;
  let rulesRefused = 0;
  for (const raw of rawRecords) {
    const res = sanitizeRecord(raw);
    if (res.ok) {
      clean.push(res.record);
      rulesRefused += res.rulesRefused;
    } else rejected += 1;
  }
  // Counts only: a refused id may be a customer's name.
  // eslint-disable-next-line no-console
  if (rulesRefused > 0) console.warn(`[scan-telemetry] refused ${rulesRefused} rule id(s) that are not class ids`);

  if (clean.length === 0) return { ok: false, accepted: 0, rejected, rulesRefused, reason: "all-rejected" };

  if (!process.env.DATABASE_URL) {
    // Endpoint reachable, DB not configured yet (pre-Vapron). Accept-shaped
    // so the client can drop its buffer? No — report soft failure so the
    // client KEEPS buffering until persistence is real.
    return { ok: false, accepted: 0, rejected, rulesRefused, reason: "persistence-unavailable" };
  }

  try {
    const gate = await requireSchema(1);
    if (!gate.ok) return { ok: false, accepted: 0, rejected, rulesRefused, reason: `schema not checked: ${gate.reason}` };
    const sql = getDb();
    // org_hash exists from migration 0020; a database behind it still records, unattributed.
    const hasOrgColumn = (await requireSchema(ORG_HASH_SCHEMA)).ok;
    const orgHash = hasOrgColumn ? orgHashFor(opts.org) : null;
    for (const r of clean) {
      if (hasOrgColumn) {
        await sql`
          INSERT INTO scan_findings
            (source, suite, gate_status, duration_ms, module_count, total_errors, total_warnings, modules, rules, org_hash)
          VALUES
            (${r.source}, ${r.suite}, ${r.gateStatus}, ${r.durationMs}, ${r.moduleCount},
             ${r.totalErrors}, ${r.totalWarnings}, ${JSON.stringify(r.modules)}, ${JSON.stringify(r.rules || [])}, ${orgHash})
        `;
        continue;
      }
      await sql`
        INSERT INTO scan_findings
          (source, suite, gate_status, duration_ms, module_count, total_errors, total_warnings, modules, rules)
        VALUES
          (${r.source}, ${r.suite}, ${r.gateStatus}, ${r.durationMs}, ${r.moduleCount},
           ${r.totalErrors}, ${r.totalWarnings}, ${JSON.stringify(r.modules)}, ${JSON.stringify(r.rules || [])})
      `;
    }
    return { ok: true, accepted: clean.length, rejected, rulesRefused };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[scan-telemetry] recordScanBatch failed:", (err as Error)?.message);
    return { ok: false, accepted: 0, rejected, rulesRefused, reason: loggedFailure("scan-telemetry", err, "persistence-failed") };
  }
}

// ---------------------------------------------------------------------------
// Read side — the rule-noise leaderboard (the Fifty, move 07). Returns the
// raw per-scan rule arrays for the window; the maths lives in the pure
// rule-noise.js so it is unit-tested without a database.
// ---------------------------------------------------------------------------

interface RuleNoiseRow {
  ts: string;
  rules: Array<{ id: string; fired: number; silenced: number; fixed?: number; dismissed?: number }>;
}

type RuleNoiseRead =
  | { ok: true; rows: RuleNoiseRow[]; windowDays: number }
  | { ok: false; reason: string; windowDays: number };

export async function readRuleNoiseRows(opts: { days?: number; limit?: number } = {}): Promise<RuleNoiseRead> {
  const windowDays = Math.max(1, Math.min(365, Math.round(opts.days ?? 90)));
  const limit = Math.max(1, Math.min(50000, Math.round(opts.limit ?? 20000)));
  if (!classListAvailable()) return { ok: false, reason: CLASS_LIST_NOT_CHECKED, windowDays };
  if (!process.env.DATABASE_URL) return { ok: false, reason: "persistence unavailable", windowDays };
  try {
    const gate = await requireSchema(1);
    if (!gate.ok) return { ok: false, reason: `schema not checked: ${gate.reason}`, windowDays };
    const sql = getDb();
    const rows = (await sql`
      SELECT ts, rules FROM scan_findings
      WHERE rules IS NOT NULL AND jsonb_array_length(rules) > 0
        AND ts > NOW() - (${windowDays} || ' days')::interval
        AND source = ANY(${[...PUBLIC_FIGURE_SOURCES]})
      ORDER BY ts DESC
      LIMIT ${limit}
    `) as unknown as Array<{ ts: string | Date; rules: unknown }>;
    return {
      ok: true,
      windowDays,
      rows: rows.map((r) => ({
        ts: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
        rules: Array.isArray(r.rules) ? (r.rules as RuleNoiseRow["rules"]) : [],
      })),
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[scan-telemetry] readRuleNoiseRows failed:", (err as Error)?.message);
    return { ok: false, reason: loggedFailure("scan-telemetry", err, "read-failed"), windowDays };
  }
}
