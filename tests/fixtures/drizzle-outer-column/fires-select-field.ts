import { sql } from 'drizzle-orm';
import { emails } from './schema';
export function threadRows(db: any) {
  return db
    .select({
      id: emails.id,
      threadLength: sql<number>`(SELECT count(*) FROM emails e2 WHERE e2.in_reply_to = ${emails.messageId} OR e2.id = ${emails.id})`,
    })
    .from(emails);
}
