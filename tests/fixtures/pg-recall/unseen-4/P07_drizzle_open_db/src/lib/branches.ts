import { sql } from 'drizzle-orm';
import { db } from './drizzle';

export async function createPreviewBranch(branch: string) {
  const name = `preview_${branch}`;
  await db.execute(sql.raw(`CREATE DATABASE "${name}"`)); // @expect pg-open-connect
  return name;
}
