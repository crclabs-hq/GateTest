export async function provision(client: any, name: string) {
  await client.query("BEGIN");
  try {
    await client.query(`CREATE ROLE ${name} LOGIN`);
    await client.query(`GRANT reader TO ${name}`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}
