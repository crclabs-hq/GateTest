import { Pool, PoolClient } from 'pg';
const pool = new Pool();
async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { return await fn(c); } finally { c.release(); }
}

export async function makeWorkspace(ws: string) {
  await withClient(async (c) => {
    await c.query(`CREATE ROLE ws_${ws} NOLOGIN`);
    await c.query('SELECT now()');
    try {
      await c.query(`GRANT USAGE ON SCHEMA public TO ws_${ws}`);
    } catch (e) {
      await c.query(`DROP ROLE IF EXISTS ws_${ws}`);
      throw e;
    }
  });
}
