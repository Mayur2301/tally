import { open, rm } from 'node:fs/promises';
import { Decimal } from 'decimal.js';
import ExcelJS from 'exceljs';
import { addCustomSheets } from './custom.ts';
import type { CompanyExtract, NativeLedgerTotal } from '../../types/src/index.ts';
import { decimalText, nativeTotalsSchema } from '../../validation/src/index.ts';

const Amount = Decimal.clone({ precision: 220 });

export function receiptTotals(extract: CompanyExtract): NativeLedgerTotal[] {
  const totals = new Map<string, { debit: Decimal; credit: Decimal }>();
  for (const receipt of extract.receipts) {
    if (receipt.cancelled || receipt.optional) continue;
    let balance = new Amount(0);
    for (const posting of receipt.postings) {
      const amount = new Amount(posting.amount);
      balance = balance.plus(amount);
      const total = totals.get(posting.ledger) ?? { debit: new Amount(0), credit: new Amount(0) };
      if (amount.isNegative()) total.debit = total.debit.plus(amount.abs());
      else total.credit = total.credit.plus(amount);
      totals.set(posting.ledger, total);
    }
    if (!balance.isZero()) throw new Error('An active receipt contains unbalanced postings');
  }
  return Array.from(totals, ([ledger, total]) => ({
    ledger, debit: total.debit.toFixed(), credit: total.credit.toFixed(),
  })).sort((a, b) => a.ledger.localeCompare(b.ledger));
}

export function reconcile(extract: CompanyExtract, reference: unknown): void {
  const native = nativeTotalsSchema.parse(reference);
  if (native.company !== extract.company.name || native.period.from !== extract.period.from ||
      native.period.to !== extract.period.to || native.voucherType !== extract.voucherType) {
    throw new Error('Native reference does not match the extraction scope');
  }
  const expected = new Map(native.totals.map((total) => [total.ledger, total]));
  const actual = receiptTotals(extract);
  if (expected.size !== native.totals.length || expected.size !== actual.length ||
      actual.some(({ ledger, debit, credit }) => {
        const total = expected.get(ledger);
        return !total || !new Amount(debit).equals(total.debit) || !new Amount(credit).equals(total.credit);
      })) {
    throw new Error('Receipt posting totals differ from the native reference');
  }
}

function amountCell(source: string): number | string | null {
  if (source === '') return null;
  if (!decimalText.safeParse(source).success) return source;
  const amount = new Amount(source);
  const numeric = amount.toNumber();
  return amount.precision() <= 15 && Number.isFinite(numeric) &&
    amount.equals(String(numeric)) ? numeric : source;
}

export async function writeWorkbook(extract: CompanyExtract, output: string, nativeReference?: unknown, customReport?: unknown) {
  const totals = receiptTotals(extract);
  if (nativeReference !== undefined) reconcile(extract, nativeReference);

  const workbook = new ExcelJS.Workbook();
  const summary = workbook.addWorksheet('Scope');
  summary.addRows([
    ['Company', extract.company.name],
    ['From', new Date(extract.period.from)],
    ['To', new Date(extract.period.to)],
    ['Voucher type', extract.voucherType],
    ['Receipt totals', nativeReference === undefined ? 'Unreconciled' : 'Matched supplied reference'],
  ]);
  summary.getCell('B2').numFmt = summary.getCell('B3').numFmt = 'yyyy-mm-dd';

  const ledgers = workbook.addWorksheet('Ledgers');
  ledgers.addRow(['Ledger', 'Group', 'Opening balance', 'Closing balance', 'Source opening', 'Source closing']);
  for (const ledger of extract.ledgers) {
    ledgers.addRow([ledger.name, ledger.parent, amountCell(ledger.openingBalance),
      amountCell(ledger.closingBalance), ledger.openingBalance, ledger.closingBalance]);
  }

  const receipts = workbook.addWorksheet('Receipts');
  receipts.getColumn(4).numFmt = 'yyyy-mm-dd';
  receipts.addRow(['GUID', 'Master ID', 'Voucher number', 'Date', 'Type', 'Cancelled', 'Optional', 'Amount', 'Debit ledgers', 'Credit ledgers']);
  const allocations = workbook.addWorksheet('Allocations');
  allocations.getColumn(3).numFmt = 'yyyy-mm-dd';
  allocations.addRow(['GUID', 'Voucher number', 'Date', 'Posting line', 'Ledger', 'Bill reference', 'Allocation type', 'Signed amount']);
  const postings = workbook.addWorksheet('Receipt postings');
  postings.addRow(['GUID', 'Line', 'Ledger', 'Signed amount', 'Source amount']);
  for (const receipt of extract.receipts) {
    const debit = receipt.postings.filter(({ amount }) => new Amount(amount).isNegative());
    const credit = receipt.postings.filter(({ amount }) => new Amount(amount).isPositive());
    const creditTotal = credit.reduce((total, posting) => total.plus(posting.amount), new Amount(0));
    receipts.addRow([receipt.guid, receipt.masterId, receipt.number, new Date(receipt.date),
      receipt.type, receipt.cancelled, receipt.optional,
      receipt.postings.length ? amountCell(creditTotal.toFixed()) : null,
      debit.map(({ ledger }) => ledger).join(', '), credit.map(({ ledger }) => ledger).join(', ')]);
    for (const [index, posting] of receipt.postings.entries()) {
      postings.addRow([receipt.guid, index + 1, posting.ledger, amountCell(posting.amount), posting.amount]);
      for (const allocation of posting.allocations ?? []) {
        allocations.addRow([receipt.guid, receipt.number, new Date(receipt.date), index + 1,
          posting.ledger, allocation.reference, allocation.type, amountCell(allocation.amount)]);
      }
    }
  }

  const ledgerTotals = workbook.addWorksheet('Receipt totals');
  ledgerTotals.addRow(['Ledger', 'Debit', 'Credit', 'Exact debit', 'Exact credit']);
  for (const { ledger, debit, credit } of totals) {
    ledgerTotals.addRow([ledger, amountCell(debit), amountCell(credit), debit, credit]);
  }

  if (customReport !== undefined) addCustomSheets(workbook, extract, customReport);
  const data = await workbook.xlsx.writeBuffer();
  const handle = await open(output, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(Buffer.from(data));
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
}
