import { readFile } from 'node:fs/promises';
import { pool } from '../db';

export async function applyBootstrap() {
  const ddl = await readFile(new URL('./bootstrap.sql', import.meta.url), 'utf8');
  await pool.query(ddl); // @expect pg-sql-file-unchecked
}
