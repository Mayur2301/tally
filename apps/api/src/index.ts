import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { additionalNativeReports, datasets, sourceCollections, voucherDetailReports, writableCollections, type SourceCollection } from '../../../packages/types/src/index.ts';
import { joinBytes, maxParts, partFileName, partsFormat, uploadLimitBytes } from '../../../packages/types/src/parts.ts';
import { openapi } from './openapi.ts';
import { companyName, externalId, guidField, periodSchema, pushJobSchema, pushRecordSchema, pushTaskSchema, reportSchema } from '../../../packages/validation/src/index.ts';

type Env = { SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; WEB_ORIGIN: string; PILOT_ALLOWED_USER_IDS?: string; PUBLIC_REGISTRATION?: string };

function pilotAllowedUsers(env: Env) {
  return env.PUBLIC_REGISTRATION === 'true' ? undefined : env.PILOT_ALLOWED_USER_IDS?.split(',').map((value) => value.trim());
}
type Db = SupabaseClient;
type Actor = { id: string; organisation?: string; device?: string; scopes?: string[] };
type Variables = { db: Db; actor: Actor };
const app = new Hono<{ Bindings: Env; Variables: Variables }>();
const api = app.basePath('/api/v1');
const identifier = z.uuid();
const label = z.string().trim().min(1).max(120);
const scopes = z.array(z.enum(['companies:read', 'exports:write', 'exports:read', 'push:write'])).min(1).max(4);
const formats = { xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', json: 'application/json' } as const;
const formatSchema = z.enum(['xlsx','csv','json']);
const sourceCollection = z.custom<SourceCollection>((value) => typeof value === 'string' && Object.hasOwn(sourceCollections, value));
// A voucher snapshot of several days is uploaded one day per part.
const maxSnapshotDays = 31;
const dayMs = 86_400_000;
const sourceSnapshotInput = z.object({ collection: sourceCollection, period: periodSchema.optional() }).refine(
  ({ collection, period }) => (collection === 'vouchers') === Boolean(period), 'Voucher snapshots require a date range').refine(
  ({ period }) => !period || Date.parse(period.to) - Date.parse(period.from) < maxSnapshotDays * dayMs,
  `Choose at most ${maxSnapshotDays} days of vouchers for one snapshot`);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceSnapshot = z.object({ collection: sourceCollection, period: periodSchema.optional(), company: companyName,
  sourceType: z.string(), xml: z.string().min(1), sha256,
  extractedAt: z.iso.datetime(), mappingVersion: z.literal(1), accountingStatus: z.literal('unreconciled'),
  records: z.array(z.unknown()).refine((rows) => rows.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row))),
}).strict();
// The index uploaded as the result of a job whose rows went up in parts. See packages/types/src/parts.ts.
const partsIndex = { format: z.literal(partsFormat), version: z.literal(1), parts: z.number().int().min(1).max(maxParts),
  bytes: z.array(z.number().int().min(1).max(uploadLimitBytes)).min(1).max(maxParts) };
const datasetIndex = z.looseObject({ ...partsIndex, key: z.literal('data'), dataset: z.string().optional() });
const snapshotIndex = z.object({ ...partsIndex, key: z.literal('records'), company: companyName, collection: z.literal('vouchers'),
  period: periodSchema, sourceType: z.literal(sourceCollections.vouchers), extractedAt: z.iso.datetime(),
  mappingVersion: z.literal(1), accountingStatus: z.literal('unreconciled'),
  days: z.array(z.object({ period: periodSchema, sha256, records: z.number().int().min(0) }).strict()).min(1).max(maxParts),
}).strict();
// A master collection (or a single day of vouchers) too large for one upload: parts are opaque byte slices of the
// whole snapshot, carrying no shape or identity of their own, so this index is only bookkeeping - the snapshot itself
// is only known, and only verified, once every part is downloaded and put back together in order.
const snapshotBytesIndex = z.object({ ...partsIndex, key: z.literal('snapshot') }).strict();
const partPath = /^(.+\/[0-9a-f-]{36})\.part-\d{4}\.json$/u;
const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

function database(env: Env): Db {
  if (!env.SUPABASE_URL?.trim() || !env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    throw new HTTPException(503, { message: 'Supabase backend configuration is missing' });
  }
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function digest(secret: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function secret(prefix: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return prefix + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fail(status: 400 | 401 | 403 | 404 | 409 | 429 | 500, message: string): never {
  throw new HTTPException(status, { message });
}

function checked<T>(outcome: { data: T; error: { message: string } | null }): T {
  if (outcome.error) {
    const message = outcome.error.message;
    if (['Device limit reached', 'Company limit reached', 'Monthly export limit reached',
      'Idempotency key reused', 'Company unavailable', 'Device revoked', 'Delete or transfer your organisations before deleting your account'].includes(message)) fail(409, message);
    fail(500, 'Database operation failed');
  }
  return outcome.data;
}

async function rate(db: Db, subject: string, limit: number) {
  if (!checked(await db.rpc('consume_tally_rate', { p_subject: subject, p_limit: limit }))) fail(429, 'Rate limit exceeded');
}

async function membership(db: Db, actor: Actor, org: string, scope?: string, owner = false) {
  if (actor.scopes) {
    if (owner || actor.organisation !== org || !scope || !actor.scopes.includes(scope)) fail(403, 'Access denied');
    return 'key';
  }
  if (actor.device) fail(403, 'Access denied');
  const member = checked(await db.from('organisation_members').select('role')
    .eq('organisation_id', org).eq('user_id', actor.id).maybeSingle());
  if (!member || (owner && member.role !== 'owner')) fail(403, 'Access denied');
  return member.role as string;
}

async function canAccessCompany(db: Db, actor: Actor, org: string, company: string, scope: string) {
  const role = await membership(db, actor, org, scope);
  if (role !== 'member') return;
  const grant = checked(await db.from('company_permissions').select('company_id')
    .eq('user_id', actor.id).eq('company_id', company).maybeSingle());
  if (!grant) fail(403, 'Access denied');
}

app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ success: false, error: error.message }, error.status);
  if (error instanceof z.ZodError) return c.json({ success: false, error: 'Invalid request', issues: error.issues.map(({ path, message }) => ({ path, message })) }, 400);
  if (error instanceof SyntaxError) return c.json({ success: false, error: 'Invalid JSON' }, 400);
  return c.json({ success: false, error: 'Internal error' }, 500);
});
app.notFound((c) => c.json({ success: false, error: 'Route unavailable' }, 404));
app.get('/health', (c) => c.json({ status: 'ok' }));
app.get('/openapi.json', (c) => c.json(openapi));
app.get('/docs', (c) => {
  const nonce = secret('');
  c.header('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}' https://unpkg.com; style-src https://unpkg.com 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
  c.header('Referrer-Policy', 'no-referrer');
  return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Tally Workspace API</title><link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.36.0/swagger-ui.css"
    integrity="sha384-z/AtSaOHGn5MJ5auAHXUypohywlIWLBZo1jeGmhdpVIbCnFhxAH92cwdV41oyINc" crossorigin="anonymous">
    </head><body><div id="swagger-ui"></div><script src="https://unpkg.com/swagger-ui-dist@5.36.0/swagger-ui-bundle.js"
    integrity="sha384-fUpRgC19yPykTqzdrUbdAg8NTiu16NEKf9U12J+IJWCg8/1mEI8f2+PEIz60Wyd+" crossorigin="anonymous"></script>
    <script nonce="${nonce}">SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',validatorUrl:null,persistAuthorization:false});</script>
    </body></html>`);
});
const publicCors = cors({ origin: (origin, c) => origin === c.env.WEB_ORIGIN ? origin : null });
app.get('/connector-release', publicCors, async (c) => {
  const release = checked(await database(c.env).from('software_versions').select('version,url,published_at')
    .lte('published_at', new Date().toISOString()).order('published_at', { ascending: false }).limit(1).maybeSingle());
  return c.json({ data: release });
});
app.get('/pricing', publicCors, async (c) => {
  const plans = checked(await database(c.env).from('subscription_plans')
    .select('id,company_limit,device_limit,monthly_exports,monthly_price_minor,currency').order('company_limit'));
  return c.json({ data: plans });
});

api.use('*', cors({
  origin: (origin, c) => origin === c.env.WEB_ORIGIN ? origin : null,
  allowHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Lease-Id', 'X-Tally-Source-Snapshots'],
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
}));
api.use('*', bodyLimit({ maxSize: 8388608, onError: (c) => c.json({ success: false, error: 'Request exceeds 8 MiB' }, 413) }));
api.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  const db = database(c.env);
  c.set('db', db);
  if (c.req.path === '/api/v1/connector/activate') return next();
  const token = c.req.header('Authorization')?.match(/^Bearer ([^ ]+)$/u)?.[1];
  if (!token || token.length > 4096) fail(401, 'Authentication required');
  let actor: Actor;
  if (token.startsWith('td_')) {
    const credential = checked(await db.from('device_credentials').select('device_id').eq('secret_hash', await digest(token)).maybeSingle());
    if (!credential) fail(401, 'Invalid device credential');
    const device = checked(await db.from('devices').select('id,organisation_id').eq('id', credential.device_id).is('revoked_at', null).maybeSingle());
    if (!device) fail(401, 'Invalid device credential');
    actor = { id: device.id, device: device.id, organisation: device.organisation_id };
  } else if (token.startsWith('tk_')) {
    const key = checked(await db.from('api_keys').select('id,organisation_id,scopes').eq('secret_hash', await digest(token))
      .is('revoked_at', null).gt('expires_at', new Date().toISOString()).maybeSingle());
    if (!key) fail(401, 'Invalid API key');
    const subscription = checked(await db.from('subscriptions').select('subscription_plans!inner(api_access)')
      .eq('organisation_id', key.organisation_id).eq('subscription_plans.api_access', true).maybeSingle());
    if (!subscription) fail(403, 'Plan does not include API access');
    actor = { id: key.id, organisation: key.organisation_id, scopes: key.scopes };
  } else {
    const { data, error } = await db.auth.getUser(token);
    if (error || !data.user) fail(401, 'Invalid session');
    const allowedUsers = pilotAllowedUsers(c.env);
    if (allowedUsers && !allowedUsers.includes(data.user.id)) {
      const approval = checked(await db.from('pilot_workspace_access').select('user_id').eq('user_id', data.user.id).maybeSingle());
      if (!approval) fail(403, 'This pilot is limited to approved accounts');
    }
    actor = { id: data.user.id };
  }
  if (Boolean(actor.device) !== c.req.path.startsWith('/api/v1/connector/')) fail(403, 'Access denied');
  await rate(db, (actor.device ? 'device:' : actor.scopes ? 'key:' : 'user:') + actor.id, 120);
  c.set('actor', actor);
  return next();
});

api.get('/organisations', async (c) => {
  const { db, actor } = c.var;
  if (actor.scopes) fail(403, 'Access denied');
  return c.json({ data: checked(await db.from('organisation_members').select('role,organisations(id,name)')
    .eq('user_id', actor.id)) });
});
api.get('/connector-download/access', async (c) => {
  const { db, actor } = c.var;
  if (actor.scopes) fail(403, 'Sign in to download the Windows connector');
  const membership = checked(await db.from('organisation_members').select('organisation_id')
    .eq('user_id', actor.id).limit(1).maybeSingle());
  if (!membership) fail(403, 'Create or join an organisation before downloading the Windows connector');
  return c.body(null, 204);
});
api.post('/organisations', async (c) => {
  const { db, actor } = c.var;
  if (actor.scopes) fail(403, 'Access denied');
  const { name } = z.object({ name: label }).strict().parse(await c.req.json());
  return c.json({ id: checked(await db.rpc('create_tally_org', { p_name: name, p_user: actor.id })) }, 201);
});
api.post('/organisations/:org/activation-codes', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const code = secret('ta_');
  const expires_at = new Date(Date.now() + 10 * 60_000).toISOString();
  checked(await db.from('activation_codes').insert({ secret_hash: await digest(code), organisation_id: org, expires_at }));
  return c.json({ code, expires_at }, 201);
});
api.get('/organisations/:org/devices', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('devices')
    .select('id,name,last_seen_at,revoked_at,tally_status,tally_checked_at,connector_version').eq('organisation_id', org).limit(100)) });
});
api.delete('/organisations/:org/devices/:id', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const id = identifier.parse(c.req.param('id'));
  checked(await db.from('devices').update({ revoked_at: new Date().toISOString() }).eq('id', id).eq('organisation_id', org));
  return c.body(null, 204);
});

api.post('/connector/activate', async (c) => {
  const db = c.var.db;
  await rate(db, 'activate:' + await digest(c.req.header('CF-Connecting-IP') ?? 'local'), 15);
  const { code, name } = z.object({ code: z.string().regex(/^ta_[0-9a-f]{48}$/u), name: label }).strict().parse(await c.req.json());
  const credential = secret('td_');
  const id = checked(await db.rpc('pair_tally_device', { p_code: await digest(code), p_name: name, p_hash: await digest(credential) }));
  if (!id) fail(401, 'Activation code expired or already used');
  return c.json({ id, credential }, 201);
});
api.post('/connector/companies', async (c) => {
  const { db, actor } = c.var;
  const { names } = z.object({ names: z.array(companyName).max(100) }).strict().parse(await c.req.json());
  checked(await db.rpc('set_tally_companies', { p_device: actor.id, p_names: [...new Set(names)] }));
  return c.body(null, 204);
});
api.post('/connector/logout', async (c) => {
  checked(await c.var.db.from('devices').update({ revoked_at: new Date().toISOString() }).eq('id', c.var.actor.id));
  return c.body(null, 204);
});
api.post('/connector/source-health', async (c) => {
  const { db, actor } = c.var;
  const { tally_status, connector_version } = z.object({
    tally_status: z.enum(['reachable', 'no-company', 'unreachable', 'invalid-response']),
    connector_version: z.string().min(1).max(40).regex(/^[0-9A-Za-z.+-]+$/u),
  }).strict().parse(await c.req.json());
  checked(await db.from('devices').update({ tally_status, connector_version, tally_checked_at: new Date().toISOString() })
    .eq('id', actor.id).eq('organisation_id', actor.organisation).is('revoked_at', null));
  return c.body(null, 204);
});
api.post('/connector/poll', async (c) => {
  const { db, actor } = c.var;
  const capable = c.req.header('X-Tally-Source-Snapshots') === '1';
  const version = c.req.header('X-Tally-Connector-Version');
  checked(await db.from('devices').update({ last_seen_at: new Date().toISOString(), source_snapshots: capable,
    ...(version && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(version) ? { connector_version: version } : {}),
  }).eq('id', actor.id).is('revoked_at', null));
  const [job] = checked(await db.rpc('claim_tally_job', { p_device: actor.id, p_job: null,
    ...(capable && { p_source_snapshots: true }) })) as unknown[];
  return c.json({ job: job ?? null, poll_after_seconds: 60 });
});
api.post('/connector/heartbeat', async (c) => {
  checked(await c.var.db.from('devices').update({ last_seen_at: new Date().toISOString() }).eq('id', c.var.actor.id).is('revoked_at', null));
  return c.body(null, 204);
});
api.post('/connector/jobs/:id/claim', async (c) => {
  const [job] = checked(await c.var.db.rpc('claim_tally_job', {
    p_device: c.var.actor.id, p_job: identifier.parse(c.req.param('id')),
  })) as unknown[];
  if (!job) fail(409, 'Job unavailable');
  return c.json({ job });
});
api.post('/connector/jobs/:id/progress', async (c) => {
  const { status, lease_id } = z.object({ status: z.enum(['processing', 'uploading']), lease_id: identifier }).strict().parse(await c.req.json());
  if (!checked(await c.var.db.rpc('update_tally_job', {
    p_device: c.var.actor.id, p_job: identifier.parse(c.req.param('id')), p_lease: lease_id, p_status: status,
  }))) fail(409, 'Job lease unavailable');
  return c.body(null, 204);
});
api.post('/connector/jobs/:id/fail', async (c) => {
  const { db, actor } = c.var;
  const { lease_id, retry, message } = z.object({ lease_id: identifier, retry: z.boolean().optional(),
    message: z.string().max(500).optional() }).strict().parse(await c.req.json());
  const id = identifier.parse(c.req.param('id'));
  if (!checked(await db.rpc('update_tally_job', {
    p_device: actor.id, p_job: id, p_lease: lease_id, p_status: 'failed', p_message: message ?? null,
  }))) fail(409, 'Job lease unavailable');
  // The connector reports a failure that would repeat, such as dates Tally refuses, so the job is not offered again.
  if (retry === false) {
    checked(await db.from('extraction_jobs').update({ status: 'failed', ...(message && { message }) })
      .eq('id', id).eq('device_id', actor.id).eq('status', 'pending').is('lease_id', null));
  }
  return c.body(null, 204);
});
type JobParameters = { dataset?: string; collection?: unknown; period?: unknown; format?: string };

function parseJson(data: ArrayBuffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}

async function assignedCompany(db: Db, actor: Actor, id: string) {
  const assignment = checked(await db.from('extraction_jobs').select('tally_companies!inner(name)')
    .eq('id', id).eq('device_id', actor.id).returns<{ tally_companies: { name: string } }[]>().maybeSingle());
  return assignment?.tally_companies.name;
}

/** Checks a snapshot against its job: the whole result, or, as a part, one day of the job's voucher range. */
async function verifySnapshot(db: Db, actor: Actor, id: string, parameters: JobParameters, payload: unknown, part: boolean) {
  const params = sourceSnapshotInput.parse({ collection: parameters.collection, period: parameters.period });
  const source = sourceSnapshot.parse(payload);
  const period = part
    ? !!params.period && !!source.period && source.period.from === source.period.to &&
      source.period.from >= params.period.from && source.period.to <= params.period.to
    : source.period?.from === params.period?.from && source.period?.to === params.period?.to;
  if (source.company !== await assignedCompany(db, actor, id) || source.collection !== params.collection ||
      source.sourceType !== sourceCollections[params.collection] || !period ||
      await digest(source.xml) !== source.sha256) fail(400, 'Source snapshot does not match the job');
}

// Only a voucher range of more than one day is captured and uploaded one verified day at a time (see
// packages/tally-engine's voucherDays). Everything else that is too big for one upload - a single day of vouchers,
// or any master collection such as ledgers - travels as opaque byte slices of the one snapshot Tally already
// returned, reassembled and checked whole once every slice has arrived.
function multiDayVoucherSnapshot(parameters: JobParameters) {
  const period = parameters.period as { from?: unknown; to?: unknown } | undefined;
  return parameters.collection === 'vouchers' && !!period &&
    typeof period.from === 'string' && typeof period.to === 'string' && period.from !== period.to;
}

/** Downloads a byte-chunked snapshot's parts, puts them back together in order, and checks the whole result. */
async function verifySnapshotBytes(db: Db, actor: Actor, id: string, parameters: JobParameters, folder: string, lease: string, sizes: number[]) {
  const bucket = db.storage.from('tally-exports');
  const buffers: Uint8Array[] = [];
  for (let offset = 0; offset < sizes.length; offset += 1) {
    const download = await bucket.download(`${folder}/${partFileName(lease, offset + 1)}`);
    if (download.error || !download.data) fail(400, 'Some parts of the result are missing or incomplete');
    buffers.push(new Uint8Array(await download.data.arrayBuffer()));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joinBytes(buffers)));
  } catch {
    fail(400, 'The reassembled snapshot is not valid JSON');
  }
  await verifySnapshot(db, actor, id, parameters, payload, false);
}

/** Checks the index of a parts upload against its job and returns the part sizes it declares. */
async function verifyIndex(db: Db, actor: Actor, id: string, parameters: JobParameters, payload: unknown, folder: string, lease: string) {
  if (parameters.dataset !== 'source-snapshot') {
    const index = datasetIndex.parse(payload);
    if (index.bytes.length !== index.parts || (index.dataset !== undefined && index.dataset !== parameters.dataset)) {
      fail(400, 'Result index does not match the job');
    }
    return index.bytes;
  }
  if (!multiDayVoucherSnapshot(parameters)) {
    const index = snapshotBytesIndex.parse(payload);
    await verifySnapshotBytes(db, actor, id, parameters, folder, lease, index.bytes);
    return index.bytes;
  }
  const params = sourceSnapshotInput.parse({ collection: parameters.collection, period: parameters.period });
  const index = snapshotIndex.parse(payload);
  // Every day of the range is one part, in order, including days without vouchers.
  const days: string[] = [];
  if (params.period) {
    for (let time = Date.parse(params.period.from); time <= Date.parse(params.period.to); time += dayMs) {
      days.push(new Date(time).toISOString().slice(0, 10));
    }
  }
  if (index.company !== await assignedCompany(db, actor, id) || params.collection !== 'vouchers' ||
      index.period.from !== params.period?.from || index.period.to !== params.period?.to ||
      index.parts !== days.length || index.bytes.length !== days.length || index.days.length !== days.length ||
      index.days.some(({ period }, offset) => period.from !== days[offset] || period.to !== days[offset])) {
    fail(400, 'Source snapshot does not match the job');
  }
  return index.bytes;
}

/** Confirms that this attempt uploaded exactly the declared parts, each with its declared size. */
async function verifyParts(db: Db, folder: string, lease: string, bytes: number[]) {
  const files = checked(await db.storage.from('tally-exports').list(folder, { limit: maxParts + 1, search: `${lease}.part-` })) ?? [];
  const sizes = new Map(files.map((file) => [file.name, Number((file.metadata as { size?: unknown } | null)?.size)]));
  if (sizes.size !== bytes.length || bytes.some((size, offset) => sizes.get(partFileName(lease, offset + 1)) !== size)) {
    fail(400, 'Some parts of the result are missing or incomplete');
  }
}

// A result too large for one upload arrives as numbered parts, then an index that completes the job. Dataset parts are
// `{"data":[...]}`; a voucher snapshot part is one day's snapshot, checked like a single-day result.
api.post('/connector/jobs/:id/parts/:part', async (c) => {
  const { db, actor } = c.var;
  const id = identifier.parse(c.req.param('id'));
  const part = z.coerce.number().int().min(1).max(maxParts).parse(c.req.param('part'));
  const lease = identifier.parse(c.req.header('X-Lease-Id'));
  if (c.req.header('Content-Type') !== formats.json) fail(400, 'Incorrect part content type');
  const job = checked(await db.from('extraction_jobs').select('parameters').eq('id', id).eq('device_id', actor.id).maybeSingle());
  if (!job) fail(404, 'Job unavailable');
  if (!job.parameters.dataset) fail(400, 'Only JSON results are uploaded in parts');
  if (!checked(await db.rpc('update_tally_job', { p_device: actor.id, p_job: id, p_lease: lease, p_status: 'uploading' }))) {
    fail(409, 'Job lease unavailable');
  }
  const data = await c.req.arrayBuffer();
  if (job.parameters.dataset === 'source-snapshot') {
    // An opaque byte slice of a master collection or a single big day has no shape of its own to check here; it is
    // only verified once every part is in, by verifySnapshotBytes, when the job's final result index arrives.
    if (multiDayVoucherSnapshot(job.parameters)) await verifySnapshot(db, actor, id, job.parameters, parseJson(data), true);
  } else {
    const bytes = new Uint8Array(data);
    const start = new TextDecoder().decode(bytes.subarray(0, 9));
    const end = new TextDecoder().decode(bytes.subarray(bytes.byteLength - 2));
    if (bytes.byteLength < 11 || start !== '{"data":[' || end !== ']}') fail(400, 'Invalid result part');
  }
  const upload = await db.storage.from('tally-exports').upload(`${actor.organisation}/${id}/${partFileName(lease, part)}`, data,
    { contentType: formats.json, upsert: true });
  if (upload.error) fail(500, 'Upload failed');
  return c.body(null, 204);
});
api.post('/connector/jobs/:id/result', async (c) => {
  const { db, actor } = c.var;
  const id = identifier.parse(c.req.param('id'));
  const lease = identifier.parse(c.req.header('X-Lease-Id'));
  const args = { p_device: actor.id, p_job: id, p_lease: lease };
  const job = checked(await db.from('extraction_jobs').select('company_id,created_by,parameters').eq('id', id).eq('device_id', actor.id).maybeSingle());
  if (!job) fail(404, 'Job unavailable');
  const format = formatSchema.parse(job.parameters.dataset || job.parameters.push ? 'json' : job.parameters.format ?? 'xlsx');
  const contentType = formats[format];
  const folder = `${actor.organisation}/${id}`;
  const path = `${folder}/${lease}.${format}`;
  const bucket = db.storage.from('tally-exports');
  if (c.req.header('Content-Type') !== contentType) fail(400, 'Incorrect result content type');
  const existing = checked(await db.from('export_files').select('object_path').eq('job_id', id).maybeSingle());
  if (existing?.object_path === path) return c.body(null, 204);
  if (!checked(await db.rpc('update_tally_job', { ...args, p_status: 'uploading' }))) fail(409, 'Job lease unavailable');
  const data = await c.req.arrayBuffer();
  if (!data.byteLength || (format === 'xlsx' && (data.byteLength < 4 || new DataView(data).getUint32(0) !== 0x504b0304))) {
    fail(400, 'Invalid export file');
  }
  const declaredParts = c.req.header('X-Tally-Parts');
  if (declaredParts !== undefined) {
    // An index is small; the rows are in the parts already uploaded for this attempt.
    if (!job.parameters.dataset || data.byteLength > 256 * 1024) fail(400, 'Invalid result index');
    const bytes = await verifyIndex(db, actor, id, job.parameters, parseJson(data), folder, lease);
    if (bytes.length !== z.coerce.number().int().min(1).max(maxParts).parse(declaredParts)) fail(400, 'Invalid result index');
    await verifyParts(db, folder, lease, bytes);
  } else if (job.parameters.dataset === 'source-snapshot') {
    await verifySnapshot(db, actor, id, job.parameters, parseJson(data), false);
  }
  const upload = await bucket.upload(path, data, { contentType, upsert: false });
  if (upload.error && (upload.error as { statusCode?: string }).statusCode !== '409') fail(500, 'Upload failed');
  if (!checked(await db.rpc('update_tally_job', { ...args, p_status: 'completed', p_path: path }))) {
    await bucket.remove([path]);
    fail(409, 'Job lease unavailable');
  }
  if (job.parameters.push) {
    // Best-effort: a failure here only means a later push re-resolves this externalId from Tally's own duplicate
    // detection (REMOTEID) instead of the cached identity, not that any data is lost or duplicated.
    const pushedRecords = job.parameters.push.records as
      { externalId: string; collection: string; fields?: { date?: string } }[];
    const collectionOf = new Map(pushedRecords.map((record) => [record.externalId, record.collection]));
    const voucherDateOf = new Map(pushedRecords.map((record) => [record.externalId, record.fields?.date]));
    const outcomes = parseJson(data) as { externalId: string; outcome: string; guid?: string; masterId?: string; message?: string }[];
    // Collections that actually changed in Tally this push, so a fresh snapshot of just those is queued below -
    // otherwise the dashboard/API would keep showing whatever an earlier snapshot captured until someone happens
    // to re-fetch it, even though the record just written is already stale the moment Tally applies it. Vouchers
    // need a date range rather than a bare collection, so their affected days are tracked separately.
    const resyncCollections = new Set<string>();
    const resyncVoucherDates = new Set<string>();
    for (const outcome of outcomes) {
      if (outcome.outcome === 'created' || outcome.outcome === 'altered') {
        const collection = collectionOf.get(outcome.externalId);
        if (collection === 'vouchers') {
          const date = voucherDateOf.get(outcome.externalId);
          if (date) resyncVoucherDates.add(date);
        } else if (collection) resyncCollections.add(collection);
        if (outcome.guid) {
          try {
            await db.rpc('upsert_tally_identity', { p_org: actor.organisation, p_company: job.company_id,
              p_collection: collection, p_external_id: outcome.externalId,
              p_guid: outcome.guid, p_master_id: outcome.masterId ?? null });
          } catch { /* see comment above: a future push falls back to Tally's own REMOTEID duplicate detection */ }
        }
      }
      // Best-effort, same reasoning: if this update is lost, the dashboard draft simply stays 'pushing' until the
      // caller checks the job directly, rather than any outcome being lost.
      try {
        await db.from('tally_record_drafts').update({
          status: outcome.outcome === 'exception' || outcome.outcome === 'unknown' ? 'exception' : 'pushed',
          message: outcome.message ?? null, tally_guid: outcome.guid ?? null, job_id: null,
        }).eq('organisation_id', actor.organisation).eq('company_id', job.company_id)
          .eq('collection', collectionOf.get(outcome.externalId)).eq('external_id', outcome.externalId);
      } catch { /* see comment above */ }
    }
    // Best-effort auto re-sync: queue the same export the dashboard's own "capture snapshot" button would, so the
    // next snapshot already reflects this push. A failure here (e.g. monthly export limit reached) only means the
    // caller falls back to the manual snapshot button, same as before this existed - never a reason to fail the job.
    for (const collection of resyncCollections) {
      try {
        await db.rpc('queue_tally_export', { p_org: actor.organisation, p_company: job.company_id,
          p_actor: job.created_by, p_key: `push-resync:${id}:${collection}`,
          p_params: { dataset: 'source-snapshot', collection } });
      } catch { /* see comment above */ }
    }
    for (const date of resyncVoucherDates) {
      try {
        await db.rpc('queue_tally_export', { p_org: actor.organisation, p_company: job.company_id,
          p_actor: job.created_by, p_key: `push-resync:${id}:vouchers:${date}`,
          p_params: { dataset: 'source-snapshot', collection: 'vouchers', period: { from: date, to: date } } });
      } catch { /* see comment above */ }
    }
  }
  return c.body(null, 204);
});

api.get('/companies', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const role = await membership(db, actor, org, 'companies:read');
  const page = pagination.parse({ limit: c.req.query('limit'), offset: c.req.query('offset') });
  let query = db.from('tally_companies').select('id,name,device_id,write_enabled,devices!inner(revoked_at)')
    .eq('organisation_id', org).eq('enabled', true).is('devices.revoked_at', null);
  if (role === 'member') {
    const grants = checked(await db.from('company_permissions').select('company_id').eq('user_id', actor.id));
    if (!grants?.length) return c.json({ data: [], pagination: page });
    query = query.in('id', grants.map((row) => row.company_id));
  }
  return c.json({ data: checked(await query.order('name').order('id').range(page.offset, page.offset + page.limit - 1)), pagination: page });
});
api.get('/companies/:id', async (c) => {
  const { actor, db } = c.var;
  const id = identifier.parse(c.req.param('id'));
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  await canAccessCompany(db, actor, org, id, 'companies:read');
  const row = checked(await db.from('tally_companies').select('id,name,device_id')
    .eq('organisation_id', org).eq('id', id).eq('enabled', true).maybeSingle());
  if (!row) fail(404, 'Company unavailable');
  return c.json({ data: row });
});
// Only the workspace owner can grant or revoke push access for a company, and only from the dashboard: a scoped
// API key is refused here even with every scope, so a third-party integration can never turn this on for itself.
api.post('/companies/:id/write-access', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  await membership(db, actor, org, undefined, true);
  const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(await c.req.json());
  const changed = checked(await db.from('tally_companies').update({ write_enabled: enabled })
    .eq('id', identifier.parse(c.req.param('id'))).eq('organisation_id', org).eq('enabled', true).select('id'));
  if (!changed?.length) fail(404, 'Company unavailable');
  return c.body(null, 204);
});
async function queueExport(c: Context<{ Bindings: Env; Variables: Variables }>, custom: boolean, preview = false) {
  const { actor, db } = c.var;
  const raw: unknown = await c.req.json();
  const inputSchema = z.object({ organisation_id: identifier.optional(), company_id: identifier,
    period: periodSchema, voucher_type: companyName.default('Receipt'), format: formatSchema.default('xlsx') });
  const input = custom ? inputSchema.extend({ report: reportSchema }).strict().parse(raw) : inputSchema.strict().parse(raw);
  const org = identifier.parse(input.organisation_id ?? actor.organisation);
  const key = z.string().min(8).max(128).parse(c.req.header('Idempotency-Key'));
  if (custom && input.format !== 'xlsx') fail(400, 'Custom reports require XLSX');
  await canAccessCompany(db, actor, org, input.company_id, 'exports:write');
  const id = checked(await db.rpc('queue_tally_export', {
    p_org: org, p_company: input.company_id, p_actor: actor.id, p_key: key,
    p_params: { period: input.period, voucher_type: input.voucher_type, format: preview ? 'json' : input.format,
      ...(preview ? { preview: true } : {}), ...('report' in input ? { report: input.report } : {}) },
  }));
  const current = checked(await db.from('extraction_jobs').select('status').eq('id', id).eq('organisation_id', org).single());
  return c.json({ success: true, job_id: id, status: current?.status }, 202);
}

api.post('/exports', (c) => queueExport(c, false));
api.post('/reports/custom', (c) => queueExport(c, true));
api.post('/reports/custom/preview', (c) => queueExport(c, true, true));

/** Whether a connector reports at least version 1.0.<patch>. Any later minor or major version also qualifies. */
function connectorAtLeast(reported: string | null | undefined, patch: number) {
  const version = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/u.exec(reported ?? '');
  if (!version) return false;
  const [major, minor, current] = version.slice(1).map(Number) as [number, number, number];
  return major > 1 || (major === 1 && (minor > 0 || current >= patch));
}

async function queueDataset(c: Context<{ Bindings: Env; Variables: Variables }>, dataset: (typeof datasets)[number]) {
  const { actor, db } = c.var;
  const organisation = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const company = identifier.parse(c.req.query('company_id'));
  const key = z.string().min(8).max(128).parse(c.req.header('Idempotency-Key'));
  const master = ['ledgers','customer-ledgers','ledger-groups','inventory','stock-groups','cost-centres'].includes(dataset);
  const period = master ? undefined : periodSchema.parse({ from: c.req.query('from'), to: c.req.query('to') });
  const type = companyName.optional().parse(c.req.query('voucher_type'));
  const ledger = dataset === 'bank-transactions' || dataset === 'gst-transactions' ? companyName.parse(c.req.query('ledger')) : undefined;
  await canAccessCompany(db, actor, organisation, company, 'exports:write');
  const detailReport = Object.hasOwn(voucherDetailReports, dataset);
  if (detailReport || Object.hasOwn(additionalNativeReports, dataset)) {
    const assigned = checked(await db.from('tally_companies').select('devices!inner(connector_version,revoked_at)')
      .eq('id', company).eq('organisation_id', organisation).eq('enabled', true)
      .returns<{ devices: { connector_version: string | null; revoked_at: string | null } }[]>().maybeSingle());
    if (!assigned || assigned.devices.revoked_at) fail(409, 'Company unavailable');
    const minimumPatch = dataset === 'stock-movement-detail' ? 7 : detailReport ? 6 : 5;
    if (!connectorAtLeast(assigned.devices.connector_version, minimumPatch)) {
      fail(409, `Install Connector 1.0.${minimumPatch} or newer and synchronise it before fetching this report`);
    }
  }
  const id = checked(await db.rpc('queue_tally_export', {
    p_org: organisation, p_company: company, p_actor: actor.id, p_key: key,
    p_params: { dataset, ...(period ? { period } : {}), ...(type ? { voucher_type: type } : {}), ...(ledger ? { ledger } : {}) },
  }));
  const current = checked(await db.from('extraction_jobs').select('status').eq('organisation_id', organisation).eq('id', id).single());
  return c.json({ success: true, job_id: id, status: current?.status }, 202);
}

for (const dataset of datasets) api.get('/' + dataset, (c) => queueDataset(c, dataset));
api.post('/source-snapshots', async (c) => {
  const { actor, db } = c.var;
  const { organisation_id, company_id, collection, period } = z.object({
    organisation_id: identifier, company_id: identifier, collection: sourceCollection, period: periodSchema.optional(),
  }).strict().parse(await c.req.json());
  await membership(db, actor, organisation_id, undefined, true);
  sourceSnapshotInput.parse({ collection, period });
  const key = z.string().min(8).max(128).parse(c.req.header('Idempotency-Key'));
  const company = checked(await db.from('tally_companies').select('devices!inner(source_snapshots,revoked_at,connector_version)')
    .eq('id', company_id).eq('organisation_id', organisation_id).eq('enabled', true)
    .returns<{ devices: { source_snapshots: boolean; revoked_at: string | null; connector_version: string | null } }[]>().maybeSingle());
  if (!company || company.devices.revoked_at) fail(409, 'Company unavailable');
  if (!company.devices.source_snapshots) fail(409, 'Update the assigned connector and synchronise it before capturing source snapshots');
  // Earlier connectors read one day only and would fail a longer range on every attempt.
  if (period && period.from !== period.to && !connectorAtLeast(company.devices.connector_version, 14)) {
    fail(409, 'Install Connector 1.0.14 or newer and synchronise it before capturing more than one day of vouchers');
  }
  const id = checked(await db.rpc('queue_tally_export', {
    p_org: organisation_id, p_company: company_id, p_actor: actor.id, p_key: key,
    p_params: { dataset: 'source-snapshot', collection, ...(period && { period }) },
  }));
  return c.json({ job_id: id }, 202);
});
api.get('/outstanding', (c) => queueDataset(c, z.enum(['receivables','payables']).default('receivables').parse(c.req.query('kind'))));

api.post('/push/jobs', async (c) => {
  const { actor, db } = c.var;
  const raw: unknown = await c.req.json();
  const input = z.object({ organisation_id: identifier.optional(), company_id: identifier,
    records: pushJobSchema.shape.records }).strict().parse(raw);
  const org = identifier.parse(input.organisation_id ?? actor.organisation);
  const key = z.string().min(8).max(128).parse(c.req.header('Idempotency-Key'));
  await canAccessCompany(db, actor, org, input.company_id, 'push:write');
  // The connector never decides create vs. alter itself: a known externalId is resolved to its Tally GUID here and
  // sent as an alter, so a repeated push is idempotent even if the caller always asks for 'create'.
  const identities = checked(await db.from('tally_record_identity').select('collection,external_id,tally_guid')
    .eq('organisation_id', org).eq('company_id', input.company_id)
    .in('external_id', input.records.map((record) => record.externalId))) ?? [];
  const known = new Map(identities.map((row) => [`${row.collection}:${row.external_id}`, row.tally_guid]));
  const tasks = input.records.map((record) => {
    const guid = known.get(`${record.collection}:${record.externalId}`);
    return guid ? { ...record, action: 'alter', guid } : record;
  });
  const id = checked(await db.rpc('queue_tally_push', {
    p_org: org, p_company: input.company_id, p_actor: actor.id, p_key: key, p_records: tasks,
  }));
  const current = checked(await db.from('extraction_jobs').select('status').eq('id', id).eq('organisation_id', org).single());
  return c.json({ success: true, job_id: id, status: current?.status }, 202);
});
const writableCollection = z.enum(writableCollections);
// A draft is identified by (company, collection, externalId). Saving an edit upserts it; pushing it again after
// Tally has confirmed a GUID resolves to an Alter, the same identity resolution /push/jobs already does.
api.put('/records', async (c) => {
  const { actor, db } = c.var;
  const input = z.object({ organisation_id: identifier.optional(), company_id: identifier,
    collection: writableCollection, external_id: externalId, fields: z.unknown(), known_guid: guidField }).strict()
    .parse(await c.req.json());
  const org = identifier.parse(input.organisation_id ?? actor.organisation);
  await canAccessCompany(db, actor, org, input.company_id, 'push:write');
  const validated = pushRecordSchema.parse({ collection: input.collection, externalId: input.external_id, fields: input.fields });
  // A voucher has no natural matching key the way a named master does, so Tally only alters the record this
  // identifies instead of creating a second one when it is given that voucher's own GUID. Editing a voucher pulled
  // from a snapshot therefore seeds it here, once, from a GUID the caller just read from Tally itself - unlike a
  // master's tally_guid, which this endpoint never sets, since masters resolve safely by name without it.
  const knownGuid = input.collection === 'vouchers' ? input.known_guid : undefined;
  const row = checked(await db.from('tally_record_drafts').upsert({
    organisation_id: org, company_id: input.company_id, collection: input.collection, external_id: input.external_id,
    fields: validated.fields, status: 'draft', message: null, created_by: actor.id,
    ...(knownGuid ? { tally_guid: knownGuid } : {}),
  }, { onConflict: 'organisation_id,company_id,collection,external_id' })
    .select('id,external_id,fields,status,message,tally_guid,updated_at').single());
  return c.json({ data: row });
});
api.get('/records', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const company = identifier.parse(c.req.query('company_id'));
  const collection = writableCollection.parse(c.req.query('collection'));
  await canAccessCompany(db, actor, org, company, 'push:write');
  const page = pagination.parse({ limit: c.req.query('limit'), offset: c.req.query('offset') });
  return c.json({ data: checked(await db.from('tally_record_drafts')
    .select('id,external_id,fields,status,message,tally_guid,updated_at')
    .eq('organisation_id', org).eq('company_id', company).eq('collection', collection)
    .order('updated_at', { ascending: false }).range(page.offset, page.offset + page.limit - 1)), pagination: page });
});
api.get('/records/:id', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const row = checked(await db.from('tally_record_drafts')
    .select('id,company_id,collection,external_id,fields,status,message,tally_guid,job_id')
    .eq('id', identifier.parse(c.req.param('id'))).eq('organisation_id', org).maybeSingle());
  if (!row) fail(404, 'Record unavailable');
  await canAccessCompany(db, actor, org, row.company_id, 'push:write');
  return c.json({ data: row });
});
api.post('/records/:id/push', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const id = identifier.parse(c.req.param('id'));
  const key = z.string().min(8).max(128).parse(c.req.header('Idempotency-Key'));
  const draft = checked(await db.from('tally_record_drafts')
    .select('id,company_id,collection,external_id,fields,tally_guid')
    .eq('id', id).eq('organisation_id', org).maybeSingle());
  if (!draft) fail(404, 'Record unavailable');
  await canAccessCompany(db, actor, org, draft.company_id, 'push:write');
  const task = pushTaskSchema.parse(draft.tally_guid
    ? { collection: draft.collection, externalId: draft.external_id, action: 'alter', fields: draft.fields, guid: draft.tally_guid }
    : { collection: draft.collection, externalId: draft.external_id, action: 'create', fields: draft.fields });
  const jobId = checked(await db.rpc('queue_tally_push', {
    p_org: org, p_company: draft.company_id, p_actor: actor.id, p_key: key, p_records: [task],
  }));
  checked(await db.from('tally_record_drafts').update({ status: 'pushing', job_id: jobId, message: null }).eq('id', id));
  return c.json({ job_id: jobId }, 202);
});

async function getPushJob(db: Db, actor: Actor, org: string, id: string) {
  await membership(db, actor, org, 'push:write');
  const job = checked(await db.from('extraction_jobs').select('id,company_id,status,created_at,expires_at,attempts,message')
    .eq('id', id).eq('organisation_id', org).eq('operation', 'push-records').maybeSingle());
  if (!job) fail(404, 'Job unavailable');
  await canAccessCompany(db, actor, org, job.company_id, 'push:write');
  return job;
}
api.get('/push/jobs/:id', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const job = await getPushJob(db, actor, org, identifier.parse(c.req.param('id')));
  // The result is the per-record outcome array (created/altered/duplicate/exception/unknown), fetched the same way
  // a completed export is: a short-lived signed link, never embedded in this response.
  return c.json({ data: job, outcomes: job.status === 'completed' ? await signedExport(db, job.id) : null });
});

async function getJob(db: Db, actor: Actor, org: string, id: string) {
  await membership(db, actor, org, 'exports:read');
  const job = checked(await db.from('extraction_jobs').select('id,company_id,status,created_at,expires_at,attempts,message,parameters')
    .eq('id', id).eq('organisation_id', org).maybeSingle());
  if (!job) fail(404, 'Job unavailable');
  const { parameters, ...summary } = job;
  if (parameters?.dataset === 'source-snapshot') await membership(db, actor, org, undefined, true);
  await canAccessCompany(db, actor, org, job.company_id, 'exports:read');
  return summary;
}
api.get('/jobs/:id', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  return c.json({ data: await getJob(db, actor, org, identifier.parse(c.req.param('id'))) });
});
api.get('/jobs', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const role = await membership(db, actor, org, 'exports:read');
  const page = pagination.parse({ limit: c.req.query('limit'), offset: c.req.query('offset') });
  const company = identifier.optional().parse(c.req.query('company_id'));
  const sourceOnly = c.req.query('dataset') === 'source-snapshot';
  if (sourceOnly && role !== 'owner') fail(403, 'Workspace owner access required');
  let query = db.from('extraction_jobs').select('id,company_id,status,created_at,expires_at,attempts,message,parameters').eq('organisation_id', org);
  if (company) query = query.eq('company_id', company);
  if (sourceOnly) query = query.eq('parameters->>dataset', 'source-snapshot');
  if (role === 'member') {
    const grants = checked(await db.from('company_permissions').select('company_id').eq('user_id', actor.id));
    if (!grants?.length) return c.json({ data: [], pagination: page });
    query = query.in('company_id', grants.map((row) => row.company_id));
  }
  if (role !== 'owner') query = query.or('parameters->>dataset.is.null,parameters->>dataset.neq.source-snapshot');
  const rows = checked(await query.order('created_at', { ascending: false }).order('id')
    .range(page.offset, page.offset + page.limit - 1));
  return c.json({ data: rows?.map(({ parameters, ...job }) => ({
    ...job,
    dataset: parameters?.dataset ?? null,
    // The dates asked for, so two requests for the same report can be told apart.
    period: parameters?.period ?? null,
    ...(parameters?.dataset === 'source-snapshot' && { collection: parameters.collection }),
    output_format: parameters?.dataset ? 'json' : parameters?.format ?? 'xlsx',
  })) ?? [], pagination: page });
});
api.post('/jobs/:id/cancel', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const job = await getJob(db, actor, org, identifier.parse(c.req.param('id')));
  await canAccessCompany(db, actor, org, job.company_id, 'exports:write');
  const changed = checked(await db.from('extraction_jobs').update({ status: 'cancelled', lease_id: null, lease_expires_at: null })
    .eq('id', job.id).eq('organisation_id', org).in('status', ['pending','claimed','processing','uploading']).select('id'));
  if (!changed?.length) fail(409, 'Job cannot be cancelled');
  return c.body(null, 204);
});
async function signedExport(db: Db, jobId: string) {
  const file = checked(await db.from('export_files').select('object_path,expires_at').eq('job_id', jobId)
    .gt('expires_at', new Date().toISOString()).maybeSingle());
  if (!file) fail(404, 'Export unavailable or expired');
  const lifetime = Math.min(120, Math.floor((Date.parse(file.expires_at) - Date.now()) / 1000));
  if (lifetime < 1) fail(404, 'Export unavailable or expired');
  const link = checked(await db.storage.from('tally-exports').createSignedUrl(file.object_path, lifetime, { download: 'tally-export.' + file.object_path.split('.').at(-1) }));
  return { url: link?.signedUrl, expires_in: lifetime };
}
api.get('/exports/:id', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const job = await getJob(db, actor, org, identifier.parse(c.req.param('id')));
  return c.json(await signedExport(db, job.id));
});
// When an export is a parts index (see packages/types/src/parts.ts), these links download its parts in order.
api.get('/exports/:id/parts', async (c) => {
  const { db, actor } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  const job = await getJob(db, actor, org, identifier.parse(c.req.param('id')));
  const file = checked(await db.from('export_files').select('object_path,expires_at').eq('job_id', job.id)
    .gt('expires_at', new Date().toISOString()).maybeSingle());
  if (!file) fail(404, 'Export unavailable or expired');
  const lifetime = Math.min(120, Math.floor((Date.parse(file.expires_at) - Date.now()) / 1000));
  if (lifetime < 1) fail(404, 'Export unavailable or expired');
  const [, folder = '', lease = ''] = /^(.+)\/([0-9a-f-]{36})\.json$/u.exec(file.object_path) ?? [];
  if (!folder || !lease) return c.json({ urls: [], expires_in: lifetime });
  const bucket = db.storage.from('tally-exports');
  const names = (checked(await bucket.list(folder, { limit: maxParts + 1, search: `${lease}.part-` })) ?? [])
    .map((entry) => entry.name).filter((name) => name.startsWith(`${lease}.part-`)).sort();
  if (!names.length) return c.json({ urls: [], expires_in: lifetime });
  const links = checked(await bucket.createSignedUrls(names.map((name) => `${folder}/${name}`), lifetime)) ?? [];
  if (links.length !== names.length || links.some((link) => link.error || !link.signedUrl)) fail(500, 'Export parts unavailable');
  return c.json({ urls: links.map((link) => link.signedUrl), expires_in: lifetime });
});

api.post('/api-keys', async (c) => {
  const { actor, db } = c.var;
  const input = z.object({ organisation_id: identifier, label, scopes }).strict().parse(await c.req.json());
  await membership(db, actor, input.organisation_id, undefined, true);
  const plan = checked(await db.from('subscriptions').select('subscription_plans!inner(api_access)')
    .eq('organisation_id', input.organisation_id).eq('subscription_plans.api_access', true).maybeSingle());
  if (!plan) fail(403, 'Plan does not include API access');
  const key = secret('tk_');
  const row = checked(await db.from('api_keys').insert({ ...input, secret_hash: await digest(key),
    expires_at: new Date(Date.now() + 90 * 86400000).toISOString() }).select('id,label,scopes,expires_at').single());
  return c.json({ ...row, key }, 201);
});
api.get('/api-keys', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('api_keys').select('id,label,scopes,expires_at,revoked_at')
    .eq('organisation_id', org).limit(100)) });
});
api.delete('/api-keys/:id', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id'));
  await membership(db, actor, org, undefined, true);
  checked(await db.from('api_keys').update({ revoked_at: new Date().toISOString() })
    .eq('organisation_id', org).eq('id', identifier.parse(c.req.param('id'))));
  return c.body(null, 204);
});
api.post('/api-keys/:id/rotate', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id'));
  await membership(db, actor, org, undefined, true);
  const id = identifier.parse(c.req.param('id'));
  const key = secret('tk_');
  const row = checked(await db.from('api_keys').update({ secret_hash: await digest(key),
    expires_at: new Date(Date.now() + 90 * 86400000).toISOString() }).eq('organisation_id', org).eq('id', id)
    .is('revoked_at', null).select('id,label,scopes,expires_at').maybeSingle());
  if (!row) fail(404, 'API key unavailable');
  return c.json({ ...row, key });
});

api.get('/usage', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.query('organisation_id') ?? actor.organisation);
  await membership(db, actor, org, 'exports:read');
  const start = new Date();
  const utcStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)).toISOString();
  const jobs = await db.from('extraction_jobs').select('id', { count: 'exact', head: true }).eq('organisation_id', org).gte('created_at', utcStart);
  const devices = await db.from('devices').select('id', { count: 'exact', head: true }).eq('organisation_id', org).is('revoked_at', null);
  checked(jobs);
  checked(devices);
  const plan = checked(await db.from('subscriptions').select('plan_id,complimentary,device_limit_override,subscription_plans(*)').eq('organisation_id', org).single());
  return c.json({ data: { plan, exports_this_month: jobs.count, active_devices: devices.count, month_start: utcStart } });
});

api.get('/organisations/:org/members', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('organisation_members').select('user_id,role').eq('organisation_id', org).limit(100)) });
});
api.post('/organisations/:org/invitations', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const { companies } = z.object({ companies: z.array(identifier).max(100) }).strict().parse(await c.req.json());
  const ids = [...new Set(companies)];
  if (ids.length) {
    const rows = checked(await db.from('tally_companies').select('id').eq('organisation_id', org).eq('enabled', true).in('id', ids));
    if (rows?.length !== ids.length) fail(400, 'Invalid company selection');
  }
  const code = secret('ti_');
  const expires_at = new Date(Date.now() + 86400000).toISOString();
  checked(await db.from('team_invitations').insert({ secret_hash: await digest(code), organisation_id: org, company_ids: ids, expires_at }));
  return c.json({ code, expires_at }, 201);
});
api.post('/invitations/accept', async (c) => {
  const { actor, db } = c.var;
  if (actor.scopes) fail(403, 'Access denied');
  const { code } = z.object({ code: z.string().regex(/^ti_[0-9a-f]{48}$/u) }).strict().parse(await c.req.json());
  const id = checked(await db.rpc('accept_tally_invite', { p_hash: await digest(code), p_user: actor.id }));
  if (!id) fail(404, 'Invitation expired or already used');
  return c.json({ id });
});
api.delete('/organisations/:org/members/:id', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  if (!checked(await db.rpc('remove_tally_member', { p_org: org, p_user: identifier.parse(c.req.param('id')) }))) fail(404, 'Member unavailable');
  return c.body(null, 204);
});

async function platformAdmin(db: Db, actor: Actor) {
  if (actor.scopes) return false;
  return !!checked(await db.from('platform_admins').select('user_id').eq('user_id', actor.id).maybeSingle());
}
api.get('/profile', async (c) => {
  const { actor, db } = c.var;
  if (actor.scopes) fail(403, 'Access denied');
  const profile = checked(await db.from('profiles').select('display_name').eq('user_id', actor.id).maybeSingle());
  return c.json({ platform_admin: await platformAdmin(db, actor), display_name: profile?.display_name ?? null });
});
api.get('/admin/organisations', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  return c.json({ data: checked(await c.var.db.from('organisations').select('id,name,created_at,subscriptions(plan_id,complimentary,device_limit_override)').order('created_at', { ascending: false }).limit(100)) });
});
api.get('/admin/users', async (c) => {
  const { db, actor } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const page = z.coerce.number().int().min(1).max(10000).default(1).parse(c.req.query('page'));
  const perPage = 25;
  const { data: result, error } = await db.auth.admin.listUsers({ page, perPage });
  if (error) fail(500, 'Could not list workspace users');
  const ids = result.users.map((user) => user.id);
  const memberships = ids.length ? checked(await db.from('organisation_members')
    .select('user_id,role,organisations(id,name,subscriptions(plan_id,complimentary,device_limit_override))').in('user_id', ids)) ?? [] : [];
  const approvals = new Set(ids.length ? (checked(await db.from('pilot_workspace_access').select('user_id').in('user_id', ids)) ?? [])
    .map(({ user_id }) => user_id) : []);
  const configured = pilotAllowedUsers(c.env);
  return c.json({
    data: result.users.map((user) => ({
      id: user.id, email: user.email ?? null, confirmed: !!user.email_confirmed_at, last_sign_in_at: user.last_sign_in_at ?? null,
      pilot_access: !configured || configured.includes(user.id) || approvals.has(user.id),
      pilot_access_managed: !!configured && !configured.includes(user.id),
      memberships: memberships.filter((entry) => entry.user_id === user.id).map(({ role, organisations }) => ({ role, organisation: organisations })),
    })),
    next_page: result.users.length === perPage ? page + 1 : null,
  });
});
api.post('/admin/users/:id/pilot-access', async (c) => {
  const { db, actor } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const id = identifier.parse(c.req.param('id'));
  const { allowed } = z.object({ allowed: z.boolean() }).strict().parse(await c.req.json());
  const configured = pilotAllowedUsers(c.env);
  if (!configured || configured.includes(id)) fail(409, 'Access for this account is configured by deployment');
  if (allowed) checked(await db.from('pilot_workspace_access').upsert({ user_id: id, approved_by: actor.id }));
  else checked(await db.from('pilot_workspace_access').delete().eq('user_id', id));
  return c.body(null, 204);
});
api.get('/admin/plans', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  return c.json({ data: checked(await c.var.db.from('subscription_plans').select('*').order('company_limit')) });
});
api.post('/admin/organisations/:org/plan', async (c) => {
  const { actor, db } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const { plan_id, complimentary, device_limit_override } = z.object({
    plan_id: z.enum(['free','starter','professional','enterprise']),
    complimentary: z.boolean().default(false),
    device_limit_override: z.number().int().min(1).max(100).nullable().default(null),
  }).strict().parse(await c.req.json());
  const changed = checked(await db.rpc('set_tally_entitlements', {
    p_org: identifier.parse(c.req.param('org')), p_plan: plan_id, p_actor: actor.id,
    p_complimentary: complimentary, p_device_limit: device_limit_override,
  }));
  if (!changed) fail(404, 'Organisation unavailable');
  return c.body(null, 204);
});
api.get('/admin/organisations/:org/data', async (c) => {
  const { actor, db } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const org = identifier.parse(c.req.param('org'));
  const { limit, offset } = pagination.parse({ limit: c.req.query('limit'), offset: c.req.query('offset') });
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const [organisation, devices, usage, exports] = await Promise.all([
    db.from('organisations').select('id,name,subscriptions(plan_id,complimentary,device_limit_override,subscription_plans(device_limit,monthly_exports))').eq('id', org).maybeSingle(),
    db.from('devices').select('id,name,last_seen_at,revoked_at').eq('organisation_id', org).order('created_at', { ascending: false }).limit(100),
    db.from('extraction_jobs').select('id', { count: 'exact', head: true }).eq('organisation_id', org).gte('created_at', monthStart),
    db.from('extraction_jobs').select('id,company_id,created_at,tally_companies(name),export_files!inner(expires_at,object_path)')
      .eq('organisation_id', org).eq('status', 'completed').gt('export_files.expires_at', now.toISOString())
      .order('created_at', { ascending: false }).order('id').range(offset, offset + limit - 1),
  ]);
  const workspace = checked(organisation);
  if (!workspace) fail(404, 'Organisation unavailable');
  checked(usage);
  return c.json({ data: { workspace, devices: checked(devices), exports_this_month: usage.count,
    exports: (checked(exports) ?? []).map(({ export_files, ...job }) => {
      const file = Array.isArray(export_files) ? export_files[0] : export_files;
      return { ...job, expires_at: file?.expires_at, format: file?.object_path?.split('.').at(-1) };
    }),
  } });
});
api.post('/admin/organisations/:org/exports/:id', async (c) => {
  const { db, actor } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const org = identifier.parse(c.req.param('org'));
  const id = identifier.parse(c.req.param('id'));
  const { purpose } = z.object({ purpose: z.enum(['view','download']) }).strict().parse(await c.req.json());
  const job = checked(await db.from('extraction_jobs').select('id').eq('id', id).eq('organisation_id', org).eq('status', 'completed').maybeSingle());
  if (!job) fail(404, 'Export unavailable or expired');
  const link = await signedExport(db, job.id);
  checked(await db.from('audit_logs').insert({ organisation_id: org, actor: actor.id,
    action: 'platform.export.' + purpose, details: { job_id: id } }));
  return c.json(link);
});
api.post('/admin/plans/:id', async (c) => {
  const { actor, db } = c.var;
  if (!(await platformAdmin(db, actor))) fail(403, 'Access denied');
  const id = z.enum(['free','starter','professional','enterprise']).parse(c.req.param('id'));
  const plan = z.object({
    company_limit: z.number().int().min(1).max(100), device_limit: z.number().int().min(1).max(100),
    monthly_exports: z.number().int().min(1).max(100_000), api_access: z.boolean(),
    monthly_price_minor: z.number().int().min(0).max(100_000_000), currency: z.string().regex(/^[A-Z]{3}$/u),
  }).strict().parse(await c.req.json());
  checked(await db.from('subscription_plans').update(plan).eq('id', id));
  return c.body(null, 204);
});


api.get('/organisations/:org/templates', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  if (actor.scopes) fail(403, 'Access denied');
  await membership(db, actor, org);
  return c.json({ data: checked(await db.from('report_templates').select('id,name,specification,created_at').eq('organisation_id', org).order('name').limit(100)) });
});
api.post('/organisations/:org/templates', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const plan = checked(await db.from('subscriptions').select('subscription_plans!inner(templates_enabled)')
    .eq('organisation_id', org).eq('subscription_plans.templates_enabled', true).maybeSingle());
  if (!plan) fail(403, 'Plan does not include templates');
  const template = z.object({ name: label, specification: reportSchema }).strict().parse(await c.req.json());
  const result = await db.from('report_templates').insert({ ...template, organisation_id: org }).select('id,name,specification,created_at').single();
  if (result.error?.code === '23505') fail(409, 'Template name already exists');
  return c.json({ data: checked(result) }, 201);
});
api.delete('/organisations/:org/templates/:id', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  checked(await db.from('report_templates').delete().eq('organisation_id', org).eq('id', identifier.parse(c.req.param('id'))));
  return c.body(null, 204);
});
api.get('/organisations/:org/schedules', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('scheduled_reports').select('id,name,company_id,run_every_days,lookback_days,next_run_at,last_outcome')
    .eq('organisation_id', org).order('next_run_at').limit(100)) });
});
api.post('/organisations/:org/schedules', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const plan = checked(await db.from('subscriptions').select('subscription_plans!inner(scheduling_enabled)')
    .eq('organisation_id', org).eq('subscription_plans.scheduling_enabled', true).maybeSingle());
  if (!plan) fail(403, 'Plan does not include scheduled reports');
  const input = z.object({
    name: label, company_id: identifier, run_every_days: z.number().int().min(1).max(31),
    lookback_days: z.number().int().min(1).max(31), voucher_type: companyName.default('Receipt'),
    template_id: identifier.optional(),
  }).strict().parse(await c.req.json());
  const company = checked(await db.from('tally_companies').select('device_id,devices!inner(revoked_at)').eq('organisation_id', org)
    .eq('id', input.company_id).eq('enabled', true).is('devices.revoked_at', null).maybeSingle());
  if (!company) fail(404, 'Company unavailable');
  const template = input.template_id ? checked(await db.from('report_templates').select('specification')
    .eq('organisation_id', org).eq('id', input.template_id).maybeSingle()) : null;
  if (input.template_id && !template) fail(404, 'Template unavailable');
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  tomorrow.setUTCHours(0, 0, 0, 0);
  const row = checked(await db.from('scheduled_reports').insert({
    organisation_id: org, device_id: company.device_id, company_id: input.company_id, created_by: actor.id,
    name: input.name, run_every_days: input.run_every_days, lookback_days: input.lookback_days,
    next_run_at: tomorrow.toISOString(), parameters: { voucher_type: input.voucher_type, ...(template ? { report: template.specification } : {}) },
  }).select('id,next_run_at').single());
  return c.json({ data: row }, 201);
});
api.delete('/organisations/:org/schedules/:id', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  checked(await db.from('scheduled_reports').delete().eq('organisation_id', org).eq('id', identifier.parse(c.req.param('id'))));
  return c.body(null, 204);
});


api.post('/profile', async (c) => {
  const { actor, db } = c.var;
  if (actor.scopes) fail(403, 'Access denied');
  const { display_name } = z.object({ display_name: label }).strict().parse(await c.req.json());
  checked(await db.from('profiles').upsert({ user_id: actor.id, display_name, updated_at: new Date().toISOString() }));
  return c.json({ display_name });
});
api.delete('/profile', async (c) => {
  const { actor, db } = c.var;
  if (actor.scopes || c.req.query('confirm') !== 'delete-account') fail(403, 'Account deletion requires confirmation');
  if (!checked(await db.rpc('delete_tally_account', { p_user: actor.id }))) fail(404, 'Account unavailable');
  return c.body(null, 204);
});
api.delete('/organisations/:org', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const { name } = z.object({ name: label }).strict().parse(await c.req.json());
  const deleted = checked(await db.from('organisations').delete().eq('id', org).eq('name', name).select('id'));
  if (!deleted?.length) fail(409, 'Organisation name did not match');
  return c.body(null, 204);
});
api.get('/organisations/:org/activity', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('audit_logs').select('id,action,actor,created_at')
    .eq('organisation_id', org).order('created_at', { ascending: false }).limit(100)) });
});
api.get('/organisations/:org/support', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  return c.json({ data: checked(await db.from('support_tickets').select('id,subject,status,created_at')
    .eq('organisation_id', org).order('created_at', { ascending: false }).limit(100)) });
});
api.post('/organisations/:org/support', async (c) => {
  const { actor, db } = c.var;
  const org = identifier.parse(c.req.param('org'));
  await membership(db, actor, org, undefined, true);
  const input = z.object({ subject: label, description: z.string().trim().min(1).max(4000) }).strict().parse(await c.req.json());
  const row = checked(await db.from('support_tickets').insert({ ...input, organisation_id: org, created_by: actor.id }).select('id,status').single());
  return c.json({ data: row }, 201);
});
api.get('/announcements', async (c) => {
  if (c.var.actor.scopes) fail(403, 'Access denied');
  const now = new Date().toISOString();
  return c.json({ data: checked(await c.var.db.from('system_announcements').select('id,title,message,starts_at')
    .lte('starts_at', now).gt('ends_at', now).order('starts_at', { ascending: false }).limit(25)) });
});
api.get('/admin/support', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  return c.json({ data: checked(await c.var.db.from('support_tickets').select('id,subject,description,status,created_at')
    .order('created_at', { ascending: false }).limit(100)) });
});
api.post('/admin/support/:id', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  const { status } = z.object({ status: z.enum(['open','in_progress','resolved']) }).strict().parse(await c.req.json());
  checked(await c.var.db.from('support_tickets').update({ status }).eq('id', identifier.parse(c.req.param('id'))));
  return c.body(null, 204);
});
api.post('/admin/announcements', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  const announcement = z.object({ title: label, message: z.string().trim().min(1).max(2000) }).strict().parse(await c.req.json());
  const row = checked(await c.var.db.from('system_announcements').insert(announcement).select('id').single());
  return c.json({ data: row }, 201);
});
api.get('/admin/operations', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  const db = c.var.db;
  const [jobs, devices, files, settings] = await Promise.all([
    db.from('extraction_jobs').select('id,organisation_id,status,attempts,created_at').order('created_at', { ascending: false }).limit(50),
    db.from('devices').select('id', { count: 'exact', head: true }).is('revoked_at', null),
    db.from('export_files').select('job_id', { count: 'exact', head: true }).gt('expires_at', new Date().toISOString()),
    db.from('platform_settings').select('export_retention_hours').eq('id', true).single(),
  ]);
  checked(devices);
  checked(files);
  return c.json({ data: { jobs: checked(jobs), active_devices: devices.count, retained_exports: files.count, settings: checked(settings) } });
});
api.post('/admin/settings', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  const settings = z.object({ export_retention_hours: z.number().int().min(1).max(168) }).strict().parse(await c.req.json());
  checked(await c.var.db.from('platform_settings').update(settings).eq('id', true));
  return c.body(null, 204);
});
api.post('/admin/software-versions', async (c) => {
  if (!(await platformAdmin(c.var.db, c.var.actor))) fail(403, 'Access denied');
  const release = z.object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/u).max(30),
    url: z.url({ protocol: /^https$/u }).max(1000),
  }).strict().parse(await c.req.json());
  checked(await c.var.db.from('software_versions').upsert({ ...release, published_at: new Date().toISOString() }));
  return c.body(null, 204);
});


// Parts are not rows of export_files, so the orphan search returns them. Parts whose index is still retained stay; the
// rest belong to abandoned attempts or expired results. While many retained parts are older than two hours, the search
// returns them first, which only delays the removal of other abandoned uploads until those exports expire.
async function withoutRetainedParts(db: Db, paths: string[], now: string) {
  const indexes = new Map(paths.flatMap((path) => {
    const match = partPath.exec(path);
    return match ? [[path, match[1] + '.json'] as const] : [];
  }));
  if (!indexes.size) return paths;
  const retained = new Set((checked(await db.from('export_files').select('object_path')
    .in('object_path', [...new Set(indexes.values())]).gt('expires_at', now)) ?? []).map((file) => file.object_path));
  return paths.filter((path) => !retained.has(indexes.get(path) ?? ''));
}

export async function cleanup(env: Env) {
  const db = database(env);
  const now = new Date().toISOString();
  checked(await db.rpc('run_tally_schedules'));
  const orphaned = checked(await db.rpc('find_orphan_tally_exports')) as { object_path: string }[];
  const removable = await withoutRetainedParts(db, orphaned.map((file) => file.object_path), now);
  if (removable.length) checked(await db.storage.from('tally-exports').remove(removable));
  const files = checked(await db.from('export_files').select('job_id,object_path').lte('expires_at', now).limit(100));
  if (files?.length) {
    checked(await db.storage.from('tally-exports').remove(files.map((file) => file.object_path)));
    checked(await db.from('export_files').delete().in('job_id', files.map((file) => file.job_id)));
  }
  checked(await db.from('extraction_jobs').update({ status: 'expired', lease_id: null, lease_expires_at: null })
    .lte('expires_at', now).in('status', ['pending','claimed','processing','uploading']));
  checked(await db.from('activation_codes').delete().lte('expires_at', now));
  checked(await db.from('team_invitations').delete().lte('expires_at', now));
  checked(await db.from('usage_logs').delete().lt('window_at', new Date(Date.now() - 86400000).toISOString()));
}

export default { fetch: app.fetch, scheduled: (_event: unknown, env: Env) => cleanup(env) };
