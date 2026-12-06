import { z } from 'zod';

export const companyName = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\ufffe\uffff]+$/u);
export const decimalText = z.string().regex(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u).max(100);
export const periodSchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
}).strict().refine(({ from, to }) => from <= to, 'Start date must precede or equal end date');

export const nativeTotalsSchema = z.object({
  company: companyName,
  period: periodSchema,
  voucherType: companyName,
  totals: z.array(z.object({
    ledger: companyName,
    debit: decimalText,
    credit: decimalText,
  }).strict()).max(100_000),
}).strict();

export const reportFields = ['date', 'voucherNumber', 'voucherType', 'ledger', 'signed', 'debit', 'credit'] as const;
const reportField = z.enum(reportFields);
const amountField = z.enum(['signed', 'debit', 'credit']);
const column = z.object({ field: reportField, title: z.string().trim().min(1).max(80) }).strict();
const calculation = z.object({
  title: z.string().trim().min(1).max(80), left: amountField, right: amountField,
  operator: z.enum(['add','subtract','multiply','divide']),
}).strict();
const aggregation = z.object({ field: amountField, method: z.enum(['sum','count','average','min','max']) }).strict();
export const reportSchema = z.object({
  columns: z.array(column).min(1).max(7),
  filter: z.array(z.object({ field: z.enum(['ledger','voucherNumber','voucherType']), contains: z.string().trim().min(1).max(120) }).strict()).max(8).default([]),
  sort: z.object({ field: reportField, direction: z.enum(['asc','desc']) }).strict().optional(),
  groupBy: z.enum(['ledger','voucherType','date']).optional(),
  aggregate: z.array(aggregation).max(12).default([]),
  calculated: z.array(calculation).max(4).default([]),
  decimalPlaces: z.number().int().min(0).max(12).default(2),
  dateFormat: z.enum(['yyyy-mm-dd','dd/mm/yyyy','dd-mmm-yyyy']).default('yyyy-mm-dd'),
  currency: z.enum(['INR','USD','EUR','GBP']).optional(),
}).strict();
