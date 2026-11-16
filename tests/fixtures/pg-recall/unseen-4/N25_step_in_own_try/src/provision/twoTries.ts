import type { PoolClient } from 'pg';

export async function createDb(client: PoolClient, db: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  try {
    await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
}
