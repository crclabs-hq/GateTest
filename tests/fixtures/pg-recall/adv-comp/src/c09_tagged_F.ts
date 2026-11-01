import postgres from "postgres";
const sql = postgres();
export async function provision(role: string, db: string) {
  await sql`CREATE ROLE ${sql(role)} LOGIN`;
  await sql`GRANT ${sql(role)} TO CURRENT_USER`;
  try {
    await sql`CREATE SCHEMA ${sql(db)} AUTHORIZATION ${sql(role)}`;
  } catch (e) {
    await sql`DROP ROLE IF EXISTS ${sql(role)}`;
    throw e;
  }
}
