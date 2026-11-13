export async function mk(sql: any, db: string) {
  await sql`CREATE DATABASE ${sql(db)}`;
}
