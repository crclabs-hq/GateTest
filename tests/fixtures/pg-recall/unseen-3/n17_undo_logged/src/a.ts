export async function provision(client: any, db: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
    await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`).catch((e2: Error) => recordOrphan(db, e2));
    throw e;
  }
}
