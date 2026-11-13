import { Pool } from 'pg';
const pool = new Pool();

export async function role(r: string) {
  await pool.query(`CREATE ROLE s_${r}`);
  const label = `role-${r}`.toUpperCase();
  console.log(label);
  try {
    await pool.query(`GRANT app TO s_${r}`);
  } catch (e) {
    await pool.query(`DROP ROLE IF EXISTS s_${r}`);
    throw e;
  }
}
