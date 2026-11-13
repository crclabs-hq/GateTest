import { Pool } from 'pg';
const pool = new Pool();

export async function warmRole(r: string) {
  await pool.query(`CREATE ROLE warm_${r}`);
  setTimeout(async () => {
    await pool.query('SELECT 1');
  }, 1000);
  try {
    await pool.query(`GRANT app TO warm_${r}`);
  } catch (e) {
    await pool.query(`DROP ROLE IF EXISTS warm_${r}`);
    throw e;
  }
}
