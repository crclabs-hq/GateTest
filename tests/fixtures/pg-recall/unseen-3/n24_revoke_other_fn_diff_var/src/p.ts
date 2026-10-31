export async function onboard(client: any, tenantDb: string) {
  await createTenantDb(client, tenantDb);
  await lockDown(client, tenantDb);
}
async function createTenantDb(client: any, dbName: string) {
  await client.query(`CREATE DATABASE ${client.escapeIdentifier(dbName)}`);
}
async function lockDown(client: any, target: string) {
  await client.query(`REVOKE ALL ON DATABASE ${client.escapeIdentifier(target)} FROM PUBLIC`);
}
