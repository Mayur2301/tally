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
import { fixture } from './mock-tally.ts';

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
    assert.match(body, /<TYPE>Voucher<\/TYPE><FETCH>Date,VoucherTypeName/u);
    assert.match(body, /AllLedgerEntries\.BillAllocations\.\*/u);
    assert.match(body, /AllLedgerEntries\.BankAllocations\.\*/u);
    // Stock lines are requested only on demand: they made one day 3 MiB and hung Tally.
    assert.equal(/AllInventoryEntries/u.test(body), wantInventory);
    assert.doesNotMatch(body, /<FILTER>|<SYSTEM /u);
    assert.match(body, /20260401/u);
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
