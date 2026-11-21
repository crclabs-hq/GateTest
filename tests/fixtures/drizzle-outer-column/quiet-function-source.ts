import { sql } from 'drizzle-orm';
import { emails } from './schema';
export const q = (db: any) =>
  db.select({
    firstTo: sql<string>`(SELECT el->>'x' FROM jsonb_array_elements(${emails.inReplyTo}::jsonb) AS el LIMIT 1 WHERE el->>'k' = ${emails.messageId})`,
  }).from(emails);
