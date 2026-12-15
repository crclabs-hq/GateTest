/** Community query settings action (ADR-038 §6 & §9, GT-C.41): `community.query-edit`. */
import { defineAction, empty, expectRows, isRecord, logFailure, notChecked, ok, type Validated } from "../contracts";
import {
  COMMUNITY_KINDS, COMMUNITY_PURPOSES, SUPPORTED_SOURCES,
  type CommunityPurpose, type CommunityQueryKind,
} from "../read/threat-intel-community";

const OPS = ["upsert", "toggle", "delete"] as const;
type QueryEditOp = (typeof OPS)[number];
type QueryEditInput =
  | { op: "upsert"; source: string; kind: CommunityQueryKind; query: string; purpose: CommunityPurpose; enabled: boolean }
  | { op: "toggle"; id: number; enabled: boolean }
  | { op: "delete"; id: number };
type QuerySnap = { id: number | null; source?: string; kind?: string; query?: string; purpose?: string; enabled?: boolean };

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isSource = (v: unknown): v is string => typeof v === "string" && (SUPPORTED_SOURCES as readonly string[]).includes(v);
const isKind = (v: unknown): v is CommunityQueryKind => typeof v === "string" && (COMMUNITY_KINDS as readonly string[]).includes(v);
const isPurpose = (v: unknown): v is CommunityPurpose => typeof v === "string" && (COMMUNITY_PURPOSES as readonly string[]).includes(v);

function validateQueryEdit(raw: unknown): Validated<QueryEditInput> {
  if (!isRecord(raw) || typeof raw.op !== "string" || !(OPS as readonly string[]).includes(raw.op)) {
    return { ok: false, reason: `op must be one of ${OPS.join(", ")}` };
  }
  const op = raw.op as QueryEditOp;
  if (op === "toggle") {
    if (!posInt(raw.id) || typeof raw.enabled !== "boolean") return { ok: false, reason: "toggle requires id and boolean enabled" };
    return { ok: true, value: { op, id: raw.id, enabled: raw.enabled } };
  }
  if (op === "delete") {
    if (!posInt(raw.id)) return { ok: false, reason: "delete requires positive integer id" };
    return { ok: true, value: { op, id: raw.id } };
  }
  const source = typeof raw.source === "string" ? raw.source.trim().toLowerCase() : "";
  if (!isSource(source)) return { ok: false, reason: `source must be one of ${SUPPORTED_SOURCES.join(", ")}` };
  const kind = raw.kind === undefined ? "search" : raw.kind;
  if (!isKind(kind)) return { ok: false, reason: `kind must be one of ${COMMUNITY_KINDS.join(", ")}` };
  const purpose = raw.purpose === undefined ? "mention" : raw.purpose;
  if (!isPurpose(purpose)) return { ok: false, reason: `purpose must be one of ${COMMUNITY_PURPOSES.join(", ")}` };
  const query = typeof raw.query === "string" ? raw.query.trim() : "";
  if (!query || query.length > 120 || /[\u0000-\u001f\u007f]/.test(query)) {
    return { ok: false, reason: "query must be 1 to 120 printable characters" };
  }
  if (kind === "thread-watch" && !/^\d{1,16}$/.test(query)) {
    return { ok: false, reason: "thread-watch query must be a numeric story id" };
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== "boolean") return { ok: false, reason: "enabled must be a boolean" };
  return { ok: true, value: { op: "upsert", source, kind, query, purpose, enabled } };
}

export const communityQueryEdit = defineAction<QueryEditInput, QuerySnap>({
  name: "community.query-edit", rowExpectation: "checked", role: "operator", stepUp: false, effects: [],
  validate: validateQueryEdit,
  async load(sql, input) {
    try {
      if (input.op === "upsert") {
        const rows = await sql`
          SELECT id, source, kind, query, purpose, enabled FROM community_queries
          WHERE source = ${input.source} AND kind = ${input.kind} AND query = ${input.query} AND purpose = ${input.purpose}
          LIMIT 1
        `;
        const r = rows[0];
        return ok(r ? {
          id: Number(r.id), source: String(r.source), kind: String(r.kind),
          query: String(r.query), purpose: String(r.purpose), enabled: Boolean(r.enabled),
        } : { id: null, source: input.source, kind: input.kind, query: input.query, purpose: input.purpose });
      }
      const rows = await sql`
        SELECT id, source, kind, query, purpose, enabled FROM community_queries WHERE id = ${input.id} LIMIT 1
      `;
      const r = rows[0];
      if (!r) return empty("community query not found");
      return ok({
        id: Number(r.id), source: String(r.source), kind: String(r.kind),
        query: String(r.query), purpose: String(r.purpose), enabled: Boolean(r.enabled),
      });
    } catch (err) { return notChecked(logFailure("community_query_edit_unreadable", err)); }
  },
  blastRadius: (i) =>
    i.op === "upsert"
      ? `upserts ${i.source} ${i.kind} query (${i.purpose}) in community_queries; never fetches or posts in request`
      : `${i.op}s community_queries row ${i.id}; audited`,
  apply(sql, input, before, actor) {
    if (input.op === "upsert") {
      const q = expectRows(sql, { exactly: 1 })`
        INSERT INTO community_queries (source, kind, query, purpose, enabled, updated_by, updated_at)
        VALUES (${input.source}, ${input.kind}, ${input.query}, ${input.purpose}, ${input.enabled}, ${actor.login}, NOW())
        ON CONFLICT (source, kind, query, purpose) DO UPDATE
        SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()
      `;
      return { queries: [q], after: { ...input, updatedBy: actor.login } };
    }
    if (input.op === "toggle") {
      const q = expectRows(sql, { exactly: 1 })`
        UPDATE community_queries SET enabled = ${input.enabled}, updated_by = ${actor.login}, updated_at = NOW()
        WHERE id = ${input.id} AND enabled = ${Boolean(before.enabled)}
      `;
      return { queries: [q], after: { id: input.id, enabled: input.enabled, updatedBy: actor.login } };
    }
    const q = expectRows(sql, { exactly: 1 })`DELETE FROM community_queries WHERE id = ${input.id}`;
    return { queries: [q], after: { deletedId: input.id, previous: before.query ?? null } };
  },
  describe: (i) => (i.op === "upsert" ? `upsert ${i.purpose} query ${i.source}:${i.kind}:${i.query}` : `${i.op} community query ${i.id}`),
});
