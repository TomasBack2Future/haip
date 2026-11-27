# Hotel FAQ

Employees manage each hotel's FAQ from **Hotel FAQ** in the HAIP dashboard.
The editor uses the active property and the regular HAIP operations
permissions. The category, question, answer, and optional search keywords are
stored in PostgreSQL. Use English and Spanish synonyms in the keywords for
questions visitors may phrase differently. The latest saved answer is returned
by the next lookup. Staff can edit an announcement when the situation changes.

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
