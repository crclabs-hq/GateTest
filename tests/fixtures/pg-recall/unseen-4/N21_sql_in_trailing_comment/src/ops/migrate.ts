import { pool } from '../db';

export async function applyStatement(stmt: string) {
  await pool.query(stmt); // ops issue "CREATE DATABASE tenant_x" by hand, never here
}
