import { sql } from 'drizzle-orm';
import { boards, cards } from './schema';
export const q = (db: any) =>
  db.select({ n: sql<number>`(SELECT count(*) FROM cards c WHERE c.id = ${boards.id})` })
    .from(boards)
    .innerJoin(cards, sql`${cards.boardId} = ${boards.id}`);
