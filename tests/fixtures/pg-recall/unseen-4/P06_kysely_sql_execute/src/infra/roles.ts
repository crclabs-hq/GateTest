import { sql, type Kysely } from 'kysely';
import type { DB } from './schema';

export async function addReadonlyRole(db: Kysely<DB>, role: string) {
  await sql`CREATE ROLE ${sql.id(role)} NOLOGIN`.execute(db); // @expect compensation-between
  await db.insertInto('audit_log').values({ action: 'role.create', subject: role }).execute();
  try {
    await sql`GRANT USAGE ON SCHEMA reporting TO ${sql.id(role)}`.execute(db);
  } catch (e) {
    await sql`DROP ROLE ${sql.id(role)}`.execute(db);
    throw e;
  }
}
