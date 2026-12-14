import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { RefusedRequest, TallyClient, compactRecord } from '../packages/tally-engine/src/index.ts';
import { reportTable } from '../apps/web/src/report-table.ts';
import { fixture, periodResponse, requestText, requestedDay, requestedPeriod, voucherCollection, voucherTypeCollection } from './mock-tally.ts';

const company = 'Synthetic & Co';
// TallyPrime in Educational mode applies only the 1st, 2nd and 31st of a month as a report date.
const educational = (date: string) => /(?:01|02|31)$/u.test(date);
const wrapper = (xml: string) => '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' +
  xml + '</COLLECTION></DATA></BODY></ENVELOPE>';
// Tally exports every empty field and the indentation between tags, so a voucher is mostly blanks.
const voucher = (date: string, type: string, number: string, parent?: string) => `<VOUCHER VCHTYPE="${type}">
    <DATE>${date}</DATE><GUID>guid-${date}-${number}</GUID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME>
    <VOUCHERNUMBER>${number}</VOUCHERNUMBER><NARRATION>   </NARRATION><REFERENCE></REFERENCE><BASICBUYERNAME/>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Customer</LEDGERNAME><AMOUNT>-100.00</AMOUNT><BANKERSDATE></BANKERSDATE>
      <BILLALLOCATIONS.LIST><NAME></NAME><BILLTYPE> </BILLTYPE></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>${parent ?? ''}
  </VOUCHER>`;

async function tally(context: { after: (callback: () => void) => void }, answer: (body: string) => string | undefined) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    requests.push(body);
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    response.end(answer(body) ?? '<ENVELOPE></ENVELOPE>');
  }).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { client: new TallyClient('127.0.0.1', address.port), requests };
}

test('compaction keeps populated values and attributes and drops empty tags and indentation', () => {
  assert.deepEqual(compactRecord({
    DATE: '20260901', NARRATION: '   ', REFERENCE: '', '@_VCHTYPE': 'Sales',
    EMPTY: { '@_TYPE': 'String' },
    'ALLLEDGERENTRIES.LIST': [
      { LEDGERNAME: 'Customer', AMOUNT: '-100.00', BANKERSDATE: '', 'BILLALLOCATIONS.LIST': { NAME: '', BILLTYPE: ' ' } },
      { LEDGERNAME: '', AMOUNT: '' },
    ],
    NOTES: ['', 'kept', '  '],
    AMOUNT: { '#text': '0.0000', '@_TYPE': 'Amount' },
  }), {
    DATE: '20260901', '@_VCHTYPE': 'Sales',
    'ALLLEDGERENTRIES.LIST': [{ LEDGERNAME: 'Customer', AMOUNT: '-100.00' }],
    NOTES: ['kept'],
    AMOUNT: { '#text': '0.0000', '@_TYPE': 'Amount' },
  });
  assert.deepEqual(compactRecord({ A: '', B: { C: ' ' } }), {});
  // Numbers such as an amount of zero are values, not blanks.
  assert.deepEqual(compactRecord({ AMOUNT: '0.0000' }), { AMOUNT: '0.0000' });
});

test('dataset rows are compacted while source snapshots keep every parsed field', async (context) => {
  const { client } = await tally(context, (body) => {
    if (body.includes('<ID>Tally Workspace Period</ID>')) return periodResponse(body);
    if (body.includes('<TYPE>VoucherType</TYPE>')) return voucherTypeCollection([]);
    if (body.includes('<ID>Tally Workspace Vouchers</ID>')) {
      return voucherCollection(requestedDay(body) === '20260901' ? [voucher('20260901', 'Sales', '1')] : []);
    }
    return undefined;
  });
  const sales = await client.dataset(company, 'sales', { from: '2026-09-01', to: '2026-09-02' });
  const rows = sales.data as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row?.VOUCHERNUMBER, '1');
  assert.ok(!('NARRATION' in row!) && !('REFERENCE' in row!) && !('BASICBUYERNAME' in row!), 'empty tags are not carried');
  assert.ok(JSON.stringify(row).length < JSON.stringify(voucher('20260901', 'Sales', '1')).length / 2);
  assert.equal(reportTable(sales).rows[0]?.VOUCHERNUMBER, '1');
  const snapshot = await client.sourceSnapshot(company, 'vouchers', { from: '2026-09-01', to: '2026-09-01' });
  assert.ok('NARRATION' in snapshot.records[0]!, 'a source snapshot keeps the record as Tally sent it');
});

test('a voucher dataset includes the voucher types the company created under the standard type', async (context) => {
  const { client } = await tally(context, (body) => {
    if (body.includes('<ID>Tally Workspace Period</ID>')) return periodResponse(body);
    if (body.includes('<TYPE>VoucherType</TYPE>')) {
      return voucherTypeCollection([['Payment', 'Payment'], ['Voucher Payment', 'Payment'], ['Petty Cash', 'Voucher Payment'],
        ['Sales Order', 'Sales Order'], ['Sales', 'Sales']]);
    }
    if (body.includes('<ID>Tally Workspace Vouchers</ID>')) {
      return voucherCollection(requestedDay(body) !== '20260901' ? [] : [
        voucher('20260901', 'Payment', '1'), voucher('20260901', 'Voucher Payment', '2'), voucher('20260901', 'Petty Cash', '3'),
        voucher('20260901', 'Receipt', '4'), voucher('20260901', 'Sales', '5'), voucher('20260901', 'Sales Order', '6'),
      ]);
    }
    return undefined;
  });
  const range = { from: '2026-09-01', to: '2026-09-01' };
  const numbers = async (dataset: 'payments' | 'sales' | 'vouchers', type?: string) =>
    ((await client.dataset(company, dataset, range, type)).data as Record<string, unknown>[]).map((row) => row.VOUCHERNUMBER);
  assert.deepEqual(await numbers('payments'), ['1', '2', '3'], 'types created under Payment, at any depth');
  assert.deepEqual(await numbers('sales'), ['5'], 'Sales Order is its own standard type');
  assert.deepEqual(await numbers('payments', 'Voucher Payment'), ['2'], 'a named type is matched on its own');
  assert.equal((await numbers('vouchers')).length, 6, 'the Day Book keeps every type');
});

test('a voucher range is snapshotted one day at a time, each day with its own hash', async (context) => {
  const accepted: string[] = [];
  const { client, requests } = await tally(context, (body) => {
    if (body.includes('<ID>Tally Workspace Period</ID>')) return periodResponse(body, educational);
    if (body.includes('<ID>Tally Workspace Vouchers</ID>')) {
      const day = requestedDay(body)!;
      accepted.push(day);
      return voucherCollection(day === '20260910' ? [] : [voucher(day, 'Sales', day.slice(6))]);
    }
    return undefined;
  });
  const days: Awaited<ReturnType<TallyClient['sourceSnapshot']>>[] = [];
  for await (const snapshot of client.voucherSnapshots(company, { from: '2026-09-09', to: '2026-09-11' })) days.push(snapshot);
  assert.deepEqual(days.map((day) => day.period), [
    { from: '2026-09-09', to: '2026-09-09' }, { from: '2026-09-10', to: '2026-09-10' }, { from: '2026-09-11', to: '2026-09-11' },
  ]);
  assert.deepEqual(accepted, ['20260909', '20260910', '20260911']);
  assert.deepEqual(days.map((day) => day.records.length), [1, 0, 1]);
  for (const day of days) {
    assert.equal(day.collection, 'vouchers');
    assert.equal(day.sha256, createHash('sha256').update(day.xml, 'utf8').digest('hex'));
  }
  // Every voucher request is one day, sent with a period Tally accepts, so Tally never builds a large response.
  const vouchers = requests.filter((body) => body.includes('<ID>Tally Workspace Vouchers</ID>'));
  assert.equal(vouchers.length, 3);
  for (const body of vouchers) {
    const { from, to } = requestedPeriod(body);
    assert.ok(educational(from) && educational(to), `${from} to ${to} must be a period Tally accepts`);
  }
  const tooLong = client.voucherSnapshots(company, { from: '2026-08-01', to: '2026-09-01' });
  await assert.rejects(tooLong.next(), (error: unknown) => error instanceof RefusedRequest && /at most 31 days/u.test(error.message));
});

test('a register Tally cannot report for those dates is answered from vouchers read day by day', async (context) => {
  const { client, requests } = await tally(context, (body) => {
    if (body.includes('<ID>Tally Workspace Period</ID>')) return periodResponse(body, educational);
    if (body.includes('<TYPE>VoucherType</TYPE>')) {
      return wrapper('<VOUCHERTYPE NAME="Retail order"><PARENT>Sales Order</PARENT></VOUCHERTYPE>');
    }
    if (body.includes('<ID>Tally Workspace Vouchers</ID>')) {
      const day = requestedDay(body)!;
      return voucherCollection(day === '20260915' ? [
        voucher(day, 'Retail order', '7'), voucher(day, 'Sales', '8'), voucher(day, 'Sales Order', '9'),
      ] : []);
    }
    // Any report request reaching Tally would be answered for the wrong period, which is the failure being avoided.
    throw new Error('A native report must not be requested for dates Tally ignores');
  });
  // Sales orders 1 to 30 September: Tally accepts 1 September but not 30 September.
  const orders = await client.dataset(company, 'sales-orders-report', { from: '2026-09-01', to: '2026-09-30' });
  assert.equal(orders.layout, 'register-vouchers');
  assert.deepEqual(reportTable(orders).rows.map((row) => row.VOUCHERNUMBER), ['7', '9']);
  assert.equal(requests.filter((body) => body.includes('<ID>Tally Workspace Vouchers</ID>')).length, 30);
  assert.ok(requests.every((body) => !body.includes('<ID>Sales Orders</ID>')));
  // A register without stock lines does not request them.
  const receipts = requests.length;
  await client.dataset(company, 'receipt-register', { from: '2026-09-15', to: '2026-09-15' });
  assert.ok(requests.slice(receipts).filter((body) => body.includes('<ID>Tally Workspace Vouchers</ID>'))
    .every((body) => !body.includes('AllInventoryEntries')));
});

test('a report with no voucher equivalent is refused with the dates Tally would accept', async (context) => {
  const { client, requests } = await tally(context, (body) => {
    if (body.includes('<ID>Tally Workspace Period</ID>')) return periodResponse(body, educational);
    throw new Error('Nothing but the period check may reach Tally');
  });
  const refused = (period: { from: string; to: string }) => client.dataset(company, 'trial-balance', period).then(
    () => assert.fail('The report must be refused'), (error: unknown) => error as Error);
  const mid = await refused({ from: '2026-09-10', to: '2026-09-20' });
  assert.ok(mid instanceof RefusedRequest);
  assert.match(mid.message, /did not accept 2026-09-10 to 2026-09-20 as report dates/u);
  assert.match(mid.message, /Educational mode accepts only the 1st, 2nd and 31st of a month\./u);
  assert.match(mid.message, /Request 2026-09-02 to 2026-10-01 instead\./u);
  // A 31-day month closes on the 31st rather than the 1st of the next month.
  assert.match((await refused({ from: '2026-08-10', to: '2026-08-20' })).message, /Request 2026-08-02 to 2026-08-31 instead\./u);
  // The whole message survives to the activity log, which previously cut it at 140 characters.
  assert.ok(mid.message.length > 140);
  assert.ok(requests.every((body) => body.includes('<ID>Tally Workspace Period</ID>') || body.includes('<ID>Tally SaaS Company</ID>')));
  // Nothing can be suggested when Tally accepts no dates at all.
  const none = await tally(context, (body) => body.includes('<ID>Tally Workspace Period</ID>') ? periodResponse(body, () => false) : undefined);
  assert.doesNotMatch((await none.client.dataset(company, 'trial-balance', { from: '2026-09-10', to: '2026-09-20' }).then(
    () => assert.fail('The report must be refused'), (error: unknown) => (error as Error).message)), /instead/u);
});

test('requests that cannot succeed are refused before they reach Tally', async (context) => {
  const { client, requests } = await tally(context, () => undefined);
  const before = requests.length;
  await assert.rejects(client.voucherRecords(company, { from: '2026-01-01', to: '2026-06-30' }),
    (error: unknown) => error instanceof RefusedRequest && /at most 92 days/u.test(error.message));
  await assert.rejects(client.sourceSnapshot(company, 'vouchers', { from: '2026-09-09', to: '2026-09-10' }),
    (error: unknown) => error instanceof RefusedRequest && /one day at a time/u.test(error.message));
  await assert.rejects(client.sourceSnapshot(company, 'ledgers', { from: '2026-09-09', to: '2026-09-09' }),
    (error: unknown) => error instanceof RefusedRequest);
  // Only the company list is read, to choose the company. No period check, voucher or report request is sent.
  assert.ok(requests.slice(before).every((body) => body.includes('<ID>Tally SaaS Company</ID>')),
    'refusals must not send Tally a voucher, period or report request');
});
