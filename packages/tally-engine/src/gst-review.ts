import { readCsv } from './csv-reader.ts';
import { sourceText, voucherSummary } from './inspection.ts';

export const gstHeads = ['cgst', 'sgst', 'igst', 'cess'] as const;
export type GstHead = typeof gstHeads[number];
const csvHeader = ['date', 'voucher_type', 'voucher_number', 'gstin', ...gstHeads];
type Identity = { date: string; type: string; number: string };
type GstReference = Identity & { gstin: string; amounts: string[] };
type GstEvidence = Identity & { ordinal: number; gstin: string; postings?: Record<string, unknown>[]; regular: boolean; excluded: boolean };

function isoDate(raw: string) {
  const date = /^\d{8}$/u.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}` : raw;
  const parsed = /^\d{4}-\d{2}-\d{2}$/u.test(date) ? Date.parse(date) : NaN;
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === date ? date : '';
}

function scaled(value: string) {
  if (!/^[+-]?\d{1,24}(?:\.\d{1,12})?$/u.test(value)) return undefined;
  const [whole = '', part = ''] = value.replace(/^[+-]/u, '').split('.');
  const units = BigInt(whole + part.padEnd(12, '0'));
  return value.startsWith('-') ? -units : units;
}

function decimal(units: bigint) {
  const digits = (units < 0n ? -units : units).toString().padStart(13, '0');
  const fraction = digits.slice(-12).replace(/0+$/u, '');
  return (units < 0n ? '-' : '') + digits.slice(0, -12) + (fraction ? '.' + fraction : '');
}

export function parseGstRegister(text: string): GstReference[] {
  const rows = readCsv(text);
  if (rows.shift()?.join(',').toLowerCase() !== csvHeader.join(',')) {
    throw new Error('Use the register columns ' + csvHeader.join(',') + ' in that order.');
  }
  if (!rows.length) throw new Error('The register contains no vouchers.');
  return rows.map(([date, type, number, gstin, ...amounts], index) => {
    if (!date || isoDate(date) !== date || !type || !number || gstin === undefined ||
        (gstin && !/^[0-9]{2}[A-Z0-9]{13}$/iu.test(gstin)) ||
        amounts.length !== gstHeads.length || amounts.some((amount) => scaled(amount) === undefined)) {
      throw new Error(`Check register row ${index + 2}. Use an ISO date, voucher type and number, 15-character GSTIN or blank, and four signed decimal amounts.`);
    }
    return { date, type, number, gstin: gstin.toUpperCase(), amounts: amounts.map((amount) => decimal(scaled(amount)!)) };
  });
}

export function gstEvidence(records: unknown[]) {
  return records.map((record, ordinal): GstEvidence => {
    const summary = voucherSummary(record);
    const row = record as Record<string, unknown> | undefined;
    const raw = row?.['ALLLEDGERENTRIES.LIST'] ?? row?.['LEDGERENTRIES.LIST'];
    const postings = raw && typeof raw === 'object'
      ? (Array.isArray(raw) ? raw : [raw]).filter((entry): entry is Record<string, unknown> =>
        !!entry && typeof entry === 'object' && !Array.isArray(entry))
      : undefined;
    return { ordinal, date: isoDate(summary.date), type: summary.type, number: summary.number,
      gstin: sourceText(row?.PARTYGSTIN).toUpperCase(),
      postings, regular: summary.regular, excluded: summary.cancelled || summary.optional };
  });
}

export function compareGstRegister(reference: GstReference[], evidence: GstEvidence[], ledgers: Partial<Record<GstHead, string>>) {
  const chosen = Object.values(ledgers).filter(Boolean);
  if (!chosen.length || new Set(chosen).size !== chosen.length) throw new Error('Choose at least one tax ledger and use each ledger only once.');
  const key = ({ date, type, number }: Identity) => JSON.stringify([date, type.toLowerCase(), number]);
  const references = new Map<string, number>();
  const source = new Map<string, GstEvidence[]>();
  for (const row of reference) references.set(key(row), (references.get(key(row)) ?? 0) + 1);
  for (const row of evidence) {
    if (!row.date || !row.type || !row.number) continue;
    const rows = source.get(key(row)) ?? [];
    rows.push(row);
    source.set(key(row), rows);
  }
  const results = reference.map((row) => {
    const candidates = source.get(key(row)) ?? [];
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    const notes: string[] = [];
    const actual = gstHeads.map((head, index) => {
      const ledger = ledgers[head];
      if (!ledger || !candidate?.postings) {
        if (row.amounts[index] !== '0') notes.push(`${head.toUpperCase()} source amount unavailable`);
        return '';
      }
      const values = candidate.postings.filter((entry) => sourceText(entry.LEDGERNAME) === ledger)
        .map((entry) => scaled(sourceText(entry.AMOUNT)));
      if (values.some((item) => item === undefined)) {
        notes.push(`${head.toUpperCase()} has an unreadable source amount`);
        return '';
      }
      const value = decimal(values.reduce<bigint>((sum, next) => sum + (next ?? 0n), 0n));
      if (value !== row.amounts[index]) notes.push(`${head.toUpperCase()} differs`);
      return value;
    });
    if (candidate && row.gstin !== candidate.gstin) notes.push(candidate.gstin ? 'GSTIN differs' : 'GSTIN not captured');
    const status = (references.get(key(row)) ?? 0) > 1 || candidates.length > 1 ? 'Ambiguous'
      : !candidate ? 'Missing from snapshot'
        : candidate.excluded ? 'Optional or cancelled'
          : !candidate.regular || !candidate.postings ? 'Source evidence incomplete'
            : notes.length ? 'Review differences' : 'Mapped values match';
    return { ...row, ordinal: candidates.length === 1 ? candidate?.ordinal : undefined, actual, status, notes };
  });
  const extra = evidence.filter((row) => !references.has(key(row)) && !row.excluded &&
    row.postings?.some((entry) => chosen.includes(sourceText(entry.LEDGERNAME))));
  return { results, extra };
}
