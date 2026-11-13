export async function provision(client: any, db: string, roles: string[]) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  for (const r of roles) {
    await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${r}`);
  }
}
