import type { PoolClient } from 'pg';

export async function makeDatabase(client: PoolClient, db: string, owner: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
    await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  await client.query(`ALTER DATABASE ${db} OWNER TO ${owner}`); // @expect compensation-after
}
