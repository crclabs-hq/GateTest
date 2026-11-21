import { pgTable, uuid, text, integer } from 'drizzle-orm/pg-core';
import { sqliteTable, integer as sint, text as stext } from 'drizzle-orm/sqlite-core';

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey(),
  name: text('name'),
});
export const emails = pgTable('emails', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id'),
  messageId: text('message_id'),
  inReplyTo: text('in_reply_to'),
});
export const deliveryResults = pgTable('delivery_results', {
  id: uuid('id').primaryKey(),
  emailId: uuid('email_id'),
});
export const folders = pgTable('folders', {
  folderKey: text('folder_key').primaryKey(),
});
export const boards = sqliteTable('boards', { id: sint('id').primaryKey(), title: stext('title') });
export const cards = sqliteTable('cards', { id: sint('id').primaryKey(), boardId: sint('board_id') });
