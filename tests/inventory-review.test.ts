import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { compareStockRegister, inventoryEvidence } from '../packages/tally-engine/src/inventory-review.ts';
import { TallyClient } from '../packages/tally-engine/src/index.ts';
import { reportTable } from '../apps/web/src/report-table.ts';
import { customerLedgerExport } from '../apps/web/src/customer-ledger-export.ts';
import { fixture, periodResponse } from './mock-tally.ts';

function voucher(type: string, number: string, party = 'Customer', flags = {}) {
  return {
    VOUCHERTYPENAME: type, VOUCHERNUMBER: number, PARTYLEDGERNAME: party, DATE: '20261201',
    'ALLINVENTORYENTRIES.LIST': { STOCKITEMNAME: 'Widget', ACTUALQTY: '3 Nos', BILLEDQTY: '4 Nos',
      'BATCHALLOCATIONS.LIST': [
        { ORDERNO: 'SO-7', GODOWNNAME: 'Main', BATCHNAME: 'A', MFDON: '20261001', EXPIRYDATE: '20271201', ACTUALQTY: '1 Nos' },
        { ORDERNO: 'SO-7', GODOWNNAME: 'Annex', BATCHNAME: 'B', ACTUALQTY: '2 Nos' },
      ] }, ...flags,
  };
}

test('order trace separates party and direction and preserves batches and source quantities', () => {
  const result = inventoryEvidence([
    voucher('Sales Order', '1'), voucher('Delivery Note', '2'), voucher('Sales', '0003'),
    voucher('Purchase', '4'), voucher('Delivery Note', '5', 'Other customer'),
    voucher('Sales', '6', 'Customer', { ISCANCELLED: 'Yes' }),
    voucher('Stock Journal', '7', '', { 'ALLINVENTORYENTRIES.LIST': undefined,
      'INVENTORYENTRIESIN.LIST': { STOCKITEMNAME: 'Finished item', ACTUALQTY: '5 Nos' },
      'INVENTORYENTRIESOUT.LIST': { STOCKITEMNAME: 'Component', ACTUALQTY: '-10 Nos' } }),
  ]);
  const traced = result.orders.find((row) => row.side === 'Sales' && row.party === 'Customer');
  assert.deepEqual(traced?.stages, ['Order', 'Delivery', 'Invoice']);
  assert.equal(traced?.movements.length, 3);
  assert.equal(traced?.status, 'Order captured');
  assert.equal(traced?.movements[2]?.voucher.number, '0003');
  assert.equal(traced?.movements[1]?.batches[0]?.expiry, '20271201');
  assert.deepEqual(traced?.movements[1]?.batches.map(({ actual }) => actual), ['1 Nos', '2 Nos']);
  assert.equal(result.orders.find((row) => row.side === 'Purchase')?.status, 'Order voucher missing from snapshot');
  assert.deepEqual(result.movements.slice(-2).map(({ phase, actual }) => [phase, actual]), [['Stock in','5 Nos'], ['Stock out','-10 Nos']]);
  assert.equal(inventoryEvidence([voucher('Sales Order', '1'), voucher('Sales Order', '2')]).orders[0]?.status, 'Ambiguous order reference');
});

test('stock value comparison flags missing, unobserved and conflicting closing fields', () => {
  const csv = 'item,closing_quantity,closing_value\nWidget,3.0 Nos,100.00\nBlank,1 Nos,0\nOther,1 Nos,10\nDifferent,1 Nos,3';
  const review = compareStockRegister(csv, [
    { NAME: 'Widget', CLOSINGBALANCE: '3 Nos', CLOSINGVALUE: '100.0' },
    { NAME: 'Blank', CLOSINGBALANCE: '1 Nos' },
    { NAME: 'Different', CLOSINGBALANCE: '1 Kg', CLOSINGVALUE: '3' }, { NAME: 'Extra' },
  ]);
  assert.deepEqual(review.result.map(({ status }) => status),
    ['Captured values match', 'Source value unavailable', 'Missing from snapshot', 'Review differences']);
  assert.deepEqual(review.extra, ['Extra']);
});

test('stock and order reports fetch scoped Tally XML and export populated rows', async (context) => {
  const wrapper = (xml: string) => '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' +
    xml + '</COLLECTION></DATA></BODY></ENVELOPE>';
  const range = { from: '2026-04-01', to: '2026-04-30' };
  const entries = '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Widget</STOCKITEMNAME><ACTUALQTY>7 Nos</ACTUALQTY>' +
    '<BATCHALLOCATIONS.LIST><GODOWNNAME>Main</GODOWNNAME><ORDERNO>SO-0017</ORDERNO></BATCHALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>';
  const voucherXml = (type: string, number: string) => '<VOUCHER><DATE>20260401</DATE><GUID>guid-' + number + '</GUID>' +
    '<VOUCHERTYPENAME>' + type + '</VOUCHERTYPENAME><VOUCHERNUMBER>' + number + '</VOUCHERNUMBER>' +
    '<PARTYLEDGERNAME>QA party</PARTYLEDGERNAME><ISCANCELLED>No</ISCANCELLED><ISOPTIONAL>No</ISOPTIONAL>' + entries + '</VOUCHER>';
  const server = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    assert.match(body, /<SVCURRENTCOMPANY TYPE="String">Synthetic &amp; Co<\/SVCURRENTCOMPANY>/u);
    if (body.includes('<ID>Tally Workspace Period</ID>')) return response.end(periodResponse(body));
    if (body.includes('<ID>Tally Workspace Closing Stock</ID>')) {
      assert.match(body, /<SVTODATE TYPE="Date">20260430<\/SVTODATE>/u);
      assert.match(body, /ClosingBalance,ClosingValue,ClosingRate/u);
      return response.end(wrapper('<STOCKITEM NAME="Widget"><CLOSINGBALANCE>20 Nos</CLOSINGBALANCE><CLOSINGVALUE>500.00</CLOSINGVALUE></STOCKITEM>'));
    }
    if (body.includes('<TYPE>VoucherType</TYPE>')) {
      return response.end(wrapper('<VOUCHERTYPE NAME="Retail order"><PARENT>Sales Order</PARENT></VOUCHERTYPE>'));
    }
    if (body.includes('<TYPE>Voucher</TYPE>')) {
      // Vouchers are requested one day at a time. Only the first day has vouchers.
      assert.match(body, /<SVFROMDATE TYPE="Date">(\d{8})<\/SVFROMDATE><SVTODATE TYPE="Date">\1<\/SVTODATE>/u);
      if (!body.includes('<SVFROMDATE TYPE="Date">20260401<')) return response.end(wrapper(''));
      return response.end(wrapper(voucherXml('Retail order', '0017') + voucherXml('Purchase Order', '0018') + voucherXml('Delivery Note', '0019')));
    }
    return response.end('<ENVELOPE></ENVELOPE>');
  }).listen(0, '127.0.0.1');
  context.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new TallyClient('127.0.0.1', address.port);
  const company = 'Synthetic & Co';
  const stock = await client.dataset(company, 'stock-summary', range);
  assert.equal(stock.layout, 'stock-item-balances');
  const stockTable = reportTable(stock);
  assert.equal(compareStockRegister('item,closing_quantity,closing_value\nWidget,20 Nos,500.00', stockTable.rows).result[0]?.status, 'Captured values match');
  const sales = await client.dataset(company, 'sales-orders-report', range);
  assert.deepEqual(reportTable(sales).rows.map((row) => row.VOUCHERNUMBER), ['0017']);
  const purchase = await client.dataset(company, 'purchase-orders-report', range);
  assert.deepEqual(reportTable(purchase).rows.map((row) => row.VOUCHERNUMBER), ['0018']);
  const movement = await client.dataset(company, 'stock-movement-detail', range);
  const movementTable = reportTable(movement);
  assert.equal(movementTable.rows.length, 3);
  const { blob } = await customerLedgerExport('CSV', ['voucherNumber', 'item', 'actual'], movementTable.rows
    .map((row) => [row.voucherNumber!, row.item!, row.actual!]));
  assert.match(await blob.text(), /"0019","Widget","7 Nos"/u);
});

test('order origin references use the captured header when the inventory line has none', () => {
  const order = voucher('Sales Order', '0001', 'Customer', { BASICORDERREF: 'SO-7',
    'ALLINVENTORYENTRIES.LIST': { STOCKITEMNAME: 'Widget', ACTUALQTY: '3 Nos' } });
  const result = inventoryEvidence([order, voucher('Delivery Note', '0002')]);
  assert.equal(result.orders[0]?.order, 'SO-7');
  assert.deepEqual(result.orders[0]?.stages, ['Order', 'Delivery']);
});
