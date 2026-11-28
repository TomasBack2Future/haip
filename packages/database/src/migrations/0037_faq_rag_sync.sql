CREATE TABLE faq_rag_sync (
  property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  kb_id text NOT NULL,
  state jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (property_id, kb_id)
);
