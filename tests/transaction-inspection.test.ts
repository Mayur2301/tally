import assert from 'node:assert/strict';
import { test } from 'node:test';
import { populatedSourceFields, transactionLines, voucherSummary } from '../packages/tally-engine/src/inspection.ts';

test('source field display omits blank branches and preserves populated values', () => {
  const fields = populatedSourceFields({
    BLANK: '  \n ',
    NESTED: { NONE: null, '@_TYPE': 'String', '#text': ' ' },
    EMPTY_LIST: [],
    ZERO: 0,
    BOOLEAN: false,
    FLAG: 'No',
    'NAMES.LIST': ['', { NAME: { '#text': ' Attendance ', '@_TYPE': 'String' } }],
  });
  assert.deepEqual(fields.map(({ name, text }) => [name, text]), [
    ['ZERO', '0'], ['BOOLEAN', 'false'], ['FLAG', 'No'], ['NAMES.LIST', ''],
  ]);
  assert.equal(fields[3]?.children[0]?.name, 'Entry 2');
  assert.equal(fields[3]?.children[0]?.children[0]?.text, 'Attendance');
});

test('voucher inspection preserves each supported nested allocation in its source path', () => {
  const payment = {
    '@_VCHTYPE': 'Payment',
    DATE: '20260409',
    VOUCHERNUMBER: '0007',
    ISOPTIONAL: 'Yes',
    ISCANCELLED: 'No',
    'ALLLEDGERENTRIES.LIST': [
      { LEDGERNAME: 'Bank', 'BANKALLOCATIONS.LIST': [
        { INSTRUMENTNUMBER: '001', AMOUNT: '-200.0000' }, { INSTRUMENTNUMBER: '002', AMOUNT: '-300.0000' },
      ] },
      { LEDGERNAME: 'Supplier', 'BILLALLOCATIONS.LIST': { NAME: 'BILL-1', AMOUNT: '500.00' } },
    ],
    'INVENTORYENTRIESIN.LIST': { STOCKITEMNAME: 'Stock', 'BATCHALLOCATIONS.LIST': { BATCHNAME: 'A', GODOWNNAME: 'Main' } },
    'EMPLOYEEENTRIES.LIST': { NAME: 'Employee', 'PAYHEADALLOCATIONS.LIST': { NAME: 'Basic', AMOUNT: '500.00' } },
    'GSTDETAILS.LIST': { 'RATEDETAILS.LIST': { GSTRATE: '18.00' } },
    'UNRECOGNISED.LIST': { CUSTOMVALUE: 'kept in original source' },
  };
  const summary = voucherSummary(payment);
  assert.equal(summary.type, 'Payment');
  assert.equal(summary.number, '0007');
  assert.equal(summary.optional, true);
  assert.equal(summary.regular, false);
  assert.equal(voucherSummary({}).regular, false);
  const lines = transactionLines(payment);
  assert.deepEqual(lines.get('Bank allocations')?.map(({ path, record }) => [path, record.AMOUNT]), [
    ['/ALLLEDGERENTRIES.LIST[1]/BANKALLOCATIONS.LIST[1]', '-200.0000'],
    ['/ALLLEDGERENTRIES.LIST[1]/BANKALLOCATIONS.LIST[2]', '-300.0000'],
  ]);
  assert.equal(lines.get('Bill allocations')?.[0]?.record.NAME, 'BILL-1');
  assert.equal(lines.get('Stock lines')?.length, 1);
  assert.equal(lines.get('Batches and locations')?.[0]?.record.GODOWNNAME, 'Main');
  assert.equal(lines.get('Payroll and attendance')?.length, 2);
  assert.equal(lines.get('Tax details')?.length, 2);
  assert.equal(payment['UNRECOGNISED.LIST'].CUSTOMVALUE, 'kept in original source');
});
