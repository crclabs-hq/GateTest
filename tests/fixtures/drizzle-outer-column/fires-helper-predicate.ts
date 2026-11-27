import { sql } from 'drizzle-orm';
import { emails, deliveryResults } from './schema';
export function outboundRowPredicate() {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${deliveryResults} WHERE ${deliveryResults.emailId} = ${emails.id})`;
}
export function inbox(db: any) {
  return db.select({ id: emails.id, outbound: outboundRowPredicate() }).from(emails);
}
