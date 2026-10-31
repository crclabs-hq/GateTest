export async function createTenantDb(client: any, id: string) {
  await client.query(`CREATE DATABASE "tenant_${id}"`);
}
