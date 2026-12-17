# Hotel voice access

A property contact grant and a nonempty X-Harness-Session-ID are required. Use the same call ID across requests. Contact resolution is scoped to one active reservation. It supplies a first-name hint and an opaque selection only. A suffix can disambiguate a phone. Neither identifier grants access. Do not read the selection, phone, destination, code or proof aloud.

## Release

1. Apply the tracked PostgreSQL migration 0042 before loading the new API. Keep one migration history per database. The migration supports the existing normalized US phone function and booking contact column as well as a fresh schema.
2. Provision the existing receipt provider secret and a separate random HOTEL_OTP_KEY of at least 32 characters via the secret manager. Share the same key across replicas. Key rotation invalidates unverified codes. Disable body capture on the access routes, including proxies and error tracing.
3. Install the updated hotel and phone skills with their digest-specific execution grants and the Agent inbound phone option. The hotel binding must use HTTPS and forward the session and Idempotency-Key headers. Cut over the API and skill together after draining old voice sessions. Old session-based lookup and mutation requests cannot authorize themselves with a phone and suffix.
4. Backfill only from an authorized order-specific source if needed. Previous receipt audit hashes cannot recover a destination. A generic guest profile, a spoken alternative address and an unaccepted submission do not bind an email. Offer desk assistance when no usable binding exists.

## API

Use POST under the existing hotel base and reservations/access path.

| Method suffix | Inputs | Result |
| --- | --- | --- |
| identify | phone, optional confirmation_suffix | eligible, no_email, unavailable or unresolved |
| send | same selector, selection, request_id | Send to the order address only on consent. A successful submission yields challenge_id. |
| verify | challenge_id, four digits as a string | Return the reservation on verified. Never use a spoken code. |
| read | challenge_id | Recheck this call, hotel, contact and active reservation. |
| confirmation | challenge_id, operation | Send at most one updated confirmation to the same address after a separate decision. |

Only an accepted original @agora.io receipt binds the address. The service stores a keyed verifier for five minutes. It locks after three failed attempts and allows at most three sends per reservation per fifteen minutes, at least one minute apart. A valid proof lasts ten minutes. Voice PATCH and cancel carry challenge_id alongside the existing fields and require separate transaction consent in the hotel skill. A committed change binds its Idempotency-Key and reservation snapshot for the optional follow-up. An ambiguous mail result never triggers a second automatic send.

For isolated integration tests set VOICE_TEST_PG_SOCKET to a disposable PostgreSQL Unix socket directory, port 54821 and database voice_test. Run the hotel-access.postgres.spec.ts suite in apps/api. Tests use a unique temporary schema and a fake mail service.
