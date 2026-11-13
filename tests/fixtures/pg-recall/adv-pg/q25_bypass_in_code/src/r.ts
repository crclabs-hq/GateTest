export async function fix(client: any) {
  await client.query(`ALTER ROLE backup BYPASSRLS`);
}
