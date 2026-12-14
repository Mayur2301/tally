import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportTable } from '../apps/web/src/report-table.ts';

test('native reports keep repeatable row fields and preserve exact financial strings', () => {
  const table = reportTable({ layout: 'native-xml-tree', data: [{ ENVELOPE: [
    { DSPACCNAME: [{ DSPDISPNAME: [{ '#text': 'Cash' }] }] },
    { DSPACCINFO: [{ AMOUNT: [{ '#text': '9007199254740993.01' }] }] },
    { DSPACCNAME: [{ DSPDISPNAME: [{ '#text': 'Bank' }] }] },
    { DSPACCINFO: [{ AMOUNT: [{ '#text': '0' }] }] },
  ] }] });
  assert.deepEqual(table.columns, ['DSPACCNAME / DSPDISPNAME', 'DSPACCINFO / AMOUNT']);
  assert.deepEqual(table.rows.map((row) => table.columns.map((column) => row[column])),
    [['Cash', '9007199254740993.01'], ['Bank', '0']]);
});

test('report tables handle empty results and keep repeated nested values in separate columns', () => {
  assert.deepEqual(reportTable({ layout: 'native-report-empty', data: [] }).rows, []);
  const table = reportTable({ layout: 'order-vouchers', data: [{
    VOUCHERNUMBER: '0007', 'INVENTORY.LIST': [{ STOCKITEMNAME: 'First' }, { STOCKITEMNAME: 'Second' }],
  }] });
  assert.deepEqual(table.columns, ['VOUCHERNUMBER', 'INVENTORY.LIST / STOCKITEMNAME', 'INVENTORY.LIST / STOCKITEMNAME [2]']);
  assert.deepEqual(Object.values(table.rows[0]!), ['0007', 'First', 'Second']);
});

test('a native report with a single row stays one row instead of one per tag', () => {
  // Tally's Sales Register for a range within one month is one period followed by its totals.
  const month = reportTable({ layout: 'native-xml-tree', data: [{ ENVELOPE: [
    { DSPPERIOD: [{ '#text': 'August' }] },
    { DSPACCINFO: [{ DSPCRAMT: [{ DSPCRAMTA: [{ '#text': '15668923.40' }] }] }, { DSPCLAMT: [{ DSPCLAMTA: [{ '#text': '15668923.40' }] }] }] },
  ] }] });
  assert.equal(month.rows.length, 1);
  assert.equal(month.rows[0]?.DSPPERIOD, 'August');
  assert.equal(month.rows[0]?.['DSPACCINFO / DSPCRAMT / DSPCRAMTA'], '15668923.40');
});
