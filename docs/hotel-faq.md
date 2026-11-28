# Hotel FAQ

Employees manage each hotel's FAQ from **Hotel FAQ** in the HAIP dashboard.
The editor uses the active property and the regular HAIP operations
permissions. The category, question, answer, and optional search keywords are
stored in PostgreSQL. Use English and Spanish synonyms in the keywords for
questions visitors may phrase differently. Staff can edit an announcement when
the situation changes.

## Agent API

The ten_env dashboard is mounted at `https://rong.agoralab.co/hotel/`. A
property-scoped HAIP Connect key authorizes both read calls below. Keep the key
in the DSH runtime credential store.

| Method and path relative to the dashboard | JSON request | Result |
| --- | --- | --- |
| `POST api/v1/connect/faq/search` | `{"query":"Is the swimming pool open today?"}` | Up to three matching entries and their exact answer evidence. Empty matches and evidence mean the FAQ did not provide an answer. |
| `POST api/v1/connect/search` | `{"checkIn":"2026-12-04","checkOut":"2026-12-06","rooms":1,"adults":2,"children":0}` | Room types, available inventory, and rates for the requested stay. |

The agent uses the key's property scope. Check `maxOccupancy` against the
party size. A rate's `totalAmount` and `currencyCode` describe the stay price.
The search response provides no booking receipt.

Staff CRUD is at `api/v1/faq`, using HAIP's normal OIDC roles. Reads use
`ops.read` and mutations use `ops.manage`. Use the version returned by
the list to update or delete. Each successful mutation has an HAIP audit entry.

## RAG Service integration

The optional ten_env Compose overlay `deploy/ten-env/faq-rag.yaml` binds one
HAIP property to one MinerU knowledge base. The API periodically compares a
snapshot of published HAIP FAQs with the last synchronized digest. Each FAQ
becomes a stable chunk in the property's managed document, including its
question, answer, category, synonyms and HAIP revision. The sync worker waits
for the durable RAG build to become ready before publishing. Removing the last
FAQ removes the managed document in the next snapshot. Other documents in the
KB can have their own publishing process. If that process already has an open
draft, finish publishing it before the HAIP worker can start another one.

The Connect FAQ tool searches the managed document through RAG Service and
loads current answers from PostgreSQL. If the results refer to stale or deleted
HAIP revisions, or RAG returns no results or is temporarily unavailable, it uses
the local property FAQ search. The Connect request and response shapes stay the
same for existing agents.

Set `FAQ_RAG_BASE_URL`, `FAQ_RAG_PROJECT_ID`, `FAQ_RAG_KB_ID`, and
`FAQ_RAG_PROPERTY_ID` in the private deployment configuration. Place the
project-scoped RAG key in `${HOTEL_STATE_DIR}/faq-rag-api-key` with mode 0600.
Include `-f deploy/ten-env/faq-rag.yaml` with the base Compose file.
When multiple independent HAIP deployments use the same KB, set
`FAQ_RAG_DOCUMENT_ID` on each additional deployment to give its FAQ document a
distinct identity. Set `FAQ_RAG_PEER_DOCUMENT_ID` to the other deployment's
document on each side when two deployments share this KB. Connect lookups
filter to their own document. The RAG API's own callers can use
`document_ids` to select the intended deployment.

The key needs `kb:read`, `kb:publish`, `chunks:write`, `documents:read`,
`documents:write`, `jobs:read`, and `query:read`. The deployment credential
never goes into the dashboard or the DSH Skill.

## ten_env deployment

The dedicated `haip-hotel` Compose project uses private state and loopback
service ports behind the existing HTTPS virtual host. The example payment mode
is mock and the public prefix exposes the dashboard and Connect reads above.

From the checkout to be released, prepare the private state once and use the
source revision as the image tag.

```sh
python3 deploy/ten-env/prepare-state.py /root/Deployments/haip-hotel/state
export HOTEL_REVISION="$(git rev-parse --short HEAD)"
docker compose -p haip-hotel \
  --env-file /root/Deployments/haip-hotel/state/compose.env \
  -f deploy/ten-env/compose.yaml up -d --build
```

Include `deploy/ten-env/rong-hotel.conf` in the HTTPS server for
`rong.agoralab.co` after the health and identity endpoints respond locally.
Run `nginx -t` before reloading. The initial staff credentials are stored in
the deployment state directory with mode 0600.
