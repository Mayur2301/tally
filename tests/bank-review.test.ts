import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capturedBankAllocations, matchBankStatement, readBankStatement, verifyBankDate } from '../packages/tally-engine/src/bank-review.ts';

function payment(reference: string, number: string, amount: string, ledger = 'Bank A') {
  return {
    VOUCHERTYPENAME: 'Payment', VOUCHERNUMBER: number, DATE: '20261201',
    'LEDGERENTRIES.LIST': {
      LEDGERNAME: ledger, AMOUNT: amount,
      'BANKALLOCATIONS.LIST': { INSTRUMENTNUMBER: reference, BANKREFERENCE: reference.toLowerCase(), AMOUNT: amount },
    },
  };
}

test('reads quoted CSV statements and rejects invalid rows and ambiguous file layouts', () => {
  assert.deepEqual(readBankStatement('\uFEFFdate,reference,amount\r\n2026-12-01,"A,""B""",-001.2300\r\n'), [
    { date: '2026-12-01', reference: 'A,"B"', amount: '-001.2300' },
  ]);
  assert.throws(() => readBankStatement('date,reference,amount\n2026-02-30,001,20'), /valid YYYY-MM-DD/u);
  assert.throws(() => readBankStatement('date,reference,amount\n2026-12-01,"unclosed,20'), /quoting/u);
  assert.throws(() => readBankStatement('date,reference,amount\n2026-12-01,001,20,extra'), /valid YYYY-MM-DD/u);
  assert.throws(() => readBankStatement('credit,date,debit\n30,2026-12-01,0'), /CSV columns/u);
});

test('bank review matches signed amounts per ledger and flags competing rows and references', () => {
  const allocations = capturedBankAllocations([
    payment('0007', 'P1', '500.0000'),
    payment('0007', 'P2', '500.00', 'Bank B'),
    payment('DUP', 'P3', '500.00'),
    payment('DUP', 'P4', '500.00'),
    payment('REPEAT', 'P5', '90.00'),
    { ...payment('OPTIONAL', 'P6', '15.00'), ISOPTIONAL: 'Yes' },
    { ...payment('CANCELLED', 'P7', '15.00'), ISCANCELLED: 'Yes' },
    payment('INCOMING', 'R1', '-1234.5600'),
  ]);
  const rows = readBankStatement('date,reference,amount\n' +
    ['0007,-500', '0007,500', 'DUP,-500', 'REPEAT,-90', 'repeat,-90.000', 'OPTIONAL,-15', 'CANCELLED,-15',
      'INCOMING,1234.560', '7,-500'].map((entry) => '2026-12-01,' + entry).join('\n'));
  const result = matchBankStatement(rows, allocations, 'Bank A');
  assert.deepEqual(result.map(({ status }) => status),
    ['Candidate match', 'Unmatched', 'Ambiguous', 'Ambiguous', 'Ambiguous', 'Unmatched', 'Unmatched', 'Candidate match', 'Unmatched']);
  assert.equal(result[0]?.candidates[0]?.voucher, 'Payment P1 20261201');
});

test('bank date read-back uses the original voucher GUID and only accepts an unambiguous observed date', () => {
  const source = payment('0007', 'P1', '500');
  const observed = (bankDate: string, guid = 'tally-guid-1') => capturedBankAllocations([{
    ...source, GUID: guid, 'LEDGERENTRIES.LIST': {
      ...source['LEDGERENTRIES.LIST'], 'BANKALLOCATIONS.LIST': {
        ...source['LEDGERENTRIES.LIST']['BANKALLOCATIONS.LIST'], BANKERSDATE: bankDate,
      },
    },
  }]);
  const candidate = observed('')[0]!;
  const statement = { date: '2026-12-02', reference: '0007', amount: '-500.00' };
  assert.equal(verifyBankDate(statement, candidate, observed('20261202')), 'Bank date verified');
  assert.equal(verifyBankDate(statement, candidate, observed('20261203')), 'Bank date differs (2026-12-03)');
  assert.equal(verifyBankDate(statement, candidate, observed('20261202', 'another-guid')), 'Allocation absent in new snapshot');
  assert.equal(verifyBankDate(statement, candidate, observed('20260230')), 'Bank date unavailable');
  assert.equal(verifyBankDate(statement, candidate, [...observed('20261202'), ...observed('20261202')]), 'Read-back ambiguous');
});
