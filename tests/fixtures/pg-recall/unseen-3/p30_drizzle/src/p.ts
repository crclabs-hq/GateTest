import { sql } from 'drizzle-orm';
export async function createTenantDb(db: any, name: string) {
  await db.execute(sql`CREATE DATABASE ${sql.identifier(name)}`);
}
