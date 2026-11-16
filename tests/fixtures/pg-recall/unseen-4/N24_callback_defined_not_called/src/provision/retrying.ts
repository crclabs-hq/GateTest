import type { PoolClient } from 'pg';

export async function provisionWithRetry(client: PoolClient, role: string) {
  await client.query(`CREATE ROLE ${role} NOLOGIN`);
  const backoff = async (ms: number) => {
    await new Promise((r) => setTimeout(r, ms));
  };
  process.once('SIGTERM', async () => {
    await client.query('SELECT 1');
  });
  try {
    await client.query(`GRANT base TO ${role}`);
  } catch (e) {
    await client.query(`DROP ROLE IF EXISTS ${role}`);
    await backoff(100);
    throw e;
  }
}
