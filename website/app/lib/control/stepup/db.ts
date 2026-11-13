/**
 * The one query door for the step-up module (Mission Control S0, ADR-008 2.4).
 *
 * Every statement is parameterised text. A thrown error here means "the
 * database could not answer"; every caller in this directory turns that into a
 * refusal (fail closed), never into an allow.
 */

import { getDb } from "../../db";

export type Row = Record<string, unknown>;

type Queryable = { query: (text: string, params: unknown[]) => Promise<Row[] | { rows: Row[] }> };

export async function q(text: string, params: unknown[] = []): Promise<Row[]> {
  const sql = getDb() as unknown as Queryable;
  const res = await sql.query(text, params);
  return Array.isArray(res) ? res : res.rows;
}
