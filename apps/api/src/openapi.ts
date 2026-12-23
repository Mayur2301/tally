const uuid = { type: 'string', format: 'uuid' } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required });
const text = { type: 'string' };
const list = { type: 'array', items: { type: 'object' } };
const organisation = { name: 'organisation_id', in: 'query', schema: uuid };
const pageParams = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 100 } },
  { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 100000, default: 0 } },
];
const jobId = { name: 'id', in: 'path', required: true, schema: uuid };
const orgId = { name: 'org', in: 'path', required: true, schema: uuid };
const keyHeader = { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 8, maxLength: 128 },
  description: 'Any string you choose, unique per request. Reuse it only to retry the same request safely; a new request needs a new one.' };
const leaseHeader = { name: 'X-Lease-Id', in: 'header', required: true, schema: uuid };
const failure = { description: 'Request failed', content: { 'application/json': { schema: object({ success: { const: false }, error: text }) } } };

// Tags group the endpoint list below into the sections a human actually cares about: pulling data out of
// Tally, pushing data into it, and everything else (account, team, billing, admin, connector plumbing).
const tags = {
  pull: 'Pull data from Tally',
  push: 'Push data into Tally',
  account: 'Account & API keys',
  companies: 'Companies & connector pairing',
  team: 'Organisation & team',
  reports: 'Saved templates & schedules',
  billing: 'Billing & usage',
  admin: 'Platform admin',
  connector: 'Connector only — the Windows app, not your API key',
};

function route(summary: string, status: number, options: {
  auth?: 'anonymous' | 'device' | 'user';
  parameters?: unknown[];
  body?: unknown;
  result?: unknown;
  binary?: boolean;
  tag?: string;
  description?: string;
} = {}) {
  const { auth, parameters, body, result, binary, tag, description } = options;
  return {
    summary,
    ...(description && { description }),
    ...(tag && { tags: [tag] }),
    security: auth === 'anonymous' ? [] : [{ [auth === 'device' ? 'deviceCredential' : 'bearerAuth']: [] }],
    ...(parameters && { parameters }),
    ...((body || binary) && { requestBody: { required: true, content: binary
      ? { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {}, 'application/json': {}, 'text/csv': {} }
      : { 'application/json': { schema: body } } } }),
    responses: {
      [status]: { description: 'Success', ...(result ? { content: { 'application/json': { schema: result } } } : {}) },
      default: failure,
    },
  };
}

const device = { auth: 'device' as const, tag: tags.connector };
const period = object({ from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' } });
const data = object({ data: list });
const keyInput = object({ organisation_id: uuid, label: text, scopes: {
  type: 'array', items: { enum: ['companies:read','exports:read','exports:write','push:write'] },
} });
const queued = object({ success: { const: true }, job_id: uuid, status: text });
const pushCollections = ['ledgers','groups','stock-items','stock-groups','cost-centres','vouchers'];
const pushRecord = object({ collection: { enum: pushCollections }, externalId: text,
  action: { enum: ['create','alter'], default: 'create' }, fields: { type: 'object' } }, ['collection','externalId','fields']);
const datasetParams = [
  organisation, keyHeader, { name: 'company_id', in: 'query', required: true, schema: uuid },
  { name: 'from', in: 'query', schema: period.properties.from }, { name: 'to', in: 'query', schema: period.properties.to },
  { name: 'voucher_type', in: 'query', schema: text },
  { name: 'ledger', in: 'query', schema: text, description: 'Required for bank and GST ledger voucher extracts.' },
];
const datasetRoutes = Object.fromEntries(datasets.map((name) => ['/' + name, { get: route('Queue ' + name + ' JSON extraction', 202,
  { parameters: datasetParams, result: queued, tag: tags.pull,
    description: 'Queues a job: your paired Windows connector reads this from the live TallyPrime company and uploads it. ' +
      'Poll GET /jobs/{id} until it is completed, then call GET /exports/{id} for a signed download link.' }) }]));

export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'Tally Workspace API', version: '1.0.0',
    description: 'Read data from a live TallyPrime company, or write changes into it, through the Windows connector ' +
      'your organisation has paired. Every request is queued as a job: you call an endpoint, poll it for status, ' +
      'then download the result (for a pull) or read the outcome (for a push) once it completes — the connector is ' +
      'what actually talks to Tally, so nothing happens until it is online and polls for work.\n\n' +
      '**Pulling data out of Tally**: call one of the "Pull data from Tally" endpoints (for example `GET /ledgers` or ' +
      '`POST /exports`) to queue the read, `GET /jobs/{id}` to watch its status, then `GET /exports/{id}` for a ' +
      'temporary signed link to the result.\n\n' +
      '**Pushing data into Tally**: call `POST /push/jobs` with the records to create or update, `GET /push/jobs/{id}` ' +
      'to watch its status, and read the `outcomes` link once it completes for a per-record result. The target company ' +
      'must first be marked to accept pushed changes from the dashboard (Companies → "Pushed changes") — every push is ' +
      'refused otherwise.\n\n' +
      '**Authentication**: use `bearerAuth` everywhere below except the "Connector only" group — paste in your API key ' +
      '(Dashboard → API keys) or a signed-in session token. The key\'s scopes decide what it may do: `exports:read`/' +
      '`exports:write` for pulling, `push:write` for pushing, `companies:read` for the company list. The separate ' +
      '`deviceCredential` scheme belongs only to the paired Windows connector app itself — never put your API key there, ' +
      'it will not work for those endpoints and they are not meant for a third-party caller.',
  },
  servers: [{ url: '/api/v1' }],
  tags: Object.values(tags).map((name) => ({ name })),
  components: { securitySchemes: {
    bearerAuth: { type: 'http', scheme: 'bearer',
      description: 'Your API key (Dashboard → API keys) or a signed-in session token. Use this for every endpoint ' +
        'except the "Connector only" group below.' },
    deviceCredential: { type: 'http', scheme: 'bearer',
      description: 'The paired Windows connector app\'s own credential, issued by POST /connector/activate. ' +
        'Not an API key — do not paste your API key here, and third-party callers should never need this scheme.' },
  } },
  paths: {
    ...datasetRoutes,
    '/source-snapshots': { post: route('Queue a raw source snapshot as a workspace owner. A voucher range of up to 31 days needs Connector 1.0.14 or newer.', 202, {
      parameters: [keyHeader], body: object({ organisation_id: uuid, company_id: uuid, collection: text, period },
        ['organisation_id', 'company_id', 'collection']), result: object({ job_id: uuid }), tag: tags.pull,
    }) },
    '/outstanding': { get: route('Queue an outstanding bills dataset', 202, { parameters: [...datasetParams,
      { name: 'kind', in: 'query', schema: { enum: ['receivables','payables'] } }], result: queued, tag: tags.pull }) },
    '/organisations': {
      get: route('List your organisations', 200, { result: data, tag: tags.team }),
      post: route('Create an organisation', 201, { body: object({ name: text }), result: object({ id: uuid }), tag: tags.team }),
    },
    '/organisations/{org}/activation-codes': { post: route('Issue a one-time activation code', 201, { parameters: [orgId], result: object({ code: text, expires_at: text }), tag: tags.companies }) },
    '/organisations/{org}/devices': { get: route('List organisation devices', 200, { parameters: [orgId], result: data, tag: tags.companies }) },
    '/organisations/{org}/devices/{id}': { delete: route('Revoke a device', 204, { parameters: [orgId, jobId], tag: tags.companies }) },
    '/organisations/{org}/members': { get: route('List organisation members', 200, { parameters: [orgId], result: data, tag: tags.team }) },
    '/organisations/{org}/members/{id}': { delete: route('Remove a member', 204, { parameters: [orgId, jobId], tag: tags.team }) },
    '/organisations/{org}/invitations': { post: route('Invite a member with company grants', 201, {
      parameters: [orgId], body: object({ companies: { type: 'array', items: uuid } }), result: object({ code: text, expires_at: text }), tag: tags.team,
    }) },
    '/invitations/accept': { post: route('Accept a team invitation', 200, { body: object({ code: text }), result: object({ id: uuid }), tag: tags.team }) },
    '/profile': {
      get: route('Get profile and platform permissions', 200, { result: object({ platform_admin: { type: 'boolean' }, display_name: { type: ['string','null'] } }), tag: tags.account }),
      post: route('Update your display name', 200, { body: object({ display_name: text }), tag: tags.account }),
      delete: route('Delete your account', 204, { parameters: [{ name: 'confirm', in: 'query', required: true, schema: { const: 'delete-account' } }], tag: tags.account }),
    },
    '/organisations/{org}': { delete: route('Delete an organisation', 204, { parameters: [orgId], body: object({ name: text }), tag: tags.team }) },
    '/organisations/{org}/activity': { get: route('List organisation activity', 200, { parameters: [orgId], result: data, tag: tags.team }) },
    '/organisations/{org}/support': {
      get: route('List organisation support tickets', 200, { parameters: [orgId], result: data, tag: tags.account }),
      post: route('Create a support ticket', 201, { parameters: [orgId], body: object({ subject: text, description: text }), tag: tags.account }),
    },
    '/announcements': { get: route('List active announcements', 200, { result: data, tag: tags.account }) },
    '/admin/support': { get: route('List platform support tickets', 200, { result: data, tag: tags.admin }) },
    '/admin/support/{id}': { post: route('Update a ticket status', 204, { parameters: [jobId], body: object({ status: { enum: ['open','in_progress','resolved'] } }), tag: tags.admin }) },
    '/admin/announcements': { post: route('Publish an announcement', 201, { body: object({ title: text, message: text }), tag: tags.admin }) },
    '/admin/operations': { get: route('Get recent platform operations', 200, { result: object({ data: { type: 'object' } }), tag: tags.admin }) },
    '/admin/settings': { post: route('Update export retention', 204, { body: object({ export_retention_hours: { type: 'integer', minimum: 1, maximum: 168 } }), tag: tags.admin }) },
    '/admin/software-versions': { post: route('Publish a connector version', 204, { body: object({ version: text, url: text }), tag: tags.admin }) },
    '/usage': { get: route('Get organisation plan and current usage', 200, { parameters: [organisation], result: object({ data: { type: 'object' } }), tag: tags.billing }) },
    '/organisations/{org}/templates': {
      get: route('List report templates', 200, { parameters: [orgId], result: data, tag: tags.reports }),
      post: route('Save a report template', 201, { parameters: [orgId], body: object({ name: text, specification: { type: 'object' } }), tag: tags.reports }),
    },
    '/organisations/{org}/templates/{id}': { delete: route('Delete a report template', 204, { parameters: [orgId, jobId], tag: tags.reports }) },
    '/organisations/{org}/schedules': {
      get: route('List scheduled reports', 200, { parameters: [orgId], result: data, tag: tags.reports }),
      post: route('Schedule a receipt workbook', 201, { parameters: [orgId], body: object({ name: text, company_id: uuid,
        run_every_days: { type: 'integer', minimum: 1, maximum: 31 }, lookback_days: { type: 'integer', minimum: 1, maximum: 31 },
        voucher_type: text, template_id: uuid }, ['name','company_id','run_every_days','lookback_days']), tag: tags.reports }),
    },
    '/organisations/{org}/schedules/{id}': { delete: route('Cancel a scheduled report', 204, { parameters: [orgId, jobId], tag: tags.reports }) },
    '/admin/organisations': { get: route('List platform organisations', 200, { result: data, tag: tags.admin }) },
    '/admin/users': { get: route('List users and workspace memberships', 200, {
      parameters: [{ name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } }], result: data, tag: tags.admin,
    }) },
    '/admin/users/{id}/pilot-access': { post: route('Grant or remove pilot dashboard access', 204, {
      parameters: [jobId], body: object({ allowed: { type: 'boolean' } }), tag: tags.admin,
    }) },
    '/admin/organisations/{org}/data': { get: route('Get usage and retained synced exports for an organisation', 200, {
      parameters: [orgId, ...pageParams], result: object({ data: { type: 'object' } }), tag: tags.admin,
    }) },
    '/admin/organisations/{org}/exports/{id}': { post: route('Request an audited admin export link', 200, {
      parameters: [orgId, jobId], body: object({ purpose: { enum: ['view','download'] } }),
      result: object({ url: text, expires_in: { type: 'integer' } }), tag: tags.admin,
    }) },
    '/admin/plans': { get: route('List platform plans', 200, { result: data, tag: tags.admin }) },
    '/admin/organisations/{org}/plan': { post: route('Set an organisation subscription', 204, {
      parameters: [orgId], body: object({ plan_id: { enum: ['free','starter','professional','enterprise'] }, complimentary: { type: 'boolean' },
        device_limit_override: { type: ['integer','null'], minimum: 1, maximum: 100 } }, ['plan_id']), tag: tags.admin,
    }) },
    '/admin/plans/{id}': { post: route('Update a platform plan', 204, { parameters: [{ name: 'id', in: 'path', required: true,
      schema: { enum: ['free','starter','professional','enterprise'] } }], body: object({ company_limit: { type: 'integer' },
      device_limit: { type: 'integer' }, monthly_exports: { type: 'integer' }, api_access: { type: 'boolean' },
      monthly_price_minor: { type: 'integer' }, currency: text }), tag: tags.admin }) },
    '/companies': { get: route('List accessible companies', 200, { parameters: [organisation, ...pageParams], result: data, tag: tags.companies }) },
    '/companies/{id}': { get: route('Get a company', 200, { parameters: [organisation, jobId], result: object({ data: object({ id: uuid, name: text, device_id: uuid }) }), tag: tags.companies }) },
    '/companies/{id}/write-access': { post: route('Allow or refuse pushed changes for a company. Workspace owner only; never usable by a scoped API key.', 204, {
      parameters: [organisation, jobId], body: object({ enabled: { type: 'boolean' } }), tag: tags.push,
      description: 'Turn this on before any `POST /push/jobs` call for this company — every push is refused until the ' +
        'workspace owner enables it here from the dashboard. A `push:write` API key cannot turn this on for itself.',
    }) },
    '/jobs': { get: route('List recent jobs', 200, { parameters: [organisation,
      { name: 'company_id', in: 'query', schema: uuid },
      { name: 'dataset', in: 'query', schema: { const: 'source-snapshot' } }, ...pageParams], result: data, tag: tags.pull }) },
    '/jobs/{id}': { get: route('Get job status', 200, { parameters: [organisation, jobId], result: object({ data: { type: 'object' } }), tag: tags.pull,
      description: 'Poll this after queuing a pull (dataset, export or source-snapshot) until status is "completed", then call GET /exports/{id}.' }) },
    '/jobs/{id}/cancel': { post: route('Cancel an active job', 204, { parameters: [organisation, jobId], tag: tags.pull }) },
    '/exports': { post: route('Queue a receipt workbook', 202, { parameters: [keyHeader],
      body: object({ organisation_id: uuid, company_id: uuid, period, voucher_type: { ...text, default: 'Receipt' }, format: { enum: ['xlsx','csv','json'] } }, ['company_id','period']),
      result: object({ success: { const: true }, job_id: uuid, status: text }), tag: tags.pull }) },
    '/reports/custom': { post: route('Queue a custom receipt workbook', 202, { parameters: [keyHeader],
      body: object({ organisation_id: uuid, company_id: uuid, period, voucher_type: text, report: { type: 'object' } }, ['company_id','period','report']),
      result: object({ success: { const: true }, job_id: uuid, status: text }), tag: tags.pull }) },
    '/reports/custom/preview': { post: route('Queue a JSON preview of the first 20 matching posting rows', 202, { parameters: [keyHeader],
      body: object({ organisation_id: uuid, company_id: uuid, period, voucher_type: text, report: { type: 'object' } }, ['company_id','period','report']),
      result: queued, tag: tags.pull }) },
    '/exports/{id}': { get: route('Get a temporary signed export link', 200, { parameters: [organisation, jobId], result: object({ url: text, expires_in: { type: 'integer' } }), tag: tags.pull,
      description: 'Call once GET /jobs/{id} reports status "completed". The link is short-lived — download it promptly.' }) },
    '/exports/{id}/parts': { get: route('Get temporary signed links to the parts of a divided JSON export, in order. ' +
      'An export is divided when its file is an index with format "tally-workspace-parts": join the "key" array of every part.', 200,
      { parameters: [organisation, jobId], result: object({ urls: { type: 'array', items: text }, expires_in: { type: 'integer' } }), tag: tags.pull }) },
    '/push/jobs': { post: route('Push up to 50 records into a company marked to accept pushed changes, with a push:write key.', 202, {
      parameters: [keyHeader], body: object({ organisation_id: uuid, company_id: uuid,
        records: { type: 'array', minItems: 1, maxItems: 50, items: pushRecord } }, ['company_id','records']),
      result: object({ success: { const: true }, job_id: uuid, status: text }), tag: tags.push,
      description: 'Creates or updates ledgers, groups, stock items, stock groups, cost centres or vouchers in the ' +
        'connector\'s live TallyPrime. `externalId` is your own stable key for each record — reuse the same value on a ' +
        'later push of it and it is altered instead of duplicated, since the server resolves it to Tally\'s own GUID. ' +
        '`action` is a request, not a guarantee: the server decides create vs. alter from that identity map. A voucher\'s ' +
        '`fields` need `date`, `voucherTypeName`, optional `partyLedgerName`/`narration`/`reference`, and at least two ' +
        '`postings` (`{ "ledger": "...", "amount": "..." }`, negative is a debit) — inventory entries, bill allocations ' +
        'and cost-centre allocations are not supported yet, so avoid pushing a voucher that needs any of those. The target ' +
        'company must be marked to accept pushed changes first, with `POST /companies/{id}/write-access`.',
    }) },
    '/push/jobs/{id}': { get: route('Get a push job\'s status and, once completed, a signed link to its per-record outcomes.', 200, {
      parameters: [organisation, jobId], result: object({ data: { type: 'object' }, outcomes: { type: ['object','null'] } }), tag: tags.push,
      description: 'Poll until status is "completed", then fetch the `outcomes` link: one entry per record, in the order ' +
        'sent, each `{ externalId, outcome, guid, masterId }`. `outcome` is "created"/"altered" (applied and read back to ' +
        'confirm), "duplicate" (already existed — not a failure), "exception" (Tally rejected it — see `message`), or ' +
        '"unknown" (the result was never confirmed — resubmit the exact same record rather than guessing).',
    }) },
    '/api-keys': {
      get: route('List API keys', 200, { parameters: [organisation], result: data, tag: tags.account }),
      post: route('Issue an API key', 201, { body: keyInput, result: object({ id: uuid, key: text, label: text, scopes: keyInput.properties.scopes, expires_at: text }), tag: tags.account,
        description: 'The returned `key` is shown once — store it yourself. Grant only the scopes you need: ' +
          '`exports:read`/`exports:write` to pull data, `push:write` to push it, `companies:read` to list companies.' }),
    },
    '/api-keys/{id}': { delete: route('Revoke an API key', 204, { parameters: [organisation, jobId], tag: tags.account }) },
    '/api-keys/{id}/rotate': { post: route('Rotate an API key', 200, { parameters: [organisation, jobId], result: object({ id: uuid, key: text, label: text, scopes: keyInput.properties.scopes, expires_at: text }), tag: tags.account }) },
    '/connector/activate': { post: route('Exchange a one-time code for a device credential', 201, { auth: 'anonymous', tag: tags.connector, body: object({ code: text, name: text }), result: object({ id: uuid, credential: text }) }) },
    '/connector/companies': { post: route('Replace the authorised company list', 204, { ...device, body: object({ names: { type: 'array', items: text } }) }) },
    '/connector/poll': { post: route('Record heartbeat and claim an available job', 200, { ...device, result: object({ job: { type: ['object','null'] }, poll_after_seconds: { type: 'integer' } }) }) },
    '/connector/source-health': { post: route('Report the result of testing the Tally XML connection', 204, { ...device, body: object({
      tally_status: { enum: ['reachable', 'no-company', 'unreachable', 'invalid-response'] }, connector_version: text,
    }) }) },
    '/connector/heartbeat': { post: route('Record heartbeat', 204, device) },
    '/connector/logout': { post: route('Revoke the current device', 204, device) },
    '/connector/jobs/{id}/claim': { post: route('Claim a specified job', 200, { ...device, parameters: [jobId], result: object({ job: { type: 'object' } }) }) },
    '/connector/jobs/{id}/progress': { post: route('Renew a processing lease or start uploading', 204, { ...device, parameters: [jobId], body: object({ lease_id: uuid, status: { enum: ['processing','uploading'] } }) }) },
    '/connector/jobs/{id}/parts/{part}': { post: route('Upload one numbered part of a JSON result larger than one upload', 204, {
      ...device, parameters: [jobId, { name: 'part', in: 'path', required: true, schema: { type: 'integer', minimum: 1, maximum: 64 } },
        leaseHeader], body: { type: 'object' } }) },
    '/connector/jobs/{id}/result': { post: route('Upload the generated workbook, or the index of the parts already uploaded', 204, {
      ...device, parameters: [jobId, leaseHeader, { name: 'X-Tally-Parts', in: 'header', schema: { type: 'integer', minimum: 1, maximum: 64 },
        description: 'Send with the index that completes a divided result: the number of parts uploaded.' }], binary: true }) },
    '/connector/jobs/{id}/fail': { post: route('Report a failed attempt', 204, { ...device, parameters: [jobId],
      body: object({ lease_id: uuid, retry: { type: 'boolean', description: 'false when the failure would repeat, so the job is not offered again.' } }, ['lease_id']) }) },
  },
};
import { datasets } from '../../../packages/types/src/index.ts';
