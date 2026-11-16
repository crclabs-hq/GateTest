import postgres from 'postgres';
const sql = postgres();
export async function provision(role: string) {
  await sql`CREATE ROLE ${sql(role)} LOGIN`;
  await audit(role);
  try {
    await sql`GRANT app TO ${sql(role)}`;
  } catch (e) {
    await sql`DROP ROLE ${sql(role)}`;
    throw e;
  }
}
