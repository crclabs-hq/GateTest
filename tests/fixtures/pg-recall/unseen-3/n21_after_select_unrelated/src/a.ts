export async function provision(client: any, db: string, other: string) {
  try {
    await client.query(`CREATE DATABASE ${db}`);
  } catch (e) {
    await client.query(`DROP DATABASE IF EXISTS ${db}`);
    throw e;
  }
  await client.query(`ALTER ROLE ${other} SET search_path = app`);
}
