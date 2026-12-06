# API

Open Swagger UI at `/docs` or read the OpenAPI 3.1 document at `/openapi.json`. Queue requests use `POST /api/v1/exports` for receipt exports or `POST /api/v1/reports/custom` for additional configured XLSX sheets. Live dataset requests use the documented GET endpoints, such as `/api/v1/trial-balance`. They require `company_id`, a date range where applicable and an `Idempotency-Key`. Supply a new idempotency key for a new request and retain the same key for a retry. The server returns HTTP 202. Poll `GET /api/v1/jobs/{id}`, then request a signed link from `GET /api/v1/exports/{id}`. Native-source JSON preserves report structure and remains unreconciled.

For session-token requests, include `organisation_id` as documented. For scoped API keys, the organisation defaults to the key's owner. Use an API key with `exports:write` to queue and `exports:read` to inspect and download. The basic company query below uses `companies:read`.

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
