import assert from 'node:assert/strict';
import { test } from 'node:test';
import { combineExportSources, moveExportField } from '../apps/web/src/advanced-export-data.ts';
import { reportTable } from '../apps/web/src/report-table.ts';
import { customerLedgerExport } from '../apps/web/src/customer-ledger-export.ts';

test('advanced export appends captures and attaches company data by authorised company ID', () => {
  const sources = [
    { companyId: 'a', company: 'Company', label: 'company', companyMaster: true, rows: [{ STATE: 'Maharashtra' }] },
    { companyId: 'a', company: 'Company', label: 'vouchers', companyMaster: false, rows: [{ NUMBER: '0007' }] },
    { companyId: 'b', company: 'Company', label: 'stock items', companyMaster: false, rows: [{ ITEM: 'Part' }] },
  ];
  assert.equal(combineExportSources(sources, false).rows.length, 3);
  const { rows, fields } = combineExportSources(sources, true);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.['Company details / STATE'], 'Maharashtra');
  assert.equal(rows[0]?.NUMBER, '0007');
  assert.equal(rows[1]?.['Company details / STATE'], undefined);
  assert.equal(rows[1]?.['Export dataset'], 'stock items');
  assert.ok(fields.includes('ITEM'));
  assert.equal(combineExportSources([...sources, sources[0]!], true).rows[0]?.['Company details / STATE'], undefined);
});

test('snapshot fields can be selected and reordered into a formula-safe CSV', async () => {
  const { rows } = reportTable({ records: [{ ID: '007', 'BANK.LIST': { NAME: '=1+1' }, EMPTY: '' }] });
  const keys = moveExportField(['BANK.LIST / NAME', 'ID'], 'ID', -1);
  const { blob } = await customerLedgerExport('CSV', keys, rows.map((row) => keys.map((key) => row[key] ?? '')));
  assert.equal(await blob.text(), '"ID","BANK.LIST / NAME"\r\n"007","\'=1+1"\r\n');
});
