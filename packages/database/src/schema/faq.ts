import { index, integer, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { properties } from './property.js';

export const faqEntries = pgTable('faq_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  propertyId: uuid('property_id').notNull().references(() => properties.id, { onDelete: 'cascade' }),
  category: varchar('category', { length: 80 }).notNull(),
  question: varchar('question', { length: 240 }).notNull(),
  answer: text('answer').notNull(),
  keywords: text('keywords').notNull().default(''),
  searchText: text('search_text').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  propertyQuestion: index('faq_entries_property_question_idx').on(table.propertyId, table.question),
}));
