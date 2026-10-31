async function dropEverything(client: any, name: string) {
  await client.query(`DROP ROLE IF EXISTS ${name}`);
}
async function cleanupTenant(client: any, name: string) {
  await dropEverything(client, name);
}
export async function provision(client: any, name: string) {
  await client.query(`CREATE ROLE ${name} LOGIN`);
  await client.query(`GRANT reader TO ${name}`);
  try {
    await client.query(`CREATE SCHEMA s_${name} AUTHORIZATION ${name}`);
  } catch (e) {
    await cleanupTenant(client, name);
    throw e;
  }
}
