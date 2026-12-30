import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import worker from '../apps/api/src/index.ts';
import { PermanentError, readJson, type JsonJob } from '../apps/desktop/src/main/read-json.ts';
import { RefusedRequest, TallyClient } from '../packages/tally-engine/src/index.ts';
import { joinBytes, joinParts, partFileName, partsFormat, splitIntoParts, uploadLimitBytes, type PartsIndex } from '../packages/types/src/parts.ts';
import { fixture, periodResponse, requestText, requestedDay, voucherCollection, voucherTypeCollection } from './mock-tally.ts';

const env = { WEB_ORIGIN: 'https://workspace.example', SUPABASE_URL: 'https://supabase.synthetic.example', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };
const org = crypto.randomUUID();
const device = crypto.randomUUID();
const job = crypto.randomUUID();
const lease = crypto.randomUUID();
const hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
  (byte) => byte.toString(16).padStart(2, '0')).join('');

type Backend = {
  parameters: Record<string, unknown>;
  stored: Map<string, number>;
  bodies: Map<string, Uint8Array>;
  completions: { p_status: string; p_path?: string }[];
  failed: URL[];
  failedPatchBodies: { status: string; message?: string }[];
  failedUpdates: { p_status: string; p_message?: string | null }[];
  existing?: { object_path: string; expires_at: string };
  signed: string[][];
  createdBy: string;
  queuedExports: { p_params: unknown }[];
};

/** A synthetic Supabase for the connector's upload routes: it records what is stored and how the job was updated. */
function backend(t: { after: (callback: () => void) => void }, parameters: Record<string, unknown>): Backend {
  const state: Backend = { parameters, stored: new Map(), bodies: new Map(), completions: [], failed: [],
    failedPatchBodies: [], failedUpdates: [], signed: [], createdBy: crypto.randomUUID(), queuedExports: [] };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // The engine reaches the synthetic Tally on loopback through the same fetch.
    if (url.hostname === '127.0.0.1') return original(input, init);
    if (url.pathname.endsWith('/device_credentials')) return Response.json([{ device_id: device }]);
    if (url.pathname.endsWith('/devices')) return Response.json([{ id: device, organisation_id: org }]);
    if (url.pathname.endsWith('/consume_tally_rate')) return Response.json(true);
    if (url.pathname.endsWith('/export_files')) return Response.json(state.existing ? [state.existing] : []);
    if (url.pathname.endsWith('/extraction_jobs')) {
      if (init?.method === 'PATCH') {
        state.failed.push(url);
        state.failedPatchBodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return Response.json(url.searchParams.get('select')?.includes('parameters')
        ? [{ company_id: org, created_by: state.createdBy, parameters: state.parameters }] : [{ tally_companies: { name: 'Synthetic & Co' } }]);
    }
    if (url.pathname.endsWith('/update_tally_job')) {
      const action = JSON.parse(String(init?.body));
      if (action.p_status === 'completed') state.completions.push(action);
      if (action.p_status === 'failed') state.failedUpdates.push(action);
      return Response.json(true);
    }
    if (url.pathname.endsWith('/upsert_tally_identity')) return Response.json(null);
    if (url.pathname.endsWith('/tally_record_drafts')) return Response.json([]);
    if (url.pathname.endsWith('/queue_tally_export')) {
      const action = JSON.parse(String(init?.body));
      state.queuedExports.push(action);
      return Response.json(crypto.randomUUID());
    }
    if (url.pathname === '/storage/v1/object/list/tally-exports') {
      const { prefix, search } = JSON.parse(String(init?.body));
      assert.equal(prefix, `${org}/${job}`);
      return Response.json([...state.stored].filter(([name]) => name.startsWith(search))
        .map(([name, size]) => ({ name, metadata: { size } })));
    }
    if (url.pathname.startsWith('/storage/v1/object/tally-exports/')) {
      const path = decodeURIComponent(url.pathname.slice('/storage/v1/object/tally-exports/'.length));
      assert.ok(path.startsWith(`${org}/${job}/`), path);
      const name = path.slice(`${org}/${job}/`.length);
      // A GET downloads a part already stored, to put a byte-chunked snapshot back together for verification.
      if (!init?.method || init.method === 'GET') {
        const bytes = state.bodies.get(name);
        return bytes ? new Response(bytes.slice()) : new Response(null, { status: 404 });
      }
      const body = init?.body;
      const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : body instanceof Uint8Array ? body
        : new TextEncoder().encode(String(body));
      state.stored.set(name, bytes.byteLength);
      state.bodies.set(name, bytes);
      return Response.json({ Key: 'saved' });
    }
    throw new Error('Unexpected synthetic request: ' + url.pathname);
  };
  return state;
}

const connector = (path: string, body: BodyInit | Uint8Array, headers: Record<string, string> = {}) => worker.fetch(new Request(
  `https://api.example/api/v1/connector/jobs/${job}/${path}`, {
    method: 'POST', body: body instanceof Uint8Array ? Uint8Array.from(body) : body,
    headers: { Authorization: 'Bearer td_synthetic', 'X-Lease-Id': lease, 'Content-Type': 'application/json', ...headers },
  }), env);

test('a dataset too large for one upload completes from numbered parts and an index', async (t) => {
  const state = backend(t, { dataset: 'sales', period: { from: '2026-08-01', to: '2026-09-01' } });
  const result = { company: 'Synthetic & Co', dataset: 'sales', period: { from: '2026-08-01', to: '2026-09-01' },
    data: Array.from({ length: 60 }, (_, number) => ({ VOUCHERNUMBER: String(number), NARRATION: 'x'.repeat(100) })),
    accounting_status: 'unreconciled' };
  const { index, parts } = splitIntoParts(result, 2500);
  assert.ok(parts.length > 2);
  // A part is accepted for this attempt only, and only when it is rows of a result.
  assert.equal((await connector('parts/1', '{"rows":[]}')).status, 400);
  assert.equal((await connector('parts/1', new TextEncoder().encode('{"data":["unterminated"'))).status, 400);
  assert.equal(state.stored.size, 0, 'an invalid part is not stored');
  assert.equal((await connector('parts/0', parts[0]!)).status, 400);
  assert.equal((await connector('parts/65', parts[0]!)).status, 400);
  for (const [offset, part] of parts.entries()) {
    const stored = await connector(`parts/${offset + 1}`, part);
    assert.equal(stored.status, 204, await stored.text());
  }
  assert.deepEqual([...state.stored].map(([name, size]) => [name, size]),
    parts.map((part, offset) => [partFileName(lease, offset + 1), part.byteLength]));
  // The index finishes the job only when it describes exactly the parts this attempt uploaded.
  const send = (body: unknown, declared = String(parts.length)) => connector('result', JSON.stringify(body), { 'X-Tally-Parts': declared });
  assert.equal((await send({ ...index, bytes: index.bytes.map((size) => size + 1) })).status, 400);
  assert.equal((await send(index, String(parts.length + 1))).status, 400);
  assert.equal((await send({ ...index, parts: parts.length - 1, bytes: index.bytes.slice(1) }, String(parts.length - 1))).status, 400);
  assert.equal((await send({ ...index, dataset: 'purchases' })).status, 400);
  assert.equal((await send({ ...index, format: 'other' })).status, 400);
  assert.equal(state.completions.length, 0);
  const accepted = await send(index);
  assert.equal(accepted.status, 204, await accepted.text());
  assert.deepEqual(state.completions, [{ p_device: device, p_job: job, p_lease: lease, p_status: 'completed',
    p_path: `${org}/${job}/${lease}.json` }]);
  assert.ok(state.stored.has(`${lease}.json`), 'the index is stored as the result');
  assert.ok((state.stored.get(`${lease}.json`) ?? Infinity) < 2048);
});

test('an upload that is missing a part, or has one left from another attempt, does not complete the job', async (t) => {
  const state = backend(t, { dataset: 'sales', period: { from: '2026-08-01', to: '2026-09-01' } });
  const { index, parts } = splitIntoParts({ dataset: 'sales', data: Array.from({ length: 40 }, (_, number) => ({ N: String(number), T: 'x'.repeat(100) })) }, 1500);
  assert.ok(parts.length > 3);
  for (const [offset, part] of parts.entries()) if (offset !== 1) await connector(`parts/${offset + 1}`, part);
  const send = () => connector('result', JSON.stringify(index), { 'X-Tally-Parts': String(parts.length) });
  assert.equal((await send()).status, 400, 'part 2 never arrived');
  // The same sizes under another attempt's file name do not count.
  state.stored.set(partFileName(crypto.randomUUID(), 2), parts[1]!.byteLength);
  assert.equal((await send()).status, 400);
  await connector('parts/2', parts[1]!);
  assert.equal((await send()).status, 204);
  assert.equal(state.completions.length, 1);
});

test('an index is refused for a job that does not upload JSON, and when it is too large', async (t) => {
  const state = backend(t, { period: { from: '2026-09-01', to: '2026-09-30' }, format: 'xlsx' });
  const index: PartsIndex = { format: partsFormat, version: 1, key: 'data', parts: 1, bytes: [20] };
  assert.equal((await connector('parts/1', '{"data":[1]}')).status, 400);
  const body = JSON.stringify({ ...index, padding: 'x'.repeat(300 * 1024) });
  assert.equal((await connector('result', body, { 'X-Tally-Parts': '1' })).status, 400);
  assert.equal(state.completions.length, 0);
  state.parameters = { dataset: 'sales', period: { from: '2026-09-01', to: '2026-09-30' } };
  assert.equal((await connector('result', body, { 'X-Tally-Parts': '1' })).status, 400, 'too large for an index');
  assert.equal(state.completions.length, 0);
});

test('a voucher snapshot of several days arrives as one verified snapshot per day', async (t) => {
  const range = { from: '2026-09-09', to: '2026-09-11' };
  const state = backend(t, { dataset: 'source-snapshot', collection: 'vouchers', period: range });
  const day = async (date: string, extra: Record<string, unknown> = {}) => {
    const xml = `<ENVELOPE><DATE>${date.replaceAll('-', '')}</DATE></ENVELOPE>`;
    return { company: 'Synthetic & Co', collection: 'vouchers', period: { from: date, to: date }, sourceType: 'Voucher',
      xml, sha256: await hex(xml), extractedAt: new Date().toISOString(), mappingVersion: 1, accountingStatus: 'unreconciled',
      records: date === '2026-09-10' ? [] : [{ DATE: date.replaceAll('-', '') }], ...extra };
  };
  const days = [await day('2026-09-09'), await day('2026-09-10'), await day('2026-09-11')];
  // A part must be a verified single day inside the requested range.
  assert.equal((await connector('parts/1', JSON.stringify({ ...days[0], xml: days[0]!.xml + 'altered' }))).status, 400);
  assert.equal((await connector('parts/1', JSON.stringify(await day('2026-09-12')))).status, 400, 'outside the range');
  assert.equal((await connector('parts/1', JSON.stringify({ ...days[0], period: range }))).status, 400, 'not a single day');
  assert.equal((await connector('parts/1', JSON.stringify({ ...days[0], company: 'Other' }))).status, 400);
  assert.equal(state.stored.size, 0);
  for (const [offset, part] of days.entries()) assert.equal((await connector(`parts/${offset + 1}`, JSON.stringify(part))).status, 204);
  const stored = [...state.stored].map(([name, size]) => ({ name, size }));
  const index = { format: partsFormat, version: 1, key: 'records', parts: 3, bytes: stored.map(({ size }) => size),
    company: 'Synthetic & Co', collection: 'vouchers', period: range, sourceType: 'Voucher', extractedAt: new Date().toISOString(),
    mappingVersion: 1, accountingStatus: 'unreconciled',
    days: days.map((part) => ({ period: part.period, sha256: part.sha256, records: part.records.length })) };
  const send = (body: unknown) => connector('result', JSON.stringify(body), { 'X-Tally-Parts': '3' });
  // The index must list every day of the range, in order, including a day without vouchers.
  assert.equal((await send({ ...index, days: [index.days[0], index.days[2], index.days[1]] })).status, 400);
  assert.equal((await send({ ...index, period: { from: '2026-09-09', to: '2026-09-10' } })).status, 400);
  assert.equal((await send({ ...index, company: 'Other' })).status, 400);
  assert.equal((await send({ ...index, days: index.days.slice(0, 2) })).status, 400);
  assert.equal(state.completions.length, 0);
  const accepted = await send(index);
  assert.equal(accepted.status, 204, await accepted.text());
  assert.equal(state.completions.length, 1);
  // A reader joins the days in order, so a range reads like a single snapshot.
  const joined = joinParts(index as PartsIndex, days);
  assert.deepEqual(joined.records, [{ DATE: '20260909' }, { DATE: '20260911' }]);
  assert.deepEqual((joined.days as { records: number }[]).map(({ records }) => records), [1, 0, 1]);
  assert.ok(!('sha256' in joined) && !('xml' in joined), 'a joined range carries one hash per day, not a single one');
});

test('a voucher range is queued for up to 31 days, and only for a connector that reads one day at a time', async (t) => {
  const user = crypto.randomUUID();
  const company = crypto.randomUUID();
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let queued: unknown;
  let version: string | null = '1.0.14';
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/auth/v1/user') return Response.json({ id: user });
    if (url.pathname.endsWith('/consume_tally_rate')) return Response.json(true);
    if (url.pathname.endsWith('/organisation_members')) return Response.json([{ role: 'owner' }]);
    if (url.pathname.endsWith('/tally_companies')) {
      return Response.json([{ devices: { source_snapshots: true, revoked_at: null, connector_version: version } }]);
    }
    if (url.pathname.endsWith('/queue_tally_export')) {
      queued = JSON.parse(String(init?.body)).p_params;
      return Response.json(job);
    }
    throw new Error('Unexpected synthetic request: ' + url.pathname);
  };
  const capture = (from: string, to: string) => worker.fetch(new Request('https://api.example/api/v1/source-snapshots', {
    method: 'POST', headers: { Authorization: 'Bearer synthetic-user-session', 'Content-Type': 'application/json', 'Idempotency-Key': 'snapshot-key' },
    body: JSON.stringify({ organisation_id: org, company_id: company, collection: 'vouchers', period: { from, to } }),
  }), env);
  assert.equal((await capture('2026-08-01', '2026-09-01')).status, 400);
  assert.equal(queued, undefined);
  assert.equal((await capture('2026-09-01', '2026-09-30')).status, 202);
  assert.deepEqual(queued, { dataset: 'source-snapshot', collection: 'vouchers', period: { from: '2026-09-01', to: '2026-09-30' } });
  assert.equal((await capture('2026-08-01', '2026-08-31')).status, 202, 'a 31 day range is the most allowed');
  // Connector 1.0.13 and earlier read one day only, so a longer range would fail on every attempt.
  queued = undefined;
  for (const older of ['1.0.13', '1.0.0', '0.9.9', null]) {
    version = older;
    const refused = await capture('2026-09-09', '2026-09-10');
    assert.equal(refused.status, 409, String(older));
    assert.match(JSON.stringify(await refused.json()), /Install Connector 1\.0\.14 or newer/u);
    assert.equal((await capture('2026-09-09', '2026-09-09')).status, 202, 'one day works with any connector');
  }
  assert.equal(queued !== undefined, true);
  for (const newer of ['1.0.14', '1.0.20', '1.1.0', '2.0.0']) {
    version = newer;
    assert.equal((await capture('2026-09-09', '2026-09-11')).status, 202, newer);
  }
});

test('a completed push queues a fresh snapshot of only what actually changed, as a resync', async (t) => {
  const state = backend(t, { push: { records: [
    { externalId: 'erp-1', collection: 'ledgers' },
    { externalId: 'erp-2', collection: 'vouchers', fields: { date: '2026-09-10' } },
    { externalId: 'erp-3', collection: 'ledgers' },
  ] } });
  const outcomes = [
    { externalId: 'erp-1', outcome: 'created', guid: 'guid-1' },
    { externalId: 'erp-2', outcome: 'altered', guid: 'guid-2' },
    { externalId: 'erp-3', outcome: 'exception', message: 'Tally rejected it' },
  ];
  const done = await connector('result', JSON.stringify(outcomes));
  assert.equal(done.status, 204, await done.text());
  assert.equal(state.queuedExports.length, 2, 'only the changed collections are resynced, not the rejected one');
  assert.deepEqual(state.queuedExports.map((call) => call.p_params),
    [{ dataset: 'source-snapshot', collection: 'ledgers' },
      { dataset: 'source-snapshot', collection: 'vouchers', period: { from: '2026-09-10', to: '2026-09-10' } }]);
  assert.ok(state.queuedExports.every((call) => (call as unknown as { p_actor: string }).p_actor === state.createdBy));
});

test('a failure that would repeat is reported without retry and the job is not offered again', async (t) => {
  const state = backend(t, { dataset: 'sales', period: { from: '2026-09-01', to: '2026-09-30' } });
  assert.equal((await connector('fail', JSON.stringify({ lease_id: lease, message: 'Tally timed out' }))).status, 204);
  assert.equal(state.failed.length, 0, 'an ordinary failure keeps its retries');
  // The reason reaches the job row either way, so the dashboard can show it instead of a bare "failed" status -
  // e.g. the company-not-open message a multi-company setup runs into when it isn't fully loaded in Tally.
  assert.deepEqual(state.failedUpdates.at(-1), { p_device: device, p_job: job, p_lease: lease, p_status: 'failed', p_message: 'Tally timed out' });
  const refused = await connector('fail', JSON.stringify({ lease_id: lease, retry: false, message: '"Wrong Co" is not currently open in Tally' }));
  assert.equal(refused.status, 204);
  assert.equal(state.failed.length, 1);
  const [update] = state.failed;
  // Only this device's job, still waiting to be retried, is closed.
  assert.equal(update?.searchParams.get('id'), 'eq.' + job);
  assert.equal(update?.searchParams.get('device_id'), 'eq.' + device);
  assert.equal(update?.searchParams.get('status'), 'eq.pending');
  assert.equal(update?.searchParams.get('lease_id'), 'is.null');
  assert.equal(state.failedPatchBodies.at(-1)?.message, '"Wrong Co" is not currently open in Tally');
  assert.equal((await connector('fail', JSON.stringify({ lease_id: lease, retry: 'no' }))).status, 400);
});

test('an export stored as parts gives signed links to its parts in order, and only while it is retained', async (t) => {
  const user = crypto.randomUUID();
  const state = backend(t, { dataset: 'sales' });
  const names = [3, 1, 2].map((part) => partFileName(lease, part));
  for (const name of names) state.stored.set(name, 100);
  state.stored.set(partFileName(crypto.randomUUID(), 1), 100);
  state.existing = { object_path: `${org}/${job}/${lease}.json`, expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  const stub = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/auth/v1/user') return Response.json({ id: user });
    if (url.pathname.endsWith('/organisation_members')) return Response.json([{ role: 'owner' }]);
    if (url.pathname.endsWith('/extraction_jobs')) {
      return Response.json([{ id: job, company_id: crypto.randomUUID(), status: 'completed', created_at: new Date().toISOString(),
        expires_at: state.existing?.expires_at, attempts: 1, parameters: { dataset: 'sales' } }]);
    }
    if (url.pathname.endsWith('/export_files')) {
      // A retained export is filtered by its expiry, as the database does.
      return Response.json(state.existing && Date.parse(state.existing.expires_at) > Date.now() ? [state.existing] : []);
    }
    if (url.pathname === '/storage/v1/object/sign/tally-exports') {
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] };
      state.signed.push(paths);
      return Response.json(paths.map((path) => ({ error: null, path, signedURL: `/object/sign/tally-exports/${path}?token=t` })));
    }
    return stub(input, init);
  };
  const get = () => worker.fetch(new Request(`https://api.example/api/v1/exports/${job}/parts?organisation_id=${org}`, {
    headers: { Authorization: 'Bearer synthetic-user-session' },
  }), env);
  const response = await get();
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { urls } = JSON.parse(text) as { urls: string[] };
  assert.equal(urls.length, 3, 'parts of other attempts are not offered');
  assert.deepEqual(state.signed, [[1, 2, 3].map((part) => `${org}/${job}/${partFileName(lease, part)}`)]);
  assert.deepEqual(urls.map((link) => new URL(link).pathname.split('/').at(-1)), [1, 2, 3].map((part) => partFileName(lease, part)));
  assert.ok(urls.every((link) => link.startsWith('https://supabase.synthetic.example/storage/v1/')));
  // An export that is not stored as parts, such as a single file, has none to offer.
  state.stored.clear();
  assert.deepEqual((await (await get()).json() as { urls: string[] }).urls, []);
  state.existing = { object_path: `${org}/${job}/${lease}.json`, expires_at: new Date(Date.now() - 1000).toISOString() };
  assert.equal((await get()).status, 404);
});

test('cleanup keeps the parts of a retained export and removes abandoned and expired ones', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const kept = `${org}/${job}/${lease}`;
  const expiredLease = crypto.randomUUID();
  const abandonedJob = crypto.randomUUID();
  const abandoned = `${org}/${abandonedJob}/${crypto.randomUUID()}`;
  const expired = `${org}/${job}/${expiredLease}`;
  const orphans = [`${kept}.part-0001.json`, `${kept}.part-0002.json`, `${abandoned}.part-0001.json`,
    `${expired}.part-0001.json`, `${org}/${abandonedJob}/${crypto.randomUUID()}.xlsx`];
  const removed: string[][] = [];
  const looked: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/run_tally_schedules')) return Response.json(null);
    if (url.pathname.endsWith('/find_orphan_tally_exports')) return Response.json(orphans.map((object_path) => ({ object_path })));
    if (url.pathname.endsWith('/export_files') && (init?.method ?? 'GET') === 'GET') {
      const filter = url.searchParams.get('object_path');
      if (filter) {
        // Only an index that has not expired retains its parts.
        looked.push(decodeURIComponent(filter));
        return Response.json([{ object_path: `${kept}.json` }]);
      }
      return Response.json([]);
    }
    if (url.pathname === '/storage/v1/object/tally-exports' && init?.method === 'DELETE') {
      removed.push((JSON.parse(String(init.body)) as { prefixes: string[] }).prefixes);
      return Response.json([]);
    }
    if (init?.method === 'PATCH' || init?.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error('Unexpected synthetic request: ' + url.pathname);
  };
  const { cleanup } = await import('../apps/api/src/index.ts');
  await cleanup(env);
  assert.equal(looked.length, 1);
  assert.ok(looked[0]!.includes(`${kept}.json`) && looked[0]!.includes(`${abandoned}.json`) && looked[0]!.includes(`${expired}.json`),
    'each part is traced to the index that owns it: ' + looked[0]);
  assert.ok(!looked[0]!.includes('.part-'), 'indexes are looked up, not parts');
  assert.deepEqual(removed, [[`${abandoned}.part-0001.json`, `${expired}.part-0001.json`, orphans[4]]]);
});

// A day of 4 vouchers with a long narration each. Tally in Educational mode applies only the 1st, 2nd and 31st as dates.
async function educationalTally(t: { after: (callback: () => void) => void }, narration: (day: string) => number, perDay = 4) {
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    if (body.includes('<ID>Tally Workspace Period</ID>')) return response.end(periodResponse(body, (date) => /(?:01|02|31)$/u.test(date)));
    if (body.includes('<TYPE>VoucherType</TYPE>')) return response.end(voucherTypeCollection([]));
    const day = requestedDay(body)!;
    return response.end(voucherCollection(Array.from({ length: perDay }, (_, number) =>
      `<VOUCHER VCHTYPE="Sales"><DATE>${day}</DATE><GUID>guid-${day}-${number}</GUID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>` +
      `<VOUCHERNUMBER>${day.slice(6)}-${number}</VOUCHERNUMBER><NARRATION>${'n'.repeat(narration(day))}</NARRATION></VOUCHER>`)));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return new TallyClient('127.0.0.1', address.port);
}

test('a month of sales larger than one upload travels from Tally to the workspace as parts', async (t) => {
  const range = { from: '2026-08-01', to: '2026-08-31' };
  const tally = await educationalTally(t, () => 80_000);
  const state = backend(t, { dataset: 'sales', period: range });
  const uploaded: number[] = [];
  const spec: JsonJob = { company: 'Synthetic & Co', parameters: { dataset: 'sales', period: range } };
  const read = await readJson(spec, tally, async (part, number) => {
    uploaded.push(number);
    const stored = await connector(`parts/${number}`, part);
    assert.equal(stored.status, 204, await stored.text());
  });
  assert.ok(read);
  assert.ok(read.parts >= 3, `a month of this size needs several parts, got ${read.parts}`);
  assert.deepEqual(uploaded, Array.from({ length: read.parts }, (_, offset) => offset + 1));
  assert.ok(read.bytes.byteLength < 2048, 'only the index is uploaded as the result');
  const done = await connector('result', read.bytes, { 'X-Tally-Parts': String(read.parts) });
  assert.equal(done.status, 204, await done.text());
  assert.equal(state.completions.length, 1);
  const sizes = [...state.bodies].filter(([name]) => name.includes('.part-')).map(([, bytes]) => bytes.byteLength);
  assert.ok(sizes.every((size) => size <= uploadLimitBytes), 'every part fits one upload');
  assert.ok(sizes.reduce((total, size) => total + size, 0) > uploadLimitBytes, 'the month would not have fitted one upload');
  // The workspace reads the parts back, in order, as the one result Tally produced.
  const index = JSON.parse(new TextDecoder().decode(state.bodies.get(`${lease}.json`))) as PartsIndex;
  const parts = [...state.bodies].filter(([name]) => name.includes('.part-')).sort(([a], [b]) => a.localeCompare(b))
    .map(([, bytes]) => JSON.parse(new TextDecoder().decode(bytes)) as unknown);
  const joined = joinParts(index, parts);
  assert.deepEqual(joined, JSON.parse(JSON.stringify(await tally.dataset('Synthetic & Co', 'sales', range))));
  assert.equal((joined.data as unknown[]).length, 31 * 4);
});

test('a result that fits one upload is sent as it is, and a record that cannot fit is a permanent failure', async (t) => {
  const state = backend(t, { dataset: 'sales' });
  const small = await educationalTally(t, () => 100, 2);
  const range = { from: '2026-08-01', to: '2026-08-02' };
  const read = await readJson({ company: 'Synthetic & Co', parameters: { dataset: 'sales', period: range } }, small,
    () => assert.fail('A result that fits one upload is not divided'));
  assert.equal(read?.parts, 0);
  assert.equal(JSON.parse(new TextDecoder().decode(read?.bytes)).data.length, 4);
  assert.equal(state.stored.size, 0);
  // One voucher larger than any upload cannot be divided into smaller parts, and retrying would not help.
  const large = await educationalTally(t, () => uploadLimitBytes + 1000, 1);
  await assert.rejects(readJson({ company: 'Synthetic & Co', parameters: { dataset: 'sales', period: { from: '2026-08-01', to: '2026-08-01' } } },
    large, () => assert.fail('Nothing is uploaded for a record that cannot fit')),
  (error: unknown) => error instanceof PermanentError && /larger than the cloud upload limit/u.test(error.message));
  // A job that is not a dataset or a snapshot is left to the caller.
  assert.equal(await readJson({ company: 'Synthetic & Co', parameters: { period: range } }, small, () => assert.fail('no upload')), undefined);
  await assert.rejects(readJson({ company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot' } }, small, () => assert.fail('no upload')),
    PermanentError);
});

test('a multi-day voucher snapshot is uploaded one verified day at a time and reads back as one snapshot', async (t) => {
  const range = { from: '2026-09-09', to: '2026-09-11' };
  const tally = await educationalTally(t, () => 500, 2);
  const state = backend(t, { dataset: 'source-snapshot', collection: 'vouchers', period: range });
  const spec: JsonJob = { company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot', collection: 'vouchers', period: range } };
  const read = await readJson(spec, tally, async (part, number) => {
    const stored = await connector(`parts/${number}`, part);
    assert.equal(stored.status, 204, await stored.text());
  });
  assert.ok(read);
  assert.equal(read.parts, 3);
  const done = await connector('result', read.bytes, { 'X-Tally-Parts': '3' });
  assert.equal(done.status, 204, await done.text());
  assert.equal(state.completions.length, 1);
  const index = JSON.parse(new TextDecoder().decode(state.bodies.get(`${lease}.json`))) as PartsIndex;
  const days = [1, 2, 3].map((number) => JSON.parse(new TextDecoder().decode(state.bodies.get(partFileName(lease, number)))) as
    { period: { from: string }; sha256: string; records: unknown[] });
  assert.deepEqual(days.map((day) => day.period.from), ['2026-09-09', '2026-09-10', '2026-09-11']);
  const joined = joinParts(index, days);
  assert.equal((joined.records as unknown[]).length, 6);
  assert.deepEqual((joined.days as { sha256: string }[]).map((day) => day.sha256), days.map((day) => day.sha256));
  assert.deepEqual(joined.period, range);
  // A single day is still one ordinary snapshot, uploaded as the result without parts.
  const one = await readJson({ company: 'Synthetic & Co', parameters: { ...spec.parameters, period: { from: '2026-09-09', to: '2026-09-09' } } },
    tally, () => assert.fail('A single day is not divided'));
  assert.equal(one?.parts, 0);
  assert.equal(JSON.parse(new TextDecoder().decode(one?.bytes)).records.length, 2);
});

test('a day of vouchers too large for one upload is a permanent failure, and a long range is refused before reading', async (t) => {
  const range = { from: '2026-09-09', to: '2026-09-10' };
  const huge = await educationalTally(t, () => 3_000_000, 2);
  // The snapshot of a day carries the XML and the records, so it is larger than the vouchers alone.
  await assert.rejects(readJson({ company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot', collection: 'vouchers', period: range } },
    huge, () => Promise.resolve()), (error: unknown) => error instanceof PermanentError && /2026-09-09 are larger than the cloud upload limit/u.test(error.message));
  const tally = await educationalTally(t, () => 10);
  await assert.rejects(readJson({ company: 'Synthetic & Co',
    parameters: { dataset: 'source-snapshot', collection: 'vouchers', period: { from: '2026-08-01', to: '2026-09-15' } } },
  tally, () => assert.fail('Nothing is uploaded for a range that is refused')),
  (error: unknown) => error instanceof RefusedRequest && /at most 31 days/u.test(error.message));
});

test('a master collection too large for one upload is split into opaque byte parts and reconstructed byte-for-byte', async (t) => {
  const sourceXml = (records: string) => '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER>' +
    '<BODY><DATA><COLLECTION>' + records + '</COLLECTION></DATA></BODY></ENVELOPE>';
  // Several thousand ledgers, each with every field, is the real case this guards: the mock stands in with fewer,
  // larger records to reach the same total size without a slow test.
  const filler = 'x'.repeat(500_000);
  const ledgers = Array.from({ length: 20 }, (_, number) =>
    `<LEDGER NAME="Ledger ${number}"><NAME TYPE="String">Ledger ${number}</NAME><PARENT TYPE="String">Sundry Debtors</PARENT>` +
    `<LEDGERCONTACT TYPE="String">${filler}</LEDGERCONTACT></LEDGER>`).join('');
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    return response.end(sourceXml(ledgers));
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const tally = new TallyClient('127.0.0.1', address.port);
  const state = backend(t, { dataset: 'source-snapshot', collection: 'ledgers' });
  const expected = await tally.sourceSnapshot('Synthetic & Co', 'ledgers');
  assert.ok(Buffer.byteLength(JSON.stringify(expected)) > uploadLimitBytes, 'the snapshot must not fit one upload for this test to be meaningful');
  const spec: JsonJob = { company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot', collection: 'ledgers' } };
  const uploaded: number[] = [];
  const read = await readJson(spec, tally, async (part, number) => {
    uploaded.push(number);
    const stored = await connector(`parts/${number}`, part);
    assert.equal(stored.status, 204, await stored.text());
  });
  assert.ok(read);
  assert.ok(read.parts >= 2, `a snapshot of this size needs several parts, got ${read.parts}`);
  assert.deepEqual(uploaded, Array.from({ length: read.parts }, (_, offset) => offset + 1));
  assert.ok(read.bytes.byteLength < 2048, 'only the index is uploaded as the result');
  const index = JSON.parse(new TextDecoder().decode(read.bytes)) as PartsIndex;
  assert.equal(index.key, 'snapshot');
  const done = await connector('result', read.bytes, { 'X-Tally-Parts': String(read.parts) });
  assert.equal(done.status, 204, await done.text());
  assert.equal(state.completions.length, 1);
  // The workspace reads the parts back, in order, as the exact snapshot Tally produced - its raw xml included.
  const parts = Array.from({ length: read.parts }, (_, offset) => state.bodies.get(partFileName(lease, offset + 1))!);
  assert.ok(parts.every(Boolean), 'every part was stored');
  const joined = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joinBytes(parts))) as Record<string, unknown>;
  // extractedAt is stamped independently by each call to sourceSnapshot, so only the rest must match exactly.
  assert.deepEqual({ ...joined, extractedAt: undefined }, { ...JSON.parse(JSON.stringify(expected)), extractedAt: undefined });
});

function ledgerServer(t: { after: (callback: () => void) => void }) {
  const sourceXml = (records: string) => '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER>' +
    '<BODY><DATA><COLLECTION>' + records + '</COLLECTION></DATA></BODY></ENVELOPE>';
  const filler = 'x'.repeat(500_000);
  const ledgers = Array.from({ length: 20 }, (_, number) =>
    `<LEDGER NAME="Ledger ${number}"><NAME TYPE="String">Ledger ${number}</NAME><LEDGERCONTACT TYPE="String">${filler}</LEDGERCONTACT></LEDGER>`).join('');
  return (async () => {
    const server = createServer(async (request, response) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = requestText(chunks);
      if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
      return response.end(sourceXml(ledgers));
    }).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return new TallyClient('127.0.0.1', address.port);
  })();
}

test('a master snapshot whose parts do not reassemble to the job is refused', async (t) => {
  const tally = await ledgerServer(t);
  backend(t, { dataset: 'source-snapshot', collection: 'ledgers' });
  const spec: JsonJob = { company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot', collection: 'ledgers' } };
  const read = await readJson(spec, tally, async (part, number) => {
    // Corrupt the last byte of one part before it reaches storage, so the reassembled snapshot cannot be valid JSON.
    const corrupted = part.slice();
    if (number === 1) corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1]! ^ 0xff);
    const stored = await connector(`parts/${number}`, corrupted);
    assert.equal(stored.status, 204, await stored.text());
  });
  assert.ok(read && read.parts >= 2);
  assert.equal((await connector('result', read.bytes, { 'X-Tally-Parts': String(read.parts) })).status, 400);
});

test('a master snapshot missing a part from this attempt is refused before anything is reassembled', async (t) => {
  const tally = await ledgerServer(t);
  backend(t, { dataset: 'source-snapshot', collection: 'ledgers' });
  const spec: JsonJob = { company: 'Synthetic & Co', parameters: { dataset: 'source-snapshot', collection: 'ledgers' } };
  const read = await readJson(spec, tally, async (part, number) => {
    if (number !== 1) await connector(`parts/${number}`, part);
  });
  assert.ok(read && read.parts >= 2);
  assert.equal((await connector('result', read.bytes, { 'X-Tally-Parts': String(read.parts) })).status, 400);
});
