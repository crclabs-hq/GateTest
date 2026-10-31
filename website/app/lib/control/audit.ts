/**
 * The control audit log (ADR-008 section 2.1): an HMAC-SHA256 hash chain keyed
 * by CONTROL_AUDIT_KEY, append-only (a DB trigger refuses UPDATE and DELETE).
 *
 * The key lives outside the database, so a DB writer who rewrites rows cannot
 * recompute the chain. With no key, nothing is written and nothing verifies:
 * the answer is `not_checked`, never a pass (Doctrine #1).
 *
 * seq is the primary key and prev_hash is unique, so two writers racing for
 * the same position cannot both land: one batch fails whole and retries.
 */

import crypto from "crypto";
import {
  errMessage, notChecked, ok, empty, sha256Hex, stableStringify,
  type AuditEntry, type Query, type ReadResult, type Role, type Row, type Sql,
} from "./contracts";

export const GENESIS_HASH = "0".repeat(64);
const PAGE = 500;

export interface Head { seq: number; hash: string }
export interface VerifyData { checked: number; broken?: { seq: number; reason: string } }

/** The audit key, or null when unset or too short to be a key. */
export function auditKey(env: Record<string, string | undefined> = process.env): string | null {
  const k = env.CONTROL_AUDIT_KEY || "";
  return k.length >= 16 ? k : null;
}

interface ChainFields extends AuditEntry { seq: number; prevHash: string }

/** HMAC over every field of the row, canonically serialised. */
export function chainHash(key: string, f: ChainFields): string {
  const body = stableStringify([
    f.seq, f.at, f.actor, f.role, f.ip, f.ua, f.action, f.inputSha256, f.before, f.after, f.prevHash,
  ]);
  return crypto.createHmac("sha256", key).update(body).digest("hex");
}

export async function readHead(sql: Sql): Promise<ReadResult<Head>> {
  try {
    const rows = await sql`SELECT seq, entry_hash FROM control_audit ORDER BY seq DESC LIMIT 1`;
    if (rows.length === 0) return empty("no audit rows yet");
    return ok({ seq: Number(rows[0].seq), hash: String(rows[0].entry_hash) });
  } catch (err) {
    return notChecked(`audit head unreadable: ${errMessage(err)}`);
  }
}

/** The INSERT for the next chain position, as a lazy query to run in the same batch as the effect. */
export function insertQuery(sql: Sql, key: string, head: Head | null, entry: AuditEntry): Query {
  const seq = (head ? head.seq : 0) + 1;
  const prevHash = head ? head.hash : GENESIS_HASH;
  const hash = chainHash(key, { ...entry, seq, prevHash });
  return sql`INSERT INTO control_audit
    (seq, at, actor, role, ip, ua, action, input_sha256, before_state, after_state, prev_hash, entry_hash)
    VALUES (${seq}, ${entry.at}, ${entry.actor}, ${entry.role}, ${entry.ip}, ${entry.ua}, ${entry.action},
      ${entry.inputSha256}, ${stableStringify(entry.before)}::jsonb, ${stableStringify(entry.after)}::jsonb,
      ${prevHash}, ${hash})`;
}

/** Append one entry on its own. Retries a lost race for the position; refuses without a key. */
export async function append(
  sql: Sql,
  entry: AuditEntry,
  env: Record<string, string | undefined> = process.env,
): Promise<ReadResult<{ seq: number }>> {
  const key = auditKey(env);
  if (!key) return notChecked("CONTROL_AUDIT_KEY is not set: audit writes refused");
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await readHead(sql);
    if (head.state === "not_checked") return notChecked(head.reason || "audit head unreadable");
    try {
      await insertQuery(sql, key, head.data ?? null, entry);
      return ok({ seq: (head.data ? head.data.seq : 0) + 1 });
    } catch (err) {
      last = errMessage(err);
    }
  }
  return notChecked(`audit write failed: ${last}`);
}

function rowEntry(r: Row): ChainFields {
  return {
    seq: Number(r.seq), at: String(r.at), actor: String(r.actor), role: r.role as Role, ip: String(r.ip),
    ua: String(r.ua), action: String(r.action), inputSha256: String(r.input_sha256),
    before: r.before_state, after: r.after_state, prevHash: String(r.prev_hash),
  };
}

/** Why a row breaks the chain given the hash and seq expected before it, or null when it holds. */
function breakReason(key: string, r: Row, expectSeq: number | null, expectPrev: string | null): string | null {
  const f = rowEntry(r);
  if (expectSeq !== null && f.seq !== expectSeq) return `seq gap: expected ${expectSeq}`;
  if (expectPrev !== null && f.prevHash !== expectPrev) return "prev_hash does not match the row before";
  const a = Buffer.from(chainHash(key, f));
  const b = Buffer.from(String(r.entry_hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? null : "entry_hash does not match the row's contents";
}

/** Verify the chain over [from, to] (inclusive seq; default all). Returns the FIRST broken row. */
export async function verify(
  sql: Sql,
  range: { from?: number; to?: number } = {},
  env: Record<string, string | undefined> = process.env,
): Promise<ReadResult<VerifyData>> {
  const key = auditKey(env);
  if (!key) return notChecked("CONTROL_AUDIT_KEY is not set: the chain cannot be verified");
  try {
    let cursor = (range.from ?? 1) - 1;
    const to = range.to ?? Number.MAX_SAFE_INTEGER;
    let prev: string | null = cursor === 0 ? GENESIS_HASH : null;
    let checked = 0;
    for (;;) {
      const rows = await sql`SELECT * FROM control_audit WHERE seq > ${cursor} AND seq <= ${to} ORDER BY seq ASC LIMIT ${PAGE}`;
      for (const r of rows) {
        const why = breakReason(key, r, cursor + 1, prev);
        if (why) return ok({ checked, broken: { seq: Number(r.seq), reason: why } });
        prev = String(r.entry_hash);
        cursor = Number(r.seq);
        checked++;
      }
      if (rows.length < PAGE) break;
    }
    return checked === 0 ? empty("no audit rows in range") : ok({ checked });
  } catch (err) {
    return notChecked(`audit unreadable: ${errMessage(err)}`);
  }
}

/** The head hash, to be committed daily to docs/audit-anchors/YYYY-MM-DD (the job itself is a later stage). */
export async function anchorHead(
  sql: Sql,
  env: Record<string, string | undefined> = process.env,
): Promise<ReadResult<{ seq: number; hash: string; digest: string }>> {
  if (!auditKey(env)) return notChecked("CONTROL_AUDIT_KEY is not set: no anchor");
  const head = await readHead(sql);
  if (head.state !== "ok" || !head.data) return head as ReadResult<never>;
  return ok({ ...head.data, digest: sha256Hex(`${head.data.seq}:${head.data.hash}`) });
}
