import { sql } from 'drizzle-orm';
import { accounts, emails } from './schema';
function buildSelectColumns() {
  return {
    id: accounts.id,
    n: sql<number>`(SELECT count(*) FROM emails e WHERE e.account_id = ${accounts.id})`,
  };
}
export const run = (db: any) => {
  const cols = buildSelectColumns();
  return db.select(cols).from(accounts);
};
