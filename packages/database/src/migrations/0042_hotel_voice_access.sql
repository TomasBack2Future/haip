-- A fresh schema may not have the existing Connect phone normalizer.
DO $migration$
BEGIN
  IF to_regprocedure('haip_us_phone(text)') IS NULL THEN
    EXECUTE $function$
      CREATE FUNCTION haip_us_phone(value text) RETURNS text
      LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $body$
        WITH phone AS (SELECT btrim(value) AS raw, regexp_replace(value,'[^0-9]','','g') AS digits)
        SELECT CASE WHEN raw ~ '^[+]?[0-9 ().-]+$' AND digits ~ '^1?[2-9][0-9]{2}[2-9][0-9]{6}$'
          AND (left(raw,1) <> '+' OR digits ~ '^1[0-9]{10}$')
          THEN '+1' || right(digits,10) END FROM phone
      $body$;
    $function$;
  END IF;
END
$migration$;
-- Existing deployments may already have the contact column from the phone service.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS contact_phone text;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS voice_receipt_email varchar(255);
CREATE INDEX IF NOT EXISTS bookings_voice_phone ON bookings(property_id,haip_us_phone(contact_phone));
CREATE TABLE IF NOT EXISTS hotel_voice_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES properties(id),
  reservation_id uuid NOT NULL REFERENCES reservations(id),
  session_hash text NOT NULL,
  contact_hash text NOT NULL,
  request_hash text NOT NULL,
  verifier text,
  attempts integer NOT NULL DEFAULT 0,
  state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  change_operation text,
  change_snapshot text,
  mail_status text,
  UNIQUE(property_id,session_hash,request_hash)
);
CREATE INDEX IF NOT EXISTS hotel_voice_access_window ON hotel_voice_access(property_id,reservation_id,created_at);
