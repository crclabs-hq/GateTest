export async function provision(client: any, db: string, owner: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  try {
    await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${owner}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
}
