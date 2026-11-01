import { Pool } from 'pg';
import { EventEmitter } from 'events';
const pool = new Pool();
const bus = new EventEmitter();

export async function listenRole(r: string) {
  await pool.query(`CREATE ROLE lsn_${r}`);
  bus.on('ping', async () => await pool.query('SELECT 1'));
  process.once('SIGTERM', async function () {
    await pool.end();
  });
  try {
    await pool.query(`GRANT app TO lsn_${r}`);
  } catch (e) {
    await pool.query(`DROP ROLE IF EXISTS lsn_${r}`);
    throw e;
  }
}
