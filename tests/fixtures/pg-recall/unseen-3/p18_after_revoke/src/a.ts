export async function provision(client: any, db: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
}
