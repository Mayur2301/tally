import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareGstRegister, gstEvidence, parseGstRegister } from '../packages/tally-engine/src/gst-review.ts';

const header = 'date,voucher_type,voucher_number,gstin,cgst,sgst,igst,cess';
const gstin = '27AAAAA0000A1Z5';
function voucher(number: string, amount = '0.10', overrides: Record<string, unknown> = {}) {
  return {
    VOUCHERTYPENAME: 'Sales', VOUCHERNUMBER: number, DATE: '20261201', PARTYGSTIN: gstin, ISCANCELLED: 'No', ISOPTIONAL: 'No',
    'LEDGERENTRIES.LIST': [{ LEDGERNAME: 'Output CGST', AMOUNT: amount }, { LEDGERNAME: 'Output CGST', AMOUNT: '0.20' }],
    ...overrides,
  };
}

test('GST review reconciles mapped posting values exactly and separates incomplete or conflicting evidence', () => {
  const reference = parseGstRegister(header + '\n' + [
    '0001','0002','missing','duplicate','optional','unknown','invalid','missing-tax-map','wrong-gstin',
  ].map((number) => `2026-12-01,Sales,${number},${gstin},0.300,0,${number === 'missing-tax-map' ? '1.00' : '0'},0`).join('\n'));
  const evidence = gstEvidence([
    voucher('0001'), voucher('0002', '0.1001'), voucher('duplicate'), voucher('duplicate'), voucher('optional', '0.10', { ISOPTIONAL: 'Yes' }),
    voucher('unknown', '0.10', { ISCANCELLED: '' }), voucher('invalid', 'not a decimal'), voucher('missing-tax-map'),
    voucher('wrong-gstin', '0.10', { PARTYGSTIN: '27BBBBB0000B1Z5' }), voucher('extra'),
  ]);
  const review = compareGstRegister(reference, evidence, { cgst: 'Output CGST' });
  assert.deepEqual(review.results.map((row) => row.status), ['Mapped values match', 'Review differences', 'Missing from snapshot',
    'Ambiguous', 'Optional or cancelled', 'Source evidence incomplete', 'Review differences', 'Review differences', 'Review differences']);
  assert.equal(review.results[0]?.actual[0], '0.3');
  assert.equal(review.results[3]?.ordinal, undefined);
  assert.deepEqual(review.results[7]?.notes, ['IGST source amount unavailable']);
  assert.deepEqual(review.results[8]?.notes, ['GSTIN differs']);
  assert.equal(review.extra[0]?.number, 'extra');
  assert.throws(() => compareGstRegister(reference, evidence, { cgst: 'Output CGST', sgst: 'Output CGST' }), /only once/u);
});

test('GST reference import rejects invalid dates, malformed GSTINs and unspecified posting amounts', () => {
  assert.throws(() => parseGstRegister(header + '\n2026-02-30,Sales,1,,0,0,0,0'), /Check register row/u);
  assert.throws(() => parseGstRegister(header + '\n2026-04-01,Sales,1,invalid,0,0,0,0'), /Check register row/u);
  assert.throws(() => parseGstRegister(header + '\n2026-04-01,Sales,1,,0,,0,0'), /Check register row/u);
});
