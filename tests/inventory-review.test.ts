import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareStockRegister, inventoryEvidence } from '../packages/tally-engine/src/inventory-review.ts';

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
