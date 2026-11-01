export async function createTenantDb(client: any, id: string) {
  await client.query(`CREATE DATABASE "tenant_${id}"`);
  await client.query(`REVOKE ALL ON DATABASE "tenant_${id}" FROM PUBLIC`);
}
