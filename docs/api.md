# API

Open Swagger UI at `/docs` or read the OpenAPI 3.1 document at `/openapi.json`. Queue requests use `POST /api/v1/exports` for receipt exports or `POST /api/v1/reports/custom` for additional configured XLSX sheets. Live dataset requests use the documented GET endpoints, such as `/api/v1/trial-balance`. They require `company_id`, a date range where applicable and an `Idempotency-Key`. Supply a new idempotency key for a new request and retain the same key for a retry. The server returns HTTP 202. Poll `GET /api/v1/jobs/{id}`, then request a signed link from `GET /api/v1/exports/{id}`. Native-source JSON preserves report structure and remains unreconciled.

For session-token requests, include `organisation_id` as documented. For scoped API keys, the organisation defaults to the key's owner. Use an API key with `exports:write` to queue and `exports:read` to inspect and download. The basic company query below uses `companies:read`.

## Pushing changes into Tally

`POST /api/v1/push/jobs` with a `push:write` key applies changes to the connector's live TallyPrime instead of reading from it. The workspace owner must first mark the target company to accept pushed changes (dashboard → Companies → "Pushed changes"); a company that has not been marked this way, and any company on a plan without API access, refuses every push request. Send `company_id`, an `Idempotency-Key`, and `records`: an array of up to 50 objects, each

```json
{ "collection": "ledgers", "externalId": "your-own-id-for-this-record", "action": "create",
  "fields": { "name": "Acme Corp", "parent": "Sundry Debtors" } }
```

`collection` is one of `ledgers`, `groups`, `stock-items`, `stock-groups`, `cost-centres` or `vouchers`. `externalId` is your own stable key for the record — send the same value on every later push of it, and the identity map resolves it to Tally's own GUID, issuing an alter instead of a duplicate create. `action` is `create` or `alter`; it is a request, not a guarantee, since the identity map decides what Tally is actually asked to do. A voucher's `fields` are `date`, `voucherTypeName`, optional `partyLedgerName`/`narration`/`reference`, and `postings`: at least two `{ "ledger": "...", "amount": "..." }` objects (a negative amount is a debit).

The response is `{ "job_id": "...", "status": "pending" }`, HTTP 202. Poll `GET /api/v1/push/jobs/{id}`; once `status` is `completed`, `outcomes` is a signed link to a JSON array, one entry per record in the order sent:

```json
{ "externalId": "your-own-id-for-this-record", "outcome": "created", "guid": "...", "masterId": "..." }
```

`outcome` is one of:
- `created` / `altered` — applied, and read back from Tally to confirm it; `guid` and `masterId` are Tally's own identity for it
- `duplicate` — Tally already had this externalId; nothing changed, and this is not a failure
- `exception` — Tally rejected it; `message` holds Tally's own text
- `unknown` — the outcome was never confirmed (a dropped connection, for example). **Resubmit the exact same record with the same externalId** rather than treating it as failed or retrying blindly: if it was in fact applied, the identity map makes the resubmission an alter, not a second create.

Only the workspace owner can turn pushed changes on or off for a company, and only from the dashboard; a `push:write` key cannot do this for itself, including for a company it can otherwise push to.

## Editing and pushing records from the dashboard

The dashboard's "Push records" page lets a signed-in user edit a record and push it directly, without an API key, using the same identity resolution and read-back as above. A draft is identified by `(company_id, collection, external_id)`:

- `PUT /api/v1/records` — `{ "company_id", "collection", "external_id", "fields" }`; `fields` is validated against the same schema as a pushed record's `fields` for that `collection`, and saving again with the same `external_id` overwrites the draft rather than creating another one.
- `GET /api/v1/records?company_id=&collection=` — lists drafts for a company and collection.
- `GET /api/v1/records/{id}` — one draft, including its current `status` (`draft` / `pushing` / `pushed` / `exception`) and, once Tally has responded, `tally_guid` and `message`.
- `POST /api/v1/records/{id}/push` — queues it through the same push pipeline (requires an `Idempotency-Key`); the draft is altered rather than created once a previous push has confirmed its Tally GUID.

## Large results

A JSON result of more than 8 MiB is stored as numbered parts of about 4 MiB (at most 64) and a small index. `GET /api/v1/exports/{id}` then returns a link to the index, a JSON object whose `format` is `tally-workspace-parts`, `version` is 1, and whose `key` names the array the parts carry (`data` for datasets, `records` for a voucher snapshot) with `parts` and `bytes`, the byte length of each part. Call `GET /api/v1/exports/{id}/parts` for `{ "urls": [...] }`, short-lived signed links to the parts in order. Download them all, check each length against `bytes`, and concatenate the `key` array of every part. The result is the index without its `format`, `version`, `key`, `parts` and `bytes` fields, and with that array. Results that fit one upload are unchanged, so check for the index only when the file is small and has this `format`. Parts expire with the export.

A voucher snapshot may cover up to 31 days (`period` in `POST /api/v1/source-snapshots`). Each day is one part, and the joined result lists the SHA-256 and voucher count of every day under `days`. A range longer than one day needs Connector 1.0.14 or newer, because earlier connectors read one day only. The API answers HTTP 409 for a company assigned to an older connector.

A job whose request cannot succeed, such as dates TallyPrime refuses, reports a `failed` status without being retried. Read the reason in the connector's activity list.

## cURL

```sh
curl -H "Authorization: Bearer $TALLY_KEY" "$TALLY_API/api/v1/companies"
```

## JavaScript

```js
const response = await fetch(process.env.TALLY_API + '/api/v1/companies', {
  headers: { Authorization: 'Bearer ' + process.env.TALLY_KEY }
});
if (!response.ok) throw new Error('Request failed: ' + response.status);
console.log(await response.json());
```

## Python

```python
import json, os
from urllib.request import Request, urlopen

request = Request(os.environ['TALLY_API'] + '/api/v1/companies',
                  headers={'Authorization': 'Bearer ' + os.environ['TALLY_KEY']})
with urlopen(request) as response:
    print(json.load(response))
```

## PHP

```php
<?php
$context = stream_context_create(['http' => [
  'header' => 'Authorization: Bearer ' . getenv('TALLY_KEY') . "\r\n"
]]);
echo file_get_contents(getenv('TALLY_API') . '/api/v1/companies', false, $context);
```
