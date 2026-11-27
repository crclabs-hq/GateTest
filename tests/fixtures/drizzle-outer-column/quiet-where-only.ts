import { sql } from 'drizzle-orm';
import { accounts, emails } from './schema';
export const q = (db: any) =>
  db.select({ id: accounts.id }).from(accounts)
    .where(sql`NOT EXISTS (SELECT 1 FROM emails e WHERE e.account_id = ${accounts.id})`)
    .orderBy(sql`(SELECT count(*) FROM emails e WHERE e.account_id = ${accounts.id})`);
