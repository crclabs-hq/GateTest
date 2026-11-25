import { sql } from 'drizzle-orm';
import { accounts } from './schema';
export const q = (db: any) =>
  db.select({ n: sql<number>`(SELECT count(*) FROM legacy_rows l WHERE l.owner = ${accounts.id})` }).from(accounts);
