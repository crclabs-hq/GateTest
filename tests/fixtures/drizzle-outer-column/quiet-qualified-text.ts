import { sql } from 'drizzle-orm';
import { accounts, emails } from './schema';
export const q = (db: any) =>
  db.select({ n: sql<number>`(SELECT count(*) FROM emails e WHERE e.account_id = ${sql.raw('"accounts"."id"')})` }).from(accounts);
