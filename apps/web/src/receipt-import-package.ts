import { Decimal } from 'decimal.js';

type Sheet = { columns: string[]; rows: string[][] };
type Kind = 'text' | 'date' | 'decimal' | 'boolean' | 'integer';
type Column = readonly [name: string, kind: Kind, source?: string];

const receipts: Column[] = [
  ['company_id', 'text'], ['voucher_guid', 'text', 'GUID'], ['master_id', 'text', 'Master ID'],
  ['voucher_number', 'text', 'Voucher number'], ['voucher_date', 'date', 'Date'],
  ['voucher_type', 'text', 'Type'], ['cancelled', 'boolean', 'Cancelled'], ['optional', 'boolean', 'Optional'],
  ['receipt_amount', 'decimal', 'Amount'], ['debit_ledgers', 'text', 'Debit ledgers'],
  ['credit_ledgers', 'text', 'Credit ledgers'],
];
const allocations: Column[] = [
  ['company_id', 'text'], ['voucher_guid', 'text', 'GUID'], ['voucher_number', 'text', 'Voucher number'],
  ['voucher_date', 'date', 'Date'], ['posting_line', 'integer', 'Posting line'], ['allocation_line', 'integer'],
  ['ledger', 'text', 'Ledger'], ['bill_reference', 'text', 'Bill reference'],
  ['allocation_type', 'text', 'Allocation type'], ['signed_amount', 'decimal', 'Signed amount'],
];

function sourceRows(sheet: Sheet, columns: Column[]) {
  const indexes = columns.filter(([, , source]) => source !== undefined).map(([, kind, source]) => {
    const index = sheet.columns.indexOf(source!);
    if (index < 0) throw new Error('Request a new XLSX receipt export using connector 1.0.1 or later.');
    return { index, kind };
  });
  return sheet.rows.map((row) => indexes.map(({ index, kind }) => {
    const value = row[index] ?? '';
    if (kind === 'decimal' && value) {
      if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value)) {
        throw new Error('An amount in this workbook is incompatible with the SQL export.');
      }
      const amount = new Decimal(value);
      if (!amount.isFinite() || Math.abs(amount.e) > 220) throw new Error('An amount is outside the supported decimal range.');
      return amount.toFixed();
    }
    if (kind === 'date' && !/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw new Error('A voucher date is missing or invalid.');
    if (kind === 'integer' && !/^[1-9]\d*$/u.test(value)) throw new Error('An allocation posting line is invalid.');
    if (kind === 'boolean') {
      const flag = value.toLowerCase();
      if (flag !== 'true' && flag !== 'false') throw new Error('A voucher flag is missing or invalid.');
      return flag;
    }
    return value;
  }));
}

function csv(columns: Column[], rows: string[][]) {
  const quote = (value: string) => value === '' ? '' : '"' + value.replaceAll('"', '""') + '"';
  return [columns.map(([name]) => name).join(','), ...rows.map((row) => row.map(quote).join(','))].join('\r\n') + '\r\n';
}

export function receiptImportFiles(receiptSheet: Sheet, allocationSheet: Sheet | undefined, companyId: string) {
  if (!allocationSheet) throw new Error('Request a new XLSX receipt export using connector 1.0.1 or later.');
  const receiptRows = sourceRows(receiptSheet, receipts);
  const ids = new Set(receiptRows.map(([guid]) => guid));
  if (ids.has('') || ids.size !== receiptRows.length) throw new Error('The workbook has missing or duplicate voucher IDs.');
  const positions = new Map<string, number>();
  const allocationRows = sourceRows(allocationSheet, allocations).map((row) => {
    const [guid, number, date, posting, ...rest] = row;
    if (!guid || !ids.has(guid)) throw new Error('A bill allocation refers to a receipt missing from the workbook.');
    const line = (positions.get(guid) ?? 0) + 1;
    positions.set(guid, line);
    return [companyId, guid, number!, date!, posting!, String(line), ...rest];
  });
  const schema = {
    version: 1,
    csv: { encoding: 'UTF-8', delimiter: ',', header: true, blank: 'null' },
    tables: [
      { file: 'receipts.csv', rows: receiptRows.length, primary_key: ['company_id', 'voucher_guid'], columns: receipts.map(([name, type]) => ({ name, type })) },
      { file: 'allocations.csv', rows: allocationRows.length, primary_key: ['company_id', 'voucher_guid', 'allocation_line'],
        receipt_key: ['company_id', 'voucher_guid'], columns: allocations.map(([name, type]) => ({ name, type })) },
    ],
  };
  return {
    'receipts.csv': csv(receipts, receiptRows.map((row) => [companyId, ...row])),
    'allocations.csv': csv(allocations, allocationRows),
    'schema.json': JSON.stringify(schema, null, 2) + '\n',
    'IMPORT.txt': [
      'Tally Workspace receipt import package, version 1',
      '',
      'Import receipts.csv first, followed by allocations.csv.',
      'Use UTF-8 CSV, comma separators, double quotes, a header row, and null for unquoted blanks.',
      'See schema.json for column order, data types, keys, and row counts.',
      'Keep all IDs, voucher numbers, and bill references as text to preserve leading zeros.',
      'Use DATE for voucher dates and DECIMAL/NUMERIC for money.',
      'Join allocations to receipts on company_id and voucher_guid.',
      'Sum receipt_amount on receipts.csv only. Multiple allocations can belong to one receipt.',
      'For spreadsheet viewing, use the original XLSX download.',
    ].join('\r\n') + '\r\n',
  };
}
