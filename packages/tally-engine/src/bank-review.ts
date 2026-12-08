import { sourceText, transactionLines, voucherSummary } from './inspection.ts';
import { readCsv } from './csv-reader.ts';

type StatementRow = { date: string; reference: string; amount: string };

function amountKey(value: string) {
  if (!/^[+-]?\d{1,30}(?:\.\d{1,12})?$/u.test(value)) return '';
  const [whole = '', fraction = ''] = value.replace(/^[+-]/u, '').split('.');
  const decimal = fraction.replace(/0+$/u, '');
  const magnitude = (whole.replace(/^0+(?=\d)/u, '') || '0') + (decimal ? '.' + decimal : '');
  return magnitude === '0' ? '' : (value.startsWith('-') ? '-' : '') + magnitude;
}

export function readBankStatement(csv: string): StatementRow[] {
  const lines = readCsv(csv);
  const header = lines.shift();
  if (header?.map((cell) => cell.toLowerCase()).join(',') !== 'date,reference,amount') {
    throw new Error('Use the CSV columns date,reference,amount in that order.');
  }
  if (!lines.length) throw new Error('The statement contains no transactions.');
  return lines.map(([date, reference, amount, ...extra], index) => {
    const parsed = date && /^\d{4}-\d{2}-\d{2}$/u.test(date) ? Date.parse(date) : NaN;
    if (!date || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== date ||
      !reference || reference.length > 128 || !amount || !amountKey(amount) || extra.length) {
      throw new Error(`Statement record ${index + 2} needs a valid YYYY-MM-DD date, a reference, and a signed nonzero decimal amount.`);
    }
    return { date, reference, amount };
  });
}

type BankAllocation = { ledger: string; references: string[]; amount: string; voucher: string; path: string; ordinal: number;
  voucherGuid: string; bankDate: string };

function sourceDate(value: unknown) {
  const raw = sourceText(value);
  const date = /^\d{8}$/u.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}` : raw;
  const parsed = /^\d{4}-\d{2}-\d{2}$/u.test(date) ? Date.parse(date) : NaN;
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === date ? date : '';
}

export function capturedBankAllocations(records: unknown[]) {
  return records.flatMap((record, ordinal): BankAllocation[] => {
    const voucher = voucherSummary(record);
    if (voucher.cancelled || voucher.optional) return [];
    const voucherGuid = record && typeof record === 'object' && 'GUID' in record ? sourceText(record.GUID) : '';
    const sections = transactionLines(record);
    const ledgerByPath = new Map((sections.get('Ledger entries') ?? []).map((line) => [line.path, line.record]));
    return (sections.get('Bank allocations') ?? []).flatMap((line) => {
      const parent = ledgerByPath.get(line.path.slice(0, line.path.lastIndexOf('/')));
      const ledger = sourceText(parent?.LEDGERNAME);
      const ledgerAmount = amountKey(sourceText(parent?.AMOUNT));
      const allocationAmount = amountKey(sourceText(line.record.AMOUNT));
      if (!ledger || !ledgerAmount || !allocationAmount) return [];
      const amount = (ledgerAmount.startsWith('-') ? '' : '-') + allocationAmount.replace(/^-/, '');
      const references = [...new Set(['INSTRUMENTNUMBER', 'UNIQUEREFERENCENUMBER', 'BANKREFERENCE', 'UTRNUMBER']
        .map((key) => sourceText(line.record[key])).filter(Boolean))];
      return references.length ? [{ ledger, references, amount, voucher: [voucher.type, voucher.number, voucher.date].filter(Boolean).join(' '),
        path: line.path, ordinal, voucherGuid,
        bankDate: sourceDate(line.record.BANKERSDATE) || sourceDate(line.record.BANKDATE) }] : [];
    });
  });
}

export function matchBankStatement(rows: StatementRow[], allocations: BankAllocation[], ledger: string) {
  const key = (reference: string, amount: string) => JSON.stringify([reference.toLowerCase(), amountKey(amount)]);
  const candidatesByKey = new Map<string, BankAllocation[]>();
  for (const allocation of allocations) {
    if (allocation.ledger !== ledger) continue;
    for (const lookup of new Set(allocation.references.map((reference) => key(reference, allocation.amount)))) {
      const candidates = candidatesByKey.get(lookup) ?? [];
      candidates.push(allocation);
      candidatesByKey.set(lookup, candidates);
    }
  }
  const entries = rows.map((row) => ({ ...row, candidates: candidatesByKey.get(key(row.reference, row.amount)) ?? [] }));
  const usage = new Map<BankAllocation, number>();
  for (const entry of entries) for (const candidate of entry.candidates) usage.set(candidate, (usage.get(candidate) ?? 0) + 1);
  return entries.map((entry, index) => ({
    ...entry,
    index,
    status: entry.candidates.length === 0 ? 'Unmatched'
      : entry.candidates.length === 1 && usage.get(entry.candidates[0]!) === 1 ? 'Candidate match' : 'Ambiguous',
  }));
}

export function verifyBankDate(row: StatementRow, candidate: BankAllocation, refreshed: BankAllocation[]) {
  if (!candidate.voucherGuid) return 'Voucher GUID unavailable';
  const matches = refreshed.filter((line) =>
    line.voucherGuid === candidate.voucherGuid && line.ledger === candidate.ledger &&
    amountKey(line.amount) === amountKey(row.amount) &&
    line.references.some((reference) => reference.toLowerCase() === row.reference.toLowerCase()));
  if (matches.length !== 1) return matches.length ? 'Read-back ambiguous' : 'Allocation absent in new snapshot';
  const date = matches[0]?.bankDate;
  if (!date) return 'Bank date unavailable';
  return date === row.date ? 'Bank date verified' : `Bank date differs (${date})`;
}
