import { sql, type Kysely } from 'kysely';
import type { DB } from './schema';

export async function addSchema(db: Kysely<DB>, name: string) {
  await db.transaction().execute(async (trx) => {
    await sql`CREATE SCHEMA ${sql.id(name)}`.execute(trx);
    await trx.insertInto('schemas').values({ name }).execute();
  });
}
