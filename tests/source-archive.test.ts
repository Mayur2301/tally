import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { TallyClient } from '../packages/tally-engine/src/index.ts';
import { archiveSource } from '../packages/tally-engine/src/archive.ts';
import { archiveBatches, archiveRecords, compareArchiveBatches } from '../packages/tally-engine/src/archive-reader.ts';
import { fixture, periodResponse, requestedDay, requestedPeriod, voucherCollection } from './mock-tally.ts';

const range = { from: '2026-04-01', to: '2026-04-02' };
const day = { from: '2026-04-01', to: '2026-04-01' };
const sourceXml = (records: string) => '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER>' +
  '<BODY><DATA><COLLECTION>' + records + '</COLLECTION></DATA></BODY></ENVELOPE>';

test('captures date-scoped source XML and preserves nested entries and decimal text', async (context) => {
  const xml = sourceXml('<VOUCHER><DATE>20260401</DATE><GUID>voucher-1</GUID><UDF>नमस्ते</UDF>' +
    '<ALLOCATIONS.LIST><AMOUNT>-12.3400</AMOUNT><EMPTY/></ALLOCATIONS.LIST>' +
    '<ALLOCATIONS.LIST><AMOUNT>0.0000</AMOUNT></ALLOCATIONS.LIST></VOUCHER>');
  let resultXml = xml;
  let wantInventory = false;
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    if (body.includes('<ID>Tally Workspace Period</ID>')) return response.end(periodResponse(body));
    assert.match(body, /<TYPE>Voucher<\/TYPE><FETCH>Date,VoucherTypeName/u);
    assert.match(body, /AllLedgerEntries\.BillAllocations\.\*/u);
    assert.match(body, /AllLedgerEntries\.BankAllocations\.\*/u);
    assert.match(body, /IsCancelled,IsOptional/u);
    // Stock lines are requested only on demand: they roughly double the size of a day.
    assert.equal(/AllInventoryEntries/u.test(body), wantInventory);
    // The day is enforced inside Tally, and the period sent is the day itself when Tally accepts it.
    assert.match(body, /<FILTER>WorkspaceVoucherDay<\/FILTER>/u);
    assert.match(body, / = 20260401<\/SYSTEM>/u);
    assert.deepEqual(requestedPeriod(body), { from: '20260401', to: '20260401' });
    return response.end(resultXml);
  }).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new TallyClient('127.0.0.1', address.port);
  await assert.rejects(client.sourceSnapshot('Synthetic & Co', 'vouchers', range), /one day at a time/u);
  const saved = await client.sourceSnapshot('Synthetic & Co', 'vouchers', day);
  assert.equal(saved.xml, xml);
  assert.equal(saved.sha256, createHash('sha256').update(xml).digest('hex'));
  assert.deepEqual(saved.records[0]?.['ALLOCATIONS.LIST'], [{ AMOUNT: '-12.3400', EMPTY: '' }, { AMOUNT: '0.0000' }]);
  wantInventory = true;
  await client.sourceSnapshot('Synthetic & Co', 'vouchers', day, true);
  wantInventory = false;
  resultXml = sourceXml('<VOUCHER><DATE>20260501</DATE></VOUCHER>');
  await assert.rejects(client.sourceSnapshot('Synthetic & Co', 'vouchers', day), /outside the requested period/u);
});

test('narrows a day that Educational mode ignores, and never sends a period Tally would ignore', async (context) => {
  // TallyPrime in Educational mode applies only the 1st, 2nd and 31st of a month. Any other date is dropped and the
  // request covers every voucher in the company: on a real company 10 Sep returned all 6,888 vouchers of the year.
  let accepts = (date: string) => /(?:01|02|31)$/u.test(date);
  const voucherRequests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    if (body.includes('<ID>Tally Workspace Period</ID>')) return response.end(periodResponse(body, accepts));
    voucherRequests.push(body);
    return response.end(voucherCollection([`<VOUCHER><DATE>${requestedDay(body)}</DATE><GUID>g</GUID></VOUCHER>`]));
  }).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new TallyClient('127.0.0.1', address.port);

  const september = await client.sourceSnapshot('Synthetic & Co', 'vouchers', { from: '2026-09-10', to: '2026-09-10' });
  assert.equal(september.records.length, 1);
  assert.deepEqual(september.period, { from: '2026-09-10', to: '2026-09-10' });
  // September has 30 days, so the accepted period closes on 1 October.
  assert.deepEqual(requestedPeriod(voucherRequests.at(-1)!), { from: '20260902', to: '20261001' });
  assert.equal(requestedDay(voucherRequests.at(-1)!), '20260910');
  await client.sourceSnapshot('Synthetic & Co', 'vouchers', { from: '2026-08-14', to: '2026-08-14' });
  assert.deepEqual(requestedPeriod(voucherRequests.at(-1)!), { from: '20260802', to: '20260831' });
  await client.sourceSnapshot('Synthetic & Co', 'vouchers', { from: '2026-02-15', to: '2026-02-15' });
  assert.deepEqual(requestedPeriod(voucherRequests.at(-1)!), { from: '20260202', to: '20260301' });
  await client.sourceSnapshot('Synthetic & Co', 'vouchers', { from: '2026-08-31', to: '2026-08-31' });
  assert.deepEqual(requestedPeriod(voucherRequests.at(-1)!), { from: '20260831', to: '20260831' });
  // A range is read one day at a time, each within a period Tally accepts.
  const sent = voucherRequests.length;
  assert.equal((await client.voucherRecords('Synthetic & Co', { from: '2026-09-09', to: '2026-09-11' })).length, 3);
  assert.equal(voucherRequests.length, sent + 3);

  accepts = () => false;
  const refused = new TallyClient('127.0.0.1', address.port);
  await assert.rejects(refused.sourceSnapshot('Synthetic & Co', 'vouchers', { from: '2026-09-10', to: '2026-09-10' }),
    /did not accept 2026-09-10/u);
  assert.equal(voucherRequests.length, sent + 3);
  await assert.rejects(refused.dataset('Synthetic & Co', 'trial-balance', { from: '2026-04-01', to: '2026-09-10' }),
    /did not accept 2026-04-01 to 2026-09-10/u);
  assert.equal(voucherRequests.length, sent + 3, 'a refused period must not reach Tally as a report or voucher request');
});

test('SQLite resumes committed batches after failure and records refreshed revisions', async (context) => {
  const temp = await mkdtemp(join(tmpdir(), 'tally-source-'));
  context.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, 'replica.sqlite');
  const calls: string[] = [];
  let failSecond = true;
  let revision = 1;
  const run = (refresh: boolean) => archiveSource({
    file, connection: 'synthetic', company: 'Practice', collection: 'vouchers', dates: range, batchDays: 31, refresh,
    client: { sourceSnapshot: async (company, collection, period) => {
      const from = period!.from;
      calls.push(from + '/' + period!.to);
      if (from !== period!.to) throw new Error('Tally response exceeds 16 MiB');
      if (failSecond && from === range.to) throw new Error('Network offline');
      const xml = sourceXml(`<VOUCHER><REV>${revision}</REV></VOUCHER>`);
      return { company, collection, period, sourceType: 'Voucher', records: [{ REV: String(revision) }], xml,
        sha256: createHash('sha256').update(xml).digest('hex'), extractedAt: new Date().toISOString(),
        mappingVersion: 1, accountingStatus: 'unreconciled' };
    } },
  });
  await assert.rejects(run(false), /Network offline/u);
  failSecond = false;
  calls.length = 0;
  assert.deepEqual(await run(false), { fetched: 1, reused: 1, records: 2 });
  assert.deepEqual(calls, [range.to + '/' + range.to]);
  await run(true);
  revision++;
  await run(true);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('select count(*) as n from source_snapshots').get()?.n, 4);
    assert.equal(db.prepare('select count(*) as n from source_records').get()?.n, 4);
  } finally { db.close(); }
});

test('archive cursors preserve payloads and comparison reports ambiguous and missing GUIDs separately', async (context) => {
  const temp = await mkdtemp(join(tmpdir(), 'tally-archive-reader-'));
  context.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, 'replica.sqlite');
  const nested = { GUID: { '#text': 'same', '@_TYPE': 'String' }, NAME: 'North & Co', BANK: [{ IFSC: '001' }] };
  const before = [nested, { GUID: 'renamed', NAME: 'Original' }, { GUID: 'old' },
    { GUID: 'duplicate' }, { GUID: 'duplicate' }, { NAME: 'Missing identity' }];
  const after = [nested, { GUID: 'renamed', NAME: 'Current' }, { GUID: 'new' },
    { GUID: 'duplicate' }, { GUID: { '#text': 4 } }];
  const save = (records: Record<string, unknown>[], company = 'Practice') => archiveSource({
    file, connection: 'synthetic', company, collection: 'ledgers', batchDays: 31, refresh: true,
    client: { sourceSnapshot: async (selected, collection, period) => {
      const xml = sourceXml(records === before ? '<REV>1</REV>' : '<REV>2</REV>');
      return { company: selected, collection, period, sourceType: 'Ledger', records, xml,
        sha256: createHash('sha256').update(xml).digest('hex'), extractedAt: new Date().toISOString(),
        mappingVersion: 1, accountingStatus: 'unreconciled' };
    } },
  });
  await save(before);
  await save(after);
  await save(after, 'Other');
  const list = archiveBatches(file, { company: 'Practice', limit: 1 });
  assert.equal(list.next, 1);
  assert.equal(list.data[0]?.current, 0);
  const next = archiveBatches(file, { company: 'Practice', after: list.next, limit: 1 });
  assert.equal(next.data[0]?.id, 2);
  assert.equal(next.data[0]?.current, 1);
  assert.equal(next.next, null);
  const first = archiveRecords(file, 1, { limit: 1 });
  assert.deepEqual(first.data, [{ ordinal: 1, sourceGuid: 'same', record: nested }]);
  assert.equal(first.next, 1);
  assert.deepEqual(archiveRecords(file, 1, { after: 1, search: 'ORIGINAL' }).data,
    [{ ordinal: 2, sourceGuid: 'renamed', record: before[1] }]);
  assert.throws(() => archiveRecords(file, 1, { limit: 201 }), /Page size/u);
  assert.deepEqual(compareArchiveBatches(file, 1, 2), {
    before: 1, after: 2, added: 1, changed: 1, unchanged: 1, missingFromLaterSnapshot: 1,
    ambiguous: 1, unidentifiedBefore: 1, unidentifiedAfter: 1,
  });
  assert.throws(() => compareArchiveBatches(file, 1, 3), /same connection, company/u);
});
