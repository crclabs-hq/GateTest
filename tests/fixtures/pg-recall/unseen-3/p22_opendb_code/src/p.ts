export async function createTenantDb(client: any, name: string) {
  await client.query(`CREATE DATABASE ${client.escapeIdentifier(name)}`);
}
