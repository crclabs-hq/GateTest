import { pool } from '../db';
export async function hardenAnalytics(name: string) {
  await pool.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
}
