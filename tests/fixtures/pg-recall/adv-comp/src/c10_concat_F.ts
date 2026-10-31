export async function provision(client: any, role: string) {
  await client.query('CREATE ROLE ' + role + ' LOGIN');
  await client.query('GRANT reader TO ' + role);
  try {
    await client.query('CREATE SCHEMA s AUTHORIZATION ' + role);
  } catch (e) {
    await client.query('DROP ROLE IF EXISTS ' + role);
    throw e;
  }
}
