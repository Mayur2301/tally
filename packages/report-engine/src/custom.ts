import { Decimal } from 'decimal.js';
import type { z } from 'zod';
import type ExcelJS from 'exceljs';
import type { CompanyExtract } from '../../types/src/index.ts';
import { reportSchema } from '../../validation/src/index.ts';

type Report = z.output<typeof reportSchema>;
const Money = Decimal.clone({ precision: 220 });

function numeric(amount: Decimal) {
  const value = amount.toNumber();
  return Number.isFinite(value) && amount.precision() <= 15 && amount.equals(String(value)) ? value : amount.toFixed();
}

function reportRows(extract: CompanyExtract, report: Report) {
  const rows = extract.receipts.flatMap((receipt) => receipt.cancelled || receipt.optional ? [] :
    receipt.postings.map((entry) => {
      const signed = new Money(entry.amount);
      return {
        date: receipt.date, voucherNumber: receipt.number, voucherType: receipt.type,
        ledger: entry.ledger, signed, debit: signed.isNegative() ? signed.abs() : new Money(0),
        credit: signed.isPositive() ? signed : new Money(0),
      };
    })).filter((row) => report.filter.every(({ field, contains }) => row[field].toLowerCase().includes(contains.toLowerCase())));
  if (report.sort) {
    const { field, direction } = report.sort;
    rows.sort((a, b) => {
      const x = a[field];
      const y = b[field];
      const ordering = typeof x === 'string' ? x.localeCompare(String(y)) : x.comparedTo(y);
      return direction === 'asc' ? ordering : -ordering;
    });
  }
  return rows;
}

function calculate(left: Decimal, right: Decimal, operator: Report['calculated'][number]['operator']) {
  switch (operator) {
    case 'add': return left.plus(right);
    case 'subtract': return left.minus(right);
    case 'multiply': return left.times(right);
    case 'divide': return right.isZero() ? null : left.dividedBy(right);
  }
}

function aggregate(rows: ReturnType<typeof reportRows>, definition: Report['aggregate'][number]) {
  const { field, method } = definition;
  if (method === 'count') return rows.length;
  if (!rows.length) return null;
  if (method === 'min' || method === 'max') {
    return rows.slice(1).reduce((current, row) => {
      const better = method === 'min' ? row[field].lessThan(current) : row[field].greaterThan(current);
      return better ? row[field] : current;
    }, rows[0]![field]);
  }
  const sum = rows.reduce((total, row) => total.plus(row[field]), new Money(0));
  return method === 'average' ? sum.dividedBy(rows.length) : sum;
}

function renderedRow(row: ReturnType<typeof reportRows>[number], report: Report) {
  return [
    ...report.columns.map(({ field }) => row[field]),
    ...report.calculated.map(({ left, right, operator }) =>
      calculate(row[left], row[right], operator)?.toDecimalPlaces(report.decimalPlaces) ?? null),
  ];
}

export function previewCustomReport(extract: CompanyExtract, config: unknown) {
  const report = reportSchema.parse(config);
  const rows = reportRows(extract, report);
  return {
    columns: [...report.columns.map(({ title }) => title), ...report.calculated.map(({ title }) => title)],
    rows: rows.slice(0, 20).map((row) => renderedRow(row, report).map((value) =>
      value === null || typeof value === 'string' ? value : value.toFixed())),
    total_rows: rows.length,
    accounting_status: 'unreconciled',
  };
}

export function addCustomSheets(workbook: ExcelJS.Workbook, extract: CompanyExtract, config: unknown) {
  const report = reportSchema.parse(config);
  const rows = reportRows(extract, report);
  const sheet = workbook.addWorksheet('Custom detail');
  const decimals = report.decimalPlaces ? '.' + '0'.repeat(report.decimalPlaces) : '';
  const format = (report.currency ? '"' + report.currency + ' " ' : '') + '#,##0' + decimals;
  sheet.addRow([...report.columns.map(({ title }) => title), ...report.calculated.map(({ title }) => title)]);
  report.columns.forEach(({ field }, index) => {
    const column = sheet.getColumn(index + 1);
    column.width = 18;
    if (field === 'date') column.numFmt = report.dateFormat;
    if (['signed','debit','credit'].includes(field)) column.numFmt = format;
  });
  report.calculated.forEach((_, index) => {
    const column = sheet.getColumn(report.columns.length + index + 1);
    column.width = 18;
    column.numFmt = format;
  });
  for (const row of rows) {
    sheet.addRow(renderedRow(row, report).map((cell, index) => {
      if (cell === null) return null;
      if (typeof cell !== 'string') return numeric(cell);
      return report.columns[index]?.field === 'date' ? new Date(cell) : cell;
    }));
  }
  if (!report.aggregate.length) return;
  const totals = workbook.addWorksheet('Custom totals');
  totals.addRow(['Group', ...report.aggregate.map(({ method, field }) => method + ' ' + field)]);
  report.aggregate.forEach(({ method }, index) => {
    if (method !== 'count') totals.getColumn(index + 2).numFmt = format;
  });
  const groups = new Map<string, typeof rows>();
  const groupBy = report.groupBy;
  if (groupBy) {
    for (const row of rows) {
      const group = groups.get(row[groupBy]) ?? [];
      group.push(row);
      groups.set(row[groupBy], group);
    }
  }
  function addTotal(key: string, entries: typeof rows) {
    totals.addRow([key, ...report.aggregate.map((definition) => {
      const result = aggregate(entries, definition);
      return typeof result === 'number' || result === null ? result : numeric(result.toDecimalPlaces(report.decimalPlaces));
    })]);
  }
  for (const [key, entries] of groups) addTotal(key, entries);
  addTotal('Grand total', rows);
}
