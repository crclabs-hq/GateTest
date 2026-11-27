import { sql } from 'drizzle-orm';
import { accounts, folders } from './schema';
export const q = (db: any) =>
  db.select({ n: sql<number>`(SELECT count(*) FROM ${folders} WHERE ${folders.folderKey} = ${accounts.name})` }).from(accounts);
