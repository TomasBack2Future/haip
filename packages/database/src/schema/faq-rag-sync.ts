import { jsonb, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { properties } from './property.js';

export const faqRagSync = pgTable('faq_rag_sync', {
  propertyId: uuid('property_id').notNull().references(() => properties.id, { onDelete: 'cascade' }),
  kbId: text('kb_id').notNull(),
  state: jsonb('state').notNull().default({}),
}, (table) => ({ pk: primaryKey({ columns: [table.propertyId, table.kbId] }) }));
