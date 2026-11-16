export async function provisionTenant(client: any, role: string) {
  await client.query(`CREATE ROLE ${role} LOGIN`);
  await loadQuota(role);
  try {
    await seed(role);
  } catch (err) {
    await cleanupTenant(client, role);
    throw err;
  }
}
async function cleanupTenant(client: any, role: string) {
  await removeEverything(client, role);
}
async function removeEverything(client: any, role: string) {
  await dropTenantArtifacts(client, role);
}
async function dropTenantArtifacts(client: any, role: string) {
  await client.query(`DROP ROLE IF EXISTS ${role}`);
}
