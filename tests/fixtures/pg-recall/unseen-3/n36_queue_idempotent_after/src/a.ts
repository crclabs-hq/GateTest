// queue job handler: retried by the queue until it succeeds; every step is idempotent
export async function provisionJob(client: any, db: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    if (!String(e).includes('already exists')) {
      await client.query(`DROP DATABASE IF EXISTS ${db}`);
      throw e;
    }
  }
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
}
