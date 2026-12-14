// Turns voucher results (Sales, Day Book and the other voucher datasets) into a register that reads like Tally's: one
// line per voucher, with totals that match Tally's own registers. The full voucher fields stay available beside it.
import { Decimal } from 'decimal.js';
import { sourceText, voucherSummary } from '../../../packages/tally-engine/src/inspection.ts';

export const registerColumns = ['Date', 'Voucher type', 'Voucher no.', 'Party', 'Amount', 'Status', 'Reference', 'Narration'];

/** Datasets that list one voucher type family, so a total of their amounts means something. */
const totalled = new Set(['sales', 'purchases', 'receipts', 'payments', 'contra', 'journals', 'debit-notes', 'credit-notes']);

type Row = Record<string, string>;
type Source = Record<string, unknown>;

const record = (value: unknown): value is Source => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): Source[] => (Array.isArray(value) ? value : [value]).filter(record);
const plainNumber = /^-?\d+(?:\.\d+)?$/u;

/**
 * The voucher's value: the party's line, which is what Tally's sales and purchase registers add up. A voucher without a
 * party line, such as some journals, counts its debit lines. Undefined when a line is not a plain number, as with a
 * foreign currency amount, or there is no line to count.
 */
export function voucherAmount(voucher: Source): Decimal | undefined {
  // Tally can repeat the same lines in both lists, so only one of them is read.
  const all = list(voucher['ALLLEDGERENTRIES.LIST']);
  const entries = all.length ? all : list(voucher['LEDGERENTRIES.LIST']);
  const party = sourceText(voucher.PARTYLEDGERNAME);
  const own = party ? entries.filter((entry) => sourceText(entry.LEDGERNAME) === party) : [];
  const counted = own.length ? own : entries.filter((entry) => sourceText(entry.AMOUNT).startsWith('-'));
  const amounts = counted.map((entry) => sourceText(entry.AMOUNT)).filter(Boolean);
  if (!amounts.length || amounts.some((amount) => !plainNumber.test(amount))) return undefined;
  return amounts.reduce((sum, amount) => sum.plus(new Decimal(amount).abs()), new Decimal(0));
}

const isoDate = (date: string) => /^\d{8}$/u.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : date;

export type VoucherRegister = {
  columns: string[];
  rows: Row[];
  summary: { vouchers: number; cancelled: number; optional: number; total?: string };
};

/** A register for a result made of vouchers, or undefined for any other result. */
export function voucherRegister(payload: unknown): VoucherRegister | undefined {
  if (!record(payload) || !Array.isArray(payload.data) || !payload.data.length) return undefined;
  const layout = typeof payload.layout === 'string' ? payload.layout : undefined;
  if (layout && !['register-vouchers', 'order-vouchers', 'receipt-vouchers'].includes(layout)) return undefined;
  const vouchers = payload.data.filter(record);
  if (vouchers.length !== payload.data.length || !vouchers.every((voucher) => {
    const summary = voucherSummary(voucher);
    return /^\d{8}$/u.test(summary.date) && summary.type;
  })) return undefined;
  let total: Decimal | undefined = new Decimal(0);
  let cancelled = 0;
  let optional = 0;
  const rows = vouchers.map((voucher) => {
    const summary = voucherSummary(voucher);
    const amount = voucherAmount(voucher);
    // Tally leaves cancelled and optional vouchers out of its register totals.
    if (summary.cancelled) cancelled += 1;
    else if (summary.optional) optional += 1;
    else total = amount && total ? total.plus(amount) : undefined;
    return {
      Date: isoDate(summary.date),
      'Voucher type': summary.type,
      'Voucher no.': summary.number,
      Party: summary.party,
      Amount: amount?.toFixed(2) ?? '',
      Status: summary.cancelled ? 'Cancelled' : summary.optional ? 'Optional' : '',
      Reference: sourceText(voucher.REFERENCE),
      Narration: sourceText(voucher.NARRATION),
    };
  });
  const dataset = typeof payload.dataset === 'string' ? payload.dataset : '';
  const showTotal = total && (totalled.has(dataset) || layout !== undefined);
  return {
    columns: registerColumns,
    rows,
    summary: { vouchers: rows.length, cancelled, optional, ...(showTotal ? { total: total!.toFixed(2) } : {}) },
  };
}

/** Indian digit grouping, as Tally shows amounts, without rounding the text. */
export function groupAmount(amount: string) {
  const match = /^(-?)(\d+)(\.\d+)?$/u.exec(amount);
  if (!match) return amount;
  const [, sign = '', whole = '', fraction = ''] = match;
  const tail = whole.slice(-3);
  const head = whole.slice(0, -3).replace(/\B(?=(\d\d)+(?!\d))/gu, ',');
  return `${sign}${head ? head + ',' : ''}${tail}${fraction}`;
}
