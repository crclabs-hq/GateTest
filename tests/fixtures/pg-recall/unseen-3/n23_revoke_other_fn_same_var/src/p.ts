export async function onboard(client: any, name: string) {
  await createTenantDb(client, name);
  await lockDown(client, name);
}
async function createTenantDb(client: any, name: string) {
  await client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
}
async function lockDown(client: any, name: string) {
  await client.query(`REVOKE ALL ON DATABASE ${client.escapeIdentifier(name)} FROM PUBLIC`);
}
