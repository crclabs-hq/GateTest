export async function provision(client: any, role: string) {
  try {
    await client.query(`CREATE ROLE ${role} LOGIN`);
    await client.query(`GRANT app TO ${role}`);
  } catch (e) {
    await client.query(`DROP ROLE IF EXISTS ${role}`);
    throw e;
  }
}
