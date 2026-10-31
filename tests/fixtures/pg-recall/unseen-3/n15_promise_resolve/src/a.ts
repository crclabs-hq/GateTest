export async function provision(client: any, role: string) {
  await client.query(`CREATE ROLE ${role} LOGIN`);
  await Promise.resolve();
  try {
    await client.query(`GRANT app TO ${role}`);
  } catch (e) {
    await client.query(`DROP ROLE IF EXISTS ${role}`);
    throw e;
  }
}
