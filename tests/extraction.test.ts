import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';
import { receiptTotals, reconcile, writeWorkbook } from '../packages/report-engine/src/index.ts';
import { receiptCsv } from '../packages/report-engine/src/formats.ts';
import { TallyClient } from '../packages/tally-engine/src/index.ts';
import { fixture, fixtureVouchers, mockTally, periodResponse, requestText, requestedDay, voucherCollection } from './mock-tally.ts';

const period = { from: '2026-04-01', to: '2026-04-30' };
const run = promisify(execFile);

async function start(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return new TallyClient('127.0.0.1', address.port);
}

test('extracts, reconciles and exports a synthetic company over HTTP', async (t) => {
  const server = mockTally();
  t.after(() => server.close());
  const client = await start(server);
  assert.deepEqual(await client.companies(), [{ name: 'Synthetic & Co' }]);
  await assert.rejects(client.extract('Wrong company', period), /not currently open in Tally/);
  const extract = await client.extract('Synthetic & Co', period);
  for (const dataset of ['receipts','ledgers'] as const) {
    const { data } = await client.dataset('Synthetic & Co', dataset, period);
    assert.ok(Array.isArray(data));
    assert.equal(data.length, 2);
  }
  assert.equal(extract.receipts.length, 2);
  assert.equal(extract.receipts[0]?.postings.length, 3);
  assert.equal(extract.receipts[0]?.number, '0007');
  assert.equal(extract.receipts[1]?.cancelled, true);
  const native = JSON.parse(fixture('synthetic-totals.json'));
  reconcile(extract, native);
  assert.throws(() => reconcile(extract, { ...native, totals: [] }), /differ/);

  const folder = await mkdtemp(join(tmpdir(), 'tally-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, 'receipt.xlsx');
  await writeWorkbook(extract, path, native, {
    columns: [{ field: 'date', title: 'Posted' }, { field: 'credit', title: 'Credit' }],
    filter: [{ field: 'ledger', contains: 'customer' }], groupBy: 'ledger',
    aggregate: [{ field: 'credit', method: 'sum' }],
    calculated: [{ title: 'Net', left: 'credit', right: 'debit', operator: 'subtract' }],
  });
  await assert.rejects(writeWorkbook(extract, path), { code: 'EEXIST' });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  assert.equal(workbook.getWorksheet('Receipts')?.getCell('C2').value, '0007');
  assert.deepEqual(workbook.getWorksheet('Receipts')?.getCell('D2').value, new Date('2026-04-05'));
  assert.equal(workbook.getWorksheet('Receipt postings')?.getCell('D2').value, -12.3);
  assert.equal(workbook.getWorksheet('Receipts')?.getCell('H2').value, 12.3);
  assert.equal(workbook.getWorksheet('Allocations')?.getCell('A2').value, workbook.getWorksheet('Receipts')?.getCell('A2').value);
  assert.equal(workbook.getWorksheet('Allocations')?.getCell('F2').value, 'DEMO-REF-1');
  assert.equal(workbook.getWorksheet('Allocations')?.getCell('H2').value, 10.1);
  assert.equal(workbook.getWorksheet('Receipt postings')?.getCell('C3').value, '=Synthetic customer');
  assert.equal(workbook.getWorksheet('Scope')?.getCell('B5').value, 'Matched supplied reference');
  assert.equal(receiptTotals(extract).length, 2);
  assert.match(receiptCsv(extract), /"'=Synthetic customer",10\.10/u);
  assert.deepEqual(workbook.getWorksheet('Custom detail')?.getCell('A2').value, new Date('2026-04-05'));
  assert.equal(workbook.getWorksheet('Custom detail')?.getCell('C2').value, 10.1);
  assert.equal(workbook.getWorksheet('Custom totals')?.getCell('B3').value, 12.3);
});

test('rejects a Tally response containing a document type', async (t) => {
  const server = createServer((_request, response) => response.end('<!DOCTYPE ENVELOPE><ENVELOPE/>'));
  t.after(() => server.close());
  const client = await start(server);
  await assert.rejects(client.companies(), /unsafe Tally XML/);
});

test('reuses the local connection after a temporary outage', async (t) => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  await promisify(reservation.close.bind(reservation))();
  const client = new TallyClient('127.0.0.1', address.port, 2000);
  await assert.rejects(client.companies(), /fetch failed/);
  const server = mockTally();
  t.after(() => server.close());
  server.listen(address.port, '127.0.0.1');
  await once(server, 'listening');
  assert.equal((await client.companies())[0]?.name, 'Synthetic & Co');
});

test('runs the CLI against the synthetic server', async (t) => {
  const server = mockTally();
  await start(server);
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const folder = await mkdtemp(join(tmpdir(), 'tally-cli-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const output = join(folder, 'receipt.xlsx');
  const { stdout } = await run(process.execPath, [
    'apps/local/src/cli.ts', 'export', '--port', String(address.port),
    '--company', 'Synthetic & Co', '--from', period.from, '--to', period.to, '--output', output,
  ]);
  assert.match(stdout, /unreconciled/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(output);
  assert.equal(workbook.getWorksheet('Scope')?.getCell('B5').value, 'Unreconciled');
});

test('deduplicates identical GUIDs and rejects conflicting snapshots', async (t) => {
  const vouchers = fixtureVouchers('20260405');
  const entry = vouchers[0];
  assert.ok(entry);
  let second = entry;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    const day = body.includes('<ID>Tally Workspace Vouchers</ID>') ? requestedDay(body) : undefined;
    response.end(body.includes('<ID>Tally Workspace Period</ID>') ? periodResponse(body)
      : day ? voucherCollection(day === '20260405' ? [...vouchers, second] : [])
        : fixture(body.includes('<ID>Tally SaaS Company</ID>') ? 'companies.xml' : 'ledgers.xml'));
  });
  t.after(() => server.close());
  const client = await start(server);
  assert.equal((await client.extract('Synthetic & Co', period)).receipts.length, 2);
  second = entry.replace('0007', '0008');
  await assert.rejects(client.extract('Synthetic & Co', period), /Conflicting versions/);
});
