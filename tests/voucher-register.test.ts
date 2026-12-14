import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupAmount, registerColumns, voucherAmount, voucherRegister } from '../apps/web/src/voucher-register.ts';

// Ledger lines as Tally exports them: a debit is negative. Attributes make values objects.
const line = (ledger: string, amount: string) => ({ LEDGERNAME: ledger, AMOUNT: { '#text': amount, '@_TYPE': 'Amount' } });
const invoice = (number: string, extra: Record<string, unknown> = {}) => ({
  DATE: { '#text': '20260901', '@_TYPE': 'Date' }, VOUCHERTYPENAME: 'Sales', VOUCHERNUMBER: number, PARTYLEDGERNAME: 'Customer & Co',
  ISCANCELLED: 'No', ISOPTIONAL: 'No', REFERENCE: 'PO-7',
  // The party line carries the invoice value; round-off is a separate debit that Tally's register does not add to it.
  'LEDGERENTRIES.LIST': [line('Customer & Co', '-1179.60'), line('Round off', '-0.40'), line('CGST', '90.00'), line('SGST', '90.00')],
  'ALLLEDGERENTRIES.LIST': [line('Customer & Co', '-1179.60'), line('Round off', '-0.40'), line('CGST', '90.00'), line('SGST', '90.00')],
  ...extra,
});

test('a sales register lists one line per voucher with the party amount and totals that skip cancelled and optional', () => {
  const register = voucherRegister({ dataset: 'sales', data: [
    invoice('1'), invoice('2'), invoice('3', { ISCANCELLED: 'Yes' }), invoice('4', { ISOPTIONAL: 'Yes' }),
  ] });
  assert.ok(register);
  assert.deepEqual(register.columns, registerColumns);
  assert.deepEqual(register.rows[0], { Date: '2026-09-01', 'Voucher type': 'Sales', 'Voucher no.': '1', Party: 'Customer & Co',
    Amount: '1179.60', Status: '', Reference: 'PO-7', Narration: '' });
  assert.deepEqual(register.rows.map((row) => row.Status), ['', '', 'Cancelled', 'Optional']);
  assert.deepEqual(register.summary, { vouchers: 4, cancelled: 1, optional: 1, total: '2359.20' });
});

test('a voucher without a party line counts its debit lines, and one list of lines is read', () => {
  const journal = { PARTYLEDGERNAME: '', 'LEDGERENTRIES.LIST': [line('Rent', '-100.25'), line('Fees', '-50'), line('Bank', '150.25')] };
  assert.equal(voucherAmount(journal)?.toFixed(2), '150.25');
  assert.equal(voucherAmount(invoice('1'))?.toFixed(2), '1179.60');
  assert.equal(voucherAmount({ PARTYLEDGERNAME: 'A' }), undefined);
  // A foreign currency line is not a plain number, so no amount or total is guessed.
  const foreign = invoice('9', { 'ALLLEDGERENTRIES.LIST': [line('Customer & Co', '-$100.00 @ 83/$ = -8300.00')], 'LEDGERENTRIES.LIST': [] });
  assert.equal(voucherAmount(foreign), undefined);
  const register = voucherRegister({ dataset: 'sales', data: [invoice('1'), foreign] });
  assert.equal(register?.rows[1]?.Amount, '');
  assert.equal(register?.summary.total, undefined);
});

test('totals appear for one voucher family only, and other results keep their own layout', () => {
  const dayBook = voucherRegister({ dataset: 'vouchers', data: [invoice('1')] });
  assert.equal(dayBook?.rows.length, 1);
  assert.equal(dayBook?.summary.total, undefined, 'the Day Book mixes voucher types');
  assert.equal(voucherRegister({ dataset: 'sales-register', layout: 'register-vouchers', data: [invoice('1')] })?.summary.total, '1179.60');
  for (const other of [
    { dataset: 'ledgers', data: [{ NAME: 'Cash' }] }, { dataset: 'sales', data: [] },
    { dataset: 'sales-register', layout: 'native-xml-tree', data: [{ ENVELOPE: [] }] },
    { dataset: 'stock-movement-detail', layout: 'stock-movements', data: [{ date: '20260901' }] },
    { dataset: 'sales', data: [invoice('1'), { NAME: 'Not a voucher' }] }, null, [],
  ]) assert.equal(voucherRegister(other), undefined, JSON.stringify(other));
});

test('amounts are grouped the Indian way without rounding', () => {
  assert.equal(groupAmount('15668923.40'), '1,56,68,923.40');
  assert.equal(groupAmount('-9273129.09'), '-92,73,129.09');
  assert.equal(groupAmount('999.00'), '999.00');
  assert.equal(groupAmount('9007199254740993.01'), '9,00,71,99,25,47,40,993.01');
  assert.equal(groupAmount(''), '');
});
