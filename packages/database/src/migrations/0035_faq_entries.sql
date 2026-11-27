CREATE TABLE faq_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  category varchar(80) NOT NULL,
  question varchar(240) NOT NULL,
  answer text NOT NULL,
  keywords text NOT NULL DEFAULT '',
  search_text text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX faq_entries_property_question_idx ON faq_entries(property_id, question);
