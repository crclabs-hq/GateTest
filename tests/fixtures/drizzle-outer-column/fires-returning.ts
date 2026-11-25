import { sql } from 'drizzle-orm';
import { accounts, emails } from './schema';
export const del = (db: any) =>
  db.delete(accounts).returning({ n: sql`(SELECT count(*) FROM ${emails} WHERE ${emails.accountId} = ${accounts.id})` });
