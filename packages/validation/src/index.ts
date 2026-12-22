import { z } from 'zod';

export const companyName = z.string().min(1).max(256).regex(/^[^\u0000-\u001f\ufffe\uffff]+$/u);
export const decimalText = z.string().regex(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u).max(100);
// The caller's own key for a pushed record. It is sent to Tally as REMOTEID, which is how a repeated push is told
// apart from a new one, both by Tally itself and by the identity map the cloud API keeps.
export const externalId = z.string().min(1).max(200).regex(/^[^\u0000-\u001f\ufffe\uffff]+$/u);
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

// Fields a pushed master record may set, the same surface those collections are read with (masterFetch and
// customerFetch in packages/tally-engine/src/index.ts), kept intentionally small: nothing GST- or inventory-batch
// specific yet.
const ledgerFields = z.object({
  name: companyName, parent: companyName.optional(), openingBalance: decimalText.optional(),
  closingBalance: decimalText.optional(), creditLimit: decimalText.optional(),
  partyGstin: z.string().max(20).optional(),
}).strict();
const groupFields = z.object({ name: companyName, parent: companyName.optional() }).strict();
const stockItemFields = z.object({
  name: companyName, parent: companyName.optional(), baseUnits: z.string().max(20).optional(),
  openingBalance: decimalText.optional(), openingValue: decimalText.optional(),
  closingBalance: decimalText.optional(), closingValue: decimalText.optional(),
}).strict();
const stockGroupFields = z.object({ name: companyName, parent: companyName.optional() }).strict();
const costCentreFields = z.object({ name: companyName, parent: companyName.optional() }).strict();

export const voucherPostingSchema = z.object({ ledger: companyName, amount: decimalText }).strict();
export const voucherPushFields = z.object({
  date: z.iso.date(), voucherTypeName: companyName, partyLedgerName: companyName.optional(),
  narration: z.string().max(4000).optional(), reference: z.string().max(120).optional(),
  postings: z.array(voucherPostingSchema).min(2).max(200),
}).strict();

const pushAction = z.enum(['create', 'alter']).default('create');
function pushRecord<C extends string, F extends z.ZodTypeAny>(collection: C, fields: F) {
  return z.object({ collection: z.literal(collection), externalId, action: pushAction, fields }).strict();
}

/** One record an ERP asks to push into Tally. `action` is a request, not a guarantee: the identity map upstream
 *  decides whether Tally is actually asked to create or to alter, based on whether this externalId is already known. */
export const pushRecordSchema = z.discriminatedUnion('collection', [
  pushRecord('ledgers', ledgerFields),
  pushRecord('groups', groupFields),
  pushRecord('stock-items', stockItemFields),
  pushRecord('stock-groups', stockGroupFields),
  pushRecord('cost-centres', costCentreFields),
  pushRecord('vouchers', voucherPushFields),
]);
export type PushRecord = z.infer<typeof pushRecordSchema>;

export const pushJobSchema = z.object({
  records: z.array(pushRecordSchema).min(1).max(50),
}).strict();

export const guidField = z.string().min(1).max(100).optional();
/** A pushRecord with the Tally GUID the identity map already knows for its externalId, when it knows one. This is
 *  what the cloud API hands the connector: the connector itself never decides create vs. alter. */
export const pushTaskSchema = z.discriminatedUnion('collection', [
  pushRecord('ledgers', ledgerFields).extend({ guid: guidField }),
  pushRecord('groups', groupFields).extend({ guid: guidField }),
  pushRecord('stock-items', stockItemFields).extend({ guid: guidField }),
  pushRecord('stock-groups', stockGroupFields).extend({ guid: guidField }),
  pushRecord('cost-centres', costCentreFields).extend({ guid: guidField }),
  pushRecord('vouchers', voucherPushFields).extend({ guid: guidField }),
]);
