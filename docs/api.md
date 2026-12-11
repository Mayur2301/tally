# API

Open Swagger UI at `/docs` or read the OpenAPI 3.1 document at `/openapi.json`. Queue requests use `POST /api/v1/exports` for receipt exports or `POST /api/v1/reports/custom` for additional configured XLSX sheets. Live dataset requests use the documented GET endpoints, such as `/api/v1/trial-balance`. They require `company_id`, a date range where applicable and an `Idempotency-Key`. Supply a new idempotency key for a new request and retain the same key for a retry. The server returns HTTP 202. Poll `GET /api/v1/jobs/{id}`, then request a signed link from `GET /api/v1/exports/{id}`. Native-source JSON preserves report structure and remains unreconciled.

For session-token requests, include `organisation_id` as documented. For scoped API keys, the organisation defaults to the key's owner. Use an API key with `exports:write` to queue and `exports:read` to inspect and download. The basic company query below uses `companies:read`.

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
