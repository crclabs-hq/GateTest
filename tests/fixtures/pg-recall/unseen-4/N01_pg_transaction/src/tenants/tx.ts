import { Pool } from 'pg';
const pool = new Pool();

export async function provision(role: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    await client.query(`CREATE SCHEMA ${role} AUTHORIZATION ${role}`);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
