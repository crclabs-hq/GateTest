import { sql } from 'drizzle-orm';
import { db } from './drizzle';

export async function createCustomerDb(dbName: string) {
  try {
    await db.execute(sql.raw(`CREATE DATABASE "${dbName}"`));
    await db.execute(sql.raw(`REVOKE ALL ON DATABASE "${dbName}" FROM PUBLIC`));
  } catch (e) {
    await db.execute(sql.raw(`DROP DATABASE IF EXISTS "${dbName}"`));
    throw e;
  }
}
