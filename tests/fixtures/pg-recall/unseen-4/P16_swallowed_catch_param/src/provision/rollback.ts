import { pool } from '../db';

export async function createIsolatedRole(role: string) {
  try {
    await pool.query(`CREATE ROLE ${role} NOLOGIN`);
    await pool.query(`GRANT isolated TO ${role}`);
  } catch (err) {
    await pool.query(`DROP ROLE IF EXISTS ${role}`).catch((_e) => {}); // @expect compensation-swallowed
    throw err;
  }
}
