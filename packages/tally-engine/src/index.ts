import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Company, CompanyExtract, Dataset, DateRange, Ledger, Posting, Receipt } from '../../types/src/index.ts';
import { companyName, decimalText, periodSchema } from '../../validation/src/index.ts';
import { createHash } from 'node:crypto';
import { additionalNativeReports, sourceCollections, type SourceCollection, type voucherDetailReports } from '../../types/src/index.ts';
import { transactionLines, voucherSummary, type TransactionSection } from './inspection.ts';
import { inventoryEvidence, orderVoucherTypes } from './inventory-review.ts';
import { buildImportEnvelope, type PushTask } from './push.ts';

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: false,
  maxNestedTags: 64,
});

const escapeXml = (value: string) => value.replace(/[&<>"']/gu, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[character]!);

const collections = {
  Company: ['Name'],
  Group: ['Name', 'Parent'],
  StockItem: ['Name', 'Parent', 'OpeningBalance', 'ClosingBalance'],
  StockGroup: ['Name', 'Parent'],
  CostCentre: ['Name', 'Parent'],
  Ledger: ['Name', 'Parent', 'OpeningBalance', 'ClosingBalance'],
} as const;

// Every field is requested by default (FETCH *). On a large master this can be too big for one response (190 tags
// per record measured at 75 MiB for 4,586 ledgers, over the response and upload caps) - ledgerFetchFallback below is
// the narrower list a ledger collection automatically retries with only when the full fetch actually overflows.
const masterFetch: Partial<Record<SourceCollection, string>> = {};
const ledgerFetchFallback = 'Name, Parent, GUID, AlterID, OpeningBalance, ClosingBalance, CreditLimit, PartyGSTIN, ' +
  'BillCreditPeriod, IsBillWiseOn, GSTRegistrationType, IncomeTaxNumber, LedgerContact, LedgerPhone, LedgerMobile, ' +
  'Email, EmailCC, PriorStateName, CountryOfResidence, LedMailingDetails.*, LedGSTRegDetails.*, ContactDetails.*';
const stockItemFetchFallback = 'Name, Parent, GUID, AlterID, BaseUnits, OpeningBalance, OpeningValue, ClosingBalance, ClosingValue';
const masterFetchFallback: Partial<Record<SourceCollection, string>> = {
  ledgers: ledgerFetchFallback,
  'stock-items': stockItemFetchFallback,
};

function isResponseTooLarge(error: unknown) {
  return error instanceof Error && /exceeds \d+ MiB/u.test(error.message);
}

// A UTF-16 reply takes two bytes for most characters, so this is about 16 million characters.
const maxResponseMiB = 32;

// Every voucher field is requested by default (FETCH *, plus the nested line collections a plain * does not expand).
// voucherFetchFallback is the narrower, named-field list a day's request automatically retries with if the full
// fetch for that day actually overflows the response cap.
const voucherFetch = [
  '*', 'AllLedgerEntries.*', 'AllLedgerEntries.BillAllocations.*', 'AllLedgerEntries.BankAllocations.*',
];
const voucherFetchFallback = [
  'Date', 'VoucherTypeName', 'VoucherNumber', 'GUID', 'MasterID', 'AlterID', 'PartyLedgerName', 'Narration',
  'Reference', 'RemoteID', 'IsCancelled', 'IsOptional', 'IsInvoice',
  'AllLedgerEntries.*', 'AllLedgerEntries.BillAllocations.*', 'AllLedgerEntries.BankAllocations.*',
];
// Stock lines roughly double the size, so they are requested only for datasets and reports that use them.
const voucherInventoryFetch = [
  'AllInventoryEntries.*', 'AllInventoryEntries.BatchAllocations.*', 'AllInventoryEntries.AccountingAllocations.*',
];
const inventoryDatasets = new Set<Dataset>(['vouchers', 'sales', 'purchases', 'debit-notes', 'credit-notes', 'inventory-movements']);
const voucherDateKey = '($$YearOfDate:$Date * 10000 + $$MonthOfDate:$Date * 100 + $$DayOfDate:$Date)';
const dayMs = 86_400_000;
// One voucher request covers one day, so a long range is many quick requests. This cap keeps a cloud job inside its
// five-minute lease (a busy day took about 1.5 seconds including the period check).
const maxVoucherDays = 92;

// A multi-day voucher snapshot is uploaded one day per part, so it stays well inside the cloud part limit.
const maxSnapshotDays = 31;

/** What happened to one pushed record. `unknown` means Tally's outcome for it was never confirmed: resubmitting the
 *  same externalId is safe (the identity map resolves it to an Alter if it was in fact already created). */
export type PushOutcome = {
  externalId: string;
  outcome: 'created' | 'altered' | 'duplicate' | 'exception' | 'unknown';
  guid?: string;
  masterId?: string;
  message?: string;
};

/** A request refused before Tally is asked, or one Tally cannot answer as asked. Retrying it fails the same way. */
export class RefusedRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedRequest';
  }
}

// TallyPrime in Educational mode accepts only the 1st, 2nd and 31st of a month as a report date. For any other date it
// silently ignores the period, so a request for 10 September returned all 6,888 vouchers of the year and Tally stopped
// responding. This is the nearest period around the range whose ends Tally accepts: it starts on or before `from` and
// ends on or after `to`. For a single day, a filter then narrows it to that day.
const educationalDays = [1, 2, 31];
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
function educationalBounds(period: DateRange): DateRange {
  const start = new Date(`${period.from}T00:00:00Z`);
  const end = new Date(`${period.to}T00:00:00Z`);
  const year = end.getUTCFullYear();
  const month = end.getUTCMonth();
  const monthEnd = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return {
    from: educationalDays.includes(start.getUTCDate()) ? period.from
      : isoDay(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 2)),
    to: educationalDays.includes(end.getUTCDate()) ? period.to
      : isoDay(monthEnd === 31 ? Date.UTC(year, month, 31) : Date.UTC(year, month + 1, 1)),
  };
}

// Tally's export repeats every empty field and the indentation between tags: a day of sales vouchers was 1,162 KiB, of
// which 234 KiB held values. Dataset rows drop whitespace-only text and tags left without a value, which the workspace
// tables skip anyway. Source snapshots keep the parsed records exactly, beside the raw XML.
function compact(input: unknown): unknown {
  if (typeof input === 'string') return input.trim() ? input : undefined;
  if (Array.isArray(input)) {
    const items = input.map(compact).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  const node = object(input);
  if (!node) return input;
  const kept: [string, unknown][] = [];
  let populated = false;
  for (const [key, child] of Object.entries(node)) {
    if (key.startsWith('@_')) {
      kept.push([key, child]);
      continue;
    }
    const value = compact(child);
    if (value === undefined) continue;
    kept.push([key, value]);
    populated = true;
  }
  return populated ? Object.fromEntries(kept) : undefined;
}

export function compactRecord(record: Xml): Xml {
  return object(compact(record)) ?? {};
}

function envelope(type: 'Data' | 'Collection', id: string, variables: string, tdl = '') {
  return '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST>' +
    `<TYPE>${type}</TYPE><ID>${id}</ID></HEADER><BODY><DESC><STATICVARIABLES>` +
    '<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>' +
    `${variables}</STATICVARIABLES>${tdl}</DESC></BODY></ENVELOPE>`;
}

function collectionRequest(kind: keyof typeof collections, company = '') {
  const id = `Tally SaaS ${kind}`;
  const methods = collections[kind].map((method) => `<NATIVEMETHOD>${method}</NATIVEMETHOD>`).join('');
  return envelope('Collection', id, company,
    `<TDL><TDLMESSAGE><COLLECTION NAME="${id}" ISINITIALIZE="Yes"><TYPE>${kind}</TYPE>${methods}</COLLECTION></TDLMESSAGE></TDL>`);
}

// The narrow field list a bulk collection (below) automatically retries with only if its full-field fetch overflows.
const bulkFetchFallback: Partial<Record<keyof typeof collections, string>> = {
  Ledger: ledgerFetchFallback, StockItem: stockItemFetchFallback,
  Group: 'Name, Parent', StockGroup: 'Name, Parent', CostCentre: 'Name, Parent',
};

function collectionFetchRequest(kind: keyof typeof collections, company: string, fetch: string) {
  const id = `Tally SaaS ${kind}`;
  return envelope('Collection', id, company,
    `<TDL><TDLMESSAGE><COLLECTION NAME="${id}" ISINITIALIZE="Yes"><TYPE>${kind}</TYPE><FETCH>${fetch}</FETCH></COLLECTION></TDLMESSAGE></TDL>`);
}

type Xml = Record<string, unknown>;

function object(value: unknown): Xml | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Xml : undefined;
}

function value(input: unknown): string {
  const raw = object(input)?.['#text'] ?? input;
  return typeof raw === 'string' ? raw.trim() : '';
}

function list(input: unknown): unknown[] {
  return input === undefined ? [] : Array.isArray(input) ? input : [input];
}

function elements(input: unknown, key: string): unknown[] {
  return list(input).flatMap((item) => {
    const element = object(item);
    if (!element) return [];
    return Object.entries(element).flatMap(([name, child]) =>
      name === key ? list(child) : elements(child, key));
  });
}

function decodeResponse(xml: string) {
  if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error('Invalid or unsafe Tally XML');
  }

  const parsed: unknown = parser.parse(xml);
  const root = object(parsed);
  const envelope = object(root?.ENVELOPE);
  const body = object(envelope?.BODY);
  const status = value(object(envelope?.HEADER)?.STATUS);
  if (!envelope || (status && status !== '1') ||
      elements(parsed, 'LINEERROR').some((message) => value(message) !== '')) {
    throw new Error('Tally rejected the export or returned an unsupported response');
  }

  return { envelope, body, status };
}

/**
 * Tally's import reply for a batch: how many records it created or altered, and the text of any `LINEERROR` lines.
 * Unlike `decodeResponse`, this never throws on a line error, because a push batch needs to tell which records
 * succeeded from which failed rather than fail the whole request.
 */
function decodeImportResult(xml: string) {
  if (/<!\s*(?:DOCTYPE|ENTITY)/iu.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error('Invalid or unsafe Tally XML');
  }
  const parsed: unknown = parser.parse(xml);
  const lineErrors = elements(parsed, 'LINEERROR').map((item) => value(item)).filter((text) => text !== '');
  const root = object(parsed);
  // A real TallyPrime instance answers Import Data with a flat <RESPONSE><CREATED>...</RESPONSE>, not the
  // <ENVELOPE><BODY><DATA><IMPORTRESULT> shape - confirmed against a live installation. Both are accepted.
  const data = object(object(object(root?.ENVELOPE)?.BODY)?.DATA);
  const result = object(root?.RESPONSE) ?? object(data?.IMPORTRESULT) ?? data;
  return {
    created: Number(value(result?.CREATED)) || 0,
    altered: Number(value(result?.ALTERED)) || 0,
    lineErrors,
  };
}

function responseRecords(xml: string, tag: string): Xml[] {
  const { envelope, body, status } = decodeResponse(xml);
  if (tag !== 'VOUCHER' && (status !== '1' || !Object.hasOwn(object(body?.DATA) ?? {}, 'COLLECTION'))) {
    throw new Error('Tally did not return a successful collection response');
  }

  const payload = tag === 'VOUCHER' ? body?.DATA ?? envelope : body?.DATA;
  const records = elements(payload, tag);
  if (tag === 'VOUCHER' && records.length === 0) {
    throw new Error('Day Book returned no voucher records. An empty period and an unsupported layout cannot yet be distinguished.');
  }

  return records.map((record) => {
    const node = object(record);
    if (!node) throw new Error(`Invalid Tally ${tag} record`);
    return node;
  });
}

function required(input: unknown, field: string): string {
  const text = value(input);
  if (!text) throw new Error(`Tally response is missing ${field}`);
  return text;
}

function boolean(input: unknown, field: string): boolean {
  const flag = required(input, field).toLowerCase();
  if (flag !== 'yes' && flag !== 'no') throw new Error(`Unsupported Tally ${field} flag`);
  return flag === 'yes';
}

function isoDate(input: unknown): string {
  const raw = required(input, 'voucher date');
  if (!/^\d{8}$/u.test(raw)) throw new Error('Unsupported Tally voucher date');
  const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
  return periodSchema.parse({ from: date, to: date }).from;
}

function postings(row: Xml): Posting[] {
  const entries = list(row['ALLLEDGERENTRIES.LIST'] ?? row['LEDGERENTRIES.LIST']);
  return entries.map((item) => {
    const entry = object(item);
    const allocations = list(entry?.['BILLALLOCATIONS.LIST']).filter((item) => typeof item !== 'string' || item.trim()).map((item) => {
      const bill = object(item);
      return {
        reference: value(bill?.NAME),
        type: required(bill?.BILLTYPE, 'bill allocation type'),
        amount: decimalText.parse(required(bill?.AMOUNT, 'bill allocation amount')),
      };
    });
    return {
      ledger: required(entry?.LEDGERNAME, 'posting ledger'),
      amount: decimalText.parse(required(entry?.AMOUNT, 'posting amount')),
      ...(allocations.length ? { allocations } : {}),
    };
  });
}

function uniqueReceipts(records: Xml[], period: DateRange, voucherType: string): Receipt[] {
  const receipts = new Map<string, Receipt>();
  for (const row of records) {
    const type = required(row.VOUCHERTYPENAME ?? row['@_VCHTYPE'], 'voucher type');
    const date = isoDate(row.DATE);
    if (date < period.from || date > period.to) throw new Error('Tally returned a voucher outside the selected period');
    if (type !== voucherType) continue;
    const guid = required(row.GUID, 'voucher GUID');
    const receipt = {
      guid, type, date,
      masterId: value(row.MASTERID),
      number: value(row.VOUCHERNUMBER),
      optional: boolean(row.ISOPTIONAL, 'optional'),
      cancelled: boolean(row.ISCANCELLED, 'cancelled'),
      postings: postings(row),
    };
    if (!receipt.optional && !receipt.cancelled && receipt.postings.length === 0) {
      throw new Error('Active receipt has no ledger postings');
    }
    const previous = receipts.get(guid);
    if (previous && JSON.stringify(previous) !== JSON.stringify(receipt)) {
      throw new Error('Conflicting versions of a voucher in the same snapshot');
    }
    receipts.set(guid, receipt);
  }
  return [...receipts.values()];
}

const collectionForDataset = {
  ledgers: 'Ledger', 'ledger-groups': 'Group', inventory: 'StockItem',
  'stock-groups': 'StockGroup', 'cost-centres': 'CostCentre',
} as const;

const nativeReportForDataset = {
  ...additionalNativeReports,
  'trial-balance': 'Trial Balance', 'profit-loss': 'Profit and Loss',
  'balance-sheet': 'Balance Sheet', receivables: 'Bills Receivable', payables: 'Bills Payable',
} as const;
// Registers and order reports list the vouchers of one base voucher type and its subtypes, so when Tally refuses the
// report dates they are answered from vouchers read day by day. Reports that compute balances have no such equivalent.
const registerVoucherTypes: Partial<Record<keyof typeof nativeReportForDataset, string>> = {
  'sales-register': 'Sales', 'purchase-register': 'Purchase', 'receipt-register': 'Receipt',
  'payment-register': 'Payment', 'contra-register': 'Contra', 'journal-register': 'Journal',
  'credit-note-register': 'Credit Note', 'debit-note-register': 'Debit Note',
  'stock-journal-register': 'Stock Journal', 'physical-stock-register': 'Physical Stock',
  'delivery-note-register': 'Delivery Note', 'receipt-note-register': 'Receipt Note',
  'sales-orders-report': 'Sales Order', 'purchase-orders-report': 'Purchase Order',
};
const registersWithoutStock = new Set(['receipt-register', 'payment-register', 'contra-register', 'journal-register']);
const voucherDetailSections = {
  'bank-allocation-report': 'Bank allocations',
  'voucher-tax-detail': 'Tax details',
  'payroll-attendance-detail': 'Payroll and attendance',
} satisfies Record<Exclude<keyof typeof voucherDetailReports, 'stock-movement-detail'>, TransactionSection>;

const voucherTypeForDataset = {
  sales: 'Sales', purchases: 'Purchase', receipts: 'Receipt', payments: 'Payment', contra: 'Contra',
  journals: 'Journal', 'debit-notes': 'Debit Note', 'credit-notes': 'Credit Note',
} as const;
const projectionDatasets = ['inventory-movements','bill-allocations','bank-transactions','gst-transactions'] as const;

function matchVoucherProjection(row: Xml, dataset: Dataset, ledger?: string) {
  if (dataset === 'inventory-movements') {
    return ['ALLINVENTORYENTRIES.LIST','INVENTORYENTRIES.LIST','INVENTORYENTRIESIN.LIST','INVENTORYENTRIESOUT.LIST']
      .some((key) => elements(row, key).length > 0);
  }
  if (dataset === 'bill-allocations') return elements(row, 'BILLALLOCATIONS.LIST').length > 0;
  if (dataset === 'bank-transactions' || dataset === 'gst-transactions') {
    return ['ALLLEDGERENTRIES.LIST','LEDGERENTRIES.LIST'].some((key) =>
      elements(row, key).some((entry) => value(object(entry)?.LEDGERNAME) === ledger));
  }
  return true;
}

const reportParser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false, maxNestedTags: 64,
});

function snapshotOf(company: string, collection: SourceCollection, period: DateRange | undefined, records: Xml[], xml: string) {
  return {
    company, collection, period, sourceType: sourceCollections[collection], records, xml,
    sha256: createHash('sha256').update(xml, 'utf8').digest('hex'),
    extractedAt: new Date().toISOString(), mappingVersion: 1, accountingStatus: 'unreconciled' as const,
  };
}

function dateVariables(period: DateRange) {
  return `<SVFROMDATE TYPE="Date">${period.from.replaceAll('-', '')}</SVFROMDATE>` +
    `<SVTODATE TYPE="Date">${period.to.replaceAll('-', '')}</SVTODATE>`;
}

export class TallyClient {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;
  private readonly acceptedPeriods = new Map<string, boolean>();

  constructor(host = '127.0.0.1', port = 9000, timeoutMs = 120_000) {
    if (!/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/iu.test(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new Error('Invalid Tally connection settings');
    }
    this.endpoint = new URL(`http://${host}:${port}/`);
    this.timeoutMs = timeoutMs;
  }

  private async send(body: string): Promise<string> {
    // Tally's UTF-8 replies replace en dashes, curly quotes and other characters with "?" and can carry single bytes
    // that are not UTF-8, such as a non-breaking space. Asked in UTF-16, its own encoding, it replies with the exact text.
    const response = await fetch(this.endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-16' },
      body: Buffer.from(body, 'utf16le'), redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Tally HTTP request failed (${response.status})`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxResponseMiB * 1024 * 1024) {
          throw new Error(`Tally response exceeds ${maxResponseMiB} MiB. Use a shorter period.`);
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const data = Buffer.concat(chunks);
    const charset = response.headers.get('content-type')?.match(/charset\s*=\s*"?([\w-]+)/iu)?.[1]?.toLowerCase();
    const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
      : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : charset ?? 'utf-8';
    return new TextDecoder(encoding, { fatal: true }).decode(data);
  }

  async companies(): Promise<Company[]> {
    const rows = responseRecords(await this.send(collectionRequest('Company')), 'COMPANY');
    return rows.map((row) => ({ name: companyName.parse(required(row.NAME ?? row['@_NAME'], 'company name')) }));
  }

  /**
   * Tally's XML gateway only ever sees the companies currently loaded into that running Tally session - never the
   * full list on disk (that list is read by Tally's own UI directly from its data folder, not exposed over XML).
   * So a company that exists but is not open right now looks identical, from here, to one that was never created:
   * the distinct, actionable message below is the most this interface can tell the caller either way.
   */
  private async companySelection(name: string) {
    const company = companyName.parse(name);
    const matches = (await this.companies()).filter((item) => item.name === company);
    if (matches.length === 0) {
      throw new Error(`"${company}" is not currently open in Tally. Open it (Alt+F3) alongside your other companies, without closing them, and try again.`);
    }
    if (matches.length > 1) throw new Error(`More than one open company in Tally is named "${company}". Company names must be unique.`);
    return `<SVCURRENTCOMPANY TYPE="String">${escapeXml(company)}</SVCURRENTCOMPANY>`;
  }

  /** Whether Tally applies this period as given. It answers with the period it actually uses, without exporting vouchers. */
  private async acceptsPeriod(selection: string, period: DateRange): Promise<boolean> {
    const key = `${selection}|${period.from}|${period.to}`;
    const known = this.acceptedPeriods.get(key);
    if (known !== undefined) return known;
    const id = 'Tally Workspace Period';
    const tdl = '<TDL><TDLMESSAGE>' +
      `<COLLECTION NAME="${id}"><TYPE>Company</TYPE><FETCH>Name</FETCH>` +
      '<COMPUTE>WorkspaceFrom: ##SVFromDate</COMPUTE><COMPUTE>WorkspaceTo: ##SVToDate</COMPUTE></COLLECTION>' +
      '</TDLMESSAGE></TDL>';
    const [record] = responseRecords(await this.send(envelope('Collection', id, selection + dateVariables(period), tdl)), 'COMPANY');
    const accepted = value(record?.WORKSPACEFROM) === period.from.replaceAll('-', '') &&
      value(record?.WORKSPACETO) === period.to.replaceAll('-', '');
    this.acceptedPeriods.set(key, accepted);
    return accepted;
  }

  /**
   * One day's vouchers. Tally builds the whole response in memory before it replies and stops responding while it does,
   * so every voucher request covers a single day, enforced inside Tally by a date filter, and never a period Tally ignored.
   */
  private async vouchersForDay(selection: string, day: string, inventory: boolean) {
    let period: DateRange = { from: day, to: day };
    if (!(await this.acceptsPeriod(selection, period))) {
      period = educationalBounds(period);
      if (!(await this.acceptsPeriod(selection, period))) {
        throw new RefusedRequest(`Tally did not accept ${day} as a report date, so no vouchers were requested. ` +
          'Requesting them anyway would make Tally return every voucher in the company.');
      }
    }
    const date = day.replaceAll('-', '');
    const id = 'Tally Workspace Vouchers';
    const tdlFor = (fetch: string) => '<TDL><TDLMESSAGE>' +
      `<COLLECTION NAME="${id}"><TYPE>Voucher</TYPE><FETCH>${fetch}</FETCH><FILTER>WorkspaceVoucherDay</FILTER></COLLECTION>` +
      `<SYSTEM TYPE="Formulae" NAME="WorkspaceVoucherDay">${voucherDateKey} = ${date}</SYSTEM>` +
      '</TDLMESSAGE></TDL>';
    const variables = selection + dateVariables(period);
    let xml: string;
    try {
      xml = await this.send(envelope('Collection', id, variables,
        tdlFor([...voucherFetch, ...(inventory ? voucherInventoryFetch : [])].join(','))));
    } catch (error) {
      if (!isResponseTooLarge(error)) throw error;
      xml = await this.send(envelope('Collection', id, variables,
        tdlFor([...voucherFetchFallback, ...(inventory ? voucherInventoryFetch : [])].join(','))));
    }
    const { body, status } = decodeResponse(xml);
    const data = object(body?.DATA);
    if (status !== '1' || !data || !Object.hasOwn(data, 'COLLECTION')) {
      throw new Error('Tally did not return a successful source collection');
    }
    const records = list(object(data.COLLECTION)?.VOUCHER).map((record) => {
      const node = object(record);
      if (!node) throw new Error('Unsupported source record layout');
      return node;
    });
    if (records.some((record) => value(record.DATE) !== date)) {
      throw new Error('Tally returned vouchers outside the requested period or without a verifiable date');
    }
    return { xml, records };
  }

  /** `compactRows` trims each day's records as they arrive, so a long range stays small in memory as well as on upload. */
  private async vouchersForPeriod(selection: string, period: DateRange, inventory: boolean, compactRows = false): Promise<Xml[]> {
    const last = Date.parse(period.to);
    if (!(last - Date.parse(period.from) < maxVoucherDays * dayMs)) {
      throw new RefusedRequest(`Choose a period of at most ${maxVoucherDays} days. Vouchers are read from Tally one day at a time.`);
    }
    const records: Xml[] = [];
    for (let time = Date.parse(period.from); time <= last; time += dayMs) {
      const day = await this.vouchersForDay(selection, isoDay(time), inventory);
      records.push(...(compactRows ? day.records.map(compactRecord) : day.records));
    }
    return records;
  }

  /** Voucher records for a range, read one day at a time so Tally never builds a large response. */
  async voucherRecords(company: string, period: DateRange, inventory = false): Promise<Xml[]> {
    return this.vouchersForPeriod(await this.companySelection(company), periodSchema.parse(period), inventory);
  }

  /**
   * The GUID and AlterID Tally assigned the master it just created or altered, read back by its unique name.
   * `MasterID` is a Voucher-only native field - every master fetch elsewhere in this file reads `AlterID` instead,
   * and requesting `MasterID` on a master type fails the whole TDL collection to compile.
   *
   * The collection name must contain no hyphen anywhere, including in its fixed label: a live TallyPrime instance
   * reliably answered "Error in TDL ... Could not find description!" for a name such as "...Read-back 123-abc",
   * with `ISINITIALIZE="Yes"` present, no FILTER/SYSTEM formula, no preceding write and a never-before-used name -
   * while the exact same request with every hyphen removed succeeded immediately. Tally's TDL name resolution
   * appears to treat `-` as a token separator (or subtraction) rather than a literal character in an object name.
   * `ISINITIALIZE="Yes"` is still kept, matching every other ad-hoc TDL collection this file sends (see `tdlFor`).
   */
  private async readBackMaster(collection: Exclude<PushTask['collection'], 'vouchers'>, selection: string, name: string) {
    const type = sourceCollections[collection];
    const id = `Tally Workspace Push Readback ${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const tdl = '<TDL><TDLMESSAGE>' +
      `<COLLECTION NAME="${id}" ISINITIALIZE="Yes"><TYPE>${type}</TYPE><FETCH>Name,GUID,AlterID</FETCH></COLLECTION>` +
      '</TDLMESSAGE></TDL>';
    const records = responseRecords(await this.send(envelope('Collection', id, selection, tdl)), type.toUpperCase());
    // Tally renders this field as the NAME attribute on the record's own tag, not a <NAME> child - the same quirk
    // handled the same way at every other place in this file that reads a record's name (see `companies` above).
    const record = records.find((candidate) => value(candidate.NAME ?? candidate['@_NAME']) === name);
    if (!record) throw new Error('Tally did not return the pushed record on read-back');
    return { guid: required(record.GUID, 'GUID'), masterId: value(record.ALTERID) };
  }

  /** The GUID Tally assigned the voucher it just created or altered, read back by the REMOTEID sent with it. */
  private async readBackVoucher(selection: string, date: string, externalId: string) {
    const { records } = await this.vouchersForDay(selection, date, false);
    const match = records.find((record) => value(record.REMOTEID) === externalId);
    if (!match) throw new Error('Tally did not return the pushed voucher on read-back');
    return { guid: required(match.GUID, 'GUID'), masterId: value(match.MASTERID) };
  }

  /**
   * Pushes 1 to 50 records into one company in a single Tally request, then reads each one back to confirm it
   * persisted and to capture the GUID/MasterID Tally assigned it. Tally reports a batch's created/altered counts
   * and line-error text together rather than per record, so a batch that is not a clean success is resolved one
   * record at a time against a fresh request, which costs one extra round trip per record but tells exactly which
   * one failed and why. A record whose HTTP call never completed is reported `unknown`, never retried automatically,
   * because Tally may already have applied it.
   */
  async pushRecords(company: string, tasks: PushTask[]): Promise<PushOutcome[]> {
    if (tasks.length === 0 || tasks.length > 50) throw new RefusedRequest('Push 1 to 50 records in one request');
    let selection: string;
    let xml: string;
    try {
      selection = await this.companySelection(company);
      xml = await this.send(buildImportEnvelope(selection, tasks));
    } catch (error) {
      return tasks.map((task) => ({ externalId: task.externalId, outcome: 'unknown',
        message: error instanceof Error ? error.message : 'Tally request failed' }));
    }
    const { created, altered, lineErrors } = decodeImportResult(xml);
    if (lineErrors.length > 0 && tasks.length > 1) {
      const outcomes: PushOutcome[] = [];
      for (const task of tasks) outcomes.push(...(await this.pushRecords(company, [task])));
      return outcomes;
    }
    if (lineErrors.length > 0) {
      const duplicate = lineErrors.some((message) => /already exists|duplicate/iu.test(message));
      return [{ externalId: tasks[0]!.externalId, outcome: duplicate ? 'duplicate' : 'exception', message: lineErrors.join('; ') }];
    }
    if (created + altered !== tasks.length) {
      return tasks.map((task) => ({ externalId: task.externalId, outcome: 'unknown',
        message: 'Tally reported a different number of applied records than were sent' }));
    }
    // Asking Tally to compile a fresh ad-hoc TDL collection immediately after an Import Data write made a live
    // TallyPrime instance crash outright, repeatedly, even with no FILTER/SYSTEM formula at all (see readBackMaster) -
    // confirmed by removing the filter and still crashing it. A short pause before the read-back request lets
    // Tally's report engine settle after the write; this is the next thing to try, not yet confirmed as a full fix.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const outcomes: PushOutcome[] = [];
    for (const task of tasks) {
      try {
        const readback = task.collection === 'vouchers'
          ? await this.readBackVoucher(selection, task.fields.date, task.externalId)
          : await this.readBackMaster(task.collection, selection, task.fields.name);

        outcomes.push({ externalId: task.externalId, outcome: task.action === 'alter' ? 'altered' : 'created',
          guid: readback.guid, masterId: readback.masterId });
      } catch (error) {
        outcomes.push({ externalId: task.externalId, outcome: 'unknown',
          message: error instanceof Error ? error.message : 'Read-back failed' });
      }
    }
    return outcomes;
  }

  async sourceSnapshot(company: string, collection: SourceCollection, dates?: DateRange, inventory = false) {
    if (!Object.hasOwn(sourceCollections, collection)) throw new RefusedRequest('Unsupported source collection');
    const type = sourceCollections[collection];
    const period = collection === 'vouchers' ? periodSchema.parse(dates) : undefined;
    if (!period && dates) throw new RefusedRequest('Only voucher snapshots accept a date range');
    // A single snapshot covers one day: a month was about 90 MiB of XML on a mid-sized company. Multi-day requests are
    // refused before Tally is contacted. Use voucherSnapshots for a range.
    if (period && period.from !== period.to) {
      throw new RefusedRequest('Capture vouchers one day at a time. Larger ranges make Tally stop responding.');
    }
    const selection = await this.companySelection(company);
    if (period) {
      const { xml, records } = await this.vouchersForDay(selection, period.from, inventory);
      return snapshotOf(company, collection, period, records, xml);
    }
    const id = 'Tally Workspace Source';
    const companyFilter = '<FILTER>WorkspaceSourceCompany</FILTER>';
    const companyFormula = '<SYSTEM TYPE="Formulae" NAME="WorkspaceSourceCompany">$Name = ##SVCurrentCompany</SYSTEM>';
    const fieldsFor = (fetch: string) => '<TDL><TDLMESSAGE>' +
      `<COLLECTION NAME="${id}"><TYPE>${type}</TYPE><FETCH>${fetch}</FETCH>${collection === 'company' ? companyFilter : ''}</COLLECTION>` +
      (collection === 'company' ? companyFormula : '') + '</TDLMESSAGE></TDL>';
    let xml: string;
    try {
      xml = await this.send(envelope('Collection', id, selection, fieldsFor(masterFetch[collection] ?? '*')));
    } catch (error) {
      const fallback = masterFetchFallback[collection];
      if (!fallback || !isResponseTooLarge(error)) throw error;
      xml = await this.send(envelope('Collection', id, selection, fieldsFor(fallback)));
    }
    const { body, status } = decodeResponse(xml);
    const data = object(body?.DATA);
    if (status !== '1' || !data || !Object.hasOwn(data, 'COLLECTION')) {
      throw new Error('Tally did not return a successful source collection');
    }
    const nodes = object(data.COLLECTION);
    const tag = type.toUpperCase();
    if ((nodes && Object.keys(nodes).some((key) => key !== tag && key !== '#text' && !key.startsWith('@_'))) ||
        (!nodes && value(data.COLLECTION))) {
      throw new Error('Tally returned an unrecognised source collection layout');
    }
    const records = list(nodes?.[tag]).map((record) => {
      const node = object(record);
      if (!node) throw new Error('Unsupported source record layout');
      return node;
    });
    if (collection === 'company' &&
      (records.length !== 1 || value(records[0]?.NAME ?? records[0]?.['@_NAME']) !== company)) {
      throw new Error('Tally did not verify the requested company identity');
    }
    return snapshotOf(company, collection, undefined, records, xml);
  }

  /**
   * Voucher snapshots for each day of a range of up to 31 days, read with one Tally request per day. Each is the snapshot
   * sourceSnapshot returns for that day, so it can be uploaded and verified on its own as soon as it is read.
   */
  async *voucherSnapshots(company: string, dates: DateRange, inventory = false) {
    const period = periodSchema.parse(dates);
    const last = Date.parse(period.to);
    if (!(last - Date.parse(period.from) < maxSnapshotDays * dayMs)) {
      throw new RefusedRequest(`Choose at most ${maxSnapshotDays} days of vouchers for one snapshot.`);
    }
    const selection = await this.companySelection(company);
    for (let time = Date.parse(period.from); time <= last; time += dayMs) {
      const day = isoDay(time);
      const { xml, records } = await this.vouchersForDay(selection, day, inventory);
      yield snapshotOf(company, 'vouchers', { from: day, to: day }, records, xml);
    }
  }

  async dataset(name: string, dataset: Dataset, dates?: DateRange, voucherType?: string, ledger?: string) {
    const selection = await this.companySelection(name);
    if (dataset === 'customer-ledgers') {
      const id = 'Tally SaaS Customer Ledgers';
      // Every ledger under Sundry Debtors, including those in groups the company created below it.
      const fieldsFor = (fetch: string) => '<TDL><TDLMESSAGE>' +
        `<COLLECTION NAME="${id}"><TYPE>Ledger</TYPE><CHILDOF>$$GroupSundryDebtors</CHILDOF><BELONGSTO>Yes</BELONGSTO>` +
        `<FETCH>${fetch}</FETCH></COLLECTION></TDLMESSAGE></TDL>`;
      let xml: string;
      try {
        xml = await this.send(envelope('Collection', id, selection, fieldsFor('*')));
      } catch (error) {
        if (!isResponseTooLarge(error)) throw error;
        xml = await this.send(envelope('Collection', id, selection, fieldsFor(ledgerFetchFallback)));
      }
      const data = responseRecords(xml, 'LEDGER');
      return { company: name, dataset, data, accounting_status: 'unreconciled' };
    }
    if (Object.hasOwn(collectionForDataset, dataset)) {
      const collection = collectionForDataset[dataset as keyof typeof collectionForDataset];
      let xml: string;
      try {
        xml = await this.send(collectionFetchRequest(collection, selection, '*'));
      } catch (error) {
        const fallback = bulkFetchFallback[collection];
        if (!fallback || !isResponseTooLarge(error)) throw error;
        xml = await this.send(collectionFetchRequest(collection, selection, fallback));
      }
      const data = responseRecords(xml, collection.toUpperCase());
      return { company: name, dataset, data, accounting_status: 'unreconciled' };
    }
    const period = periodSchema.parse(dates);
    if (dataset === 'stock-movement-detail') {
      const records = await this.vouchersForPeriod(selection, period, true);
      const evidence = inventoryEvidence(records);
      const data = evidence.movements.map(({ ordinal, voucher, ...line }) => ({
        date: voucher.date, voucherType: voucher.type, voucherNumber: voucher.number, party: voucher.party,
        cancelled: voucher.cancelled, optional: voucher.optional, guid: value(records[ordinal]?.GUID), ...line,
      }));
      return { company: name, dataset, period, data, layout: 'stock-movements', accounting_status: 'unreconciled' };
    }
    if (Object.hasOwn(voucherDetailSections, dataset)) {
      const records = await this.vouchersForPeriod(selection, period, dataset !== 'bank-allocation-report');
      const section = voucherDetailSections[dataset as keyof typeof voucherDetailSections];
      const data = records.flatMap((record) =>
        (transactionLines(record).get(section) ?? []).map((line) => ({
          ...voucherSummary(record), guid: value(record.GUID), ledger: line.ledger,
          sourcePath: line.path, fields: line.record,
        })));
      return { company: name, dataset, period, data, layout: 'voucher-detail', accounting_status: 'unreconciled' };
    }
    const variables = selection + dateVariables(period);
    if (Object.hasOwn(nativeReportForDataset, dataset)) {
      const report = dataset as keyof typeof nativeReportForDataset;
      // A native report cannot be narrowed by a filter. When Tally would ignore the dates, a register is answered from
      // vouchers read day by day, and any other report is refused rather than reported silently for a different period.
      // Tally's Receipt Vouchers report is a voucher list in several hundred display tags, so the vouchers themselves
      // are read for any dates.
      if (report === 'receipt-register') {
        return this.voucherRegister(name, selection, report, period, registerVoucherTypes[report]!, 'receipt-vouchers');
      }
      if (!(await this.acceptsPeriod(selection, period))) {
        const kind = registerVoucherTypes[report];
        if (kind) return this.voucherRegister(name, selection, report, period, kind, 'register-vouchers');
        const nearest = educationalBounds(period);
        const alternative = (nearest.from !== period.from || nearest.to !== period.to) &&
          await this.acceptsPeriod(selection, nearest) ? ` Request ${nearest.from} to ${nearest.to} instead.` : '';
        throw new RefusedRequest(`Tally did not accept ${period.from} to ${period.to} as report dates, so the report was ` +
          `not requested. TallyPrime in Educational mode accepts only the 1st, 2nd and 31st of a month.${alternative}`);
      }
      const xml = await this.send(envelope('Data', nativeReportForDataset[report], variables));
      const emptyEnvelope = /^\s*<ENVELOPE>\s*<\/ENVELOPE>\s*$/iu.test(xml);
      if (emptyEnvelope && dataset === 'stock-summary') {
        const id = 'Tally Workspace Closing Stock';
        const data = responseRecords(await this.send(envelope('Collection', id, variables, '<TDL><TDLMESSAGE>' +
          `<COLLECTION NAME="${id}"><TYPE>StockItem</TYPE>` +
          '<FETCH>Name,Parent,BaseUnits,OpeningBalance,OpeningValue,ClosingBalance,ClosingValue,ClosingRate,GUID</FETCH>' +
          '</COLLECTION></TDLMESSAGE></TDL>')), 'STOCKITEM');
        return { company: name, dataset, period, data, layout: 'stock-item-balances', accounting_status: 'unreconciled' };
      }
      if (emptyEnvelope && (dataset === 'sales-orders-report' || dataset === 'purchase-orders-report')) {
        return this.voucherRegister(name, selection, report, period, registerVoucherTypes[report]!, 'order-vouchers');
      }
      const hasRows = !emptyEnvelope && (() => {
        const { envelope: source, body } = decodeResponse(xml);
        return Object.keys(object(body?.DATA) ?? source).some((key) => !['HEADER','BODY','#text'].includes(key) && !key.startsWith('@_'));
      })();
      if (!hasRows) return { company: name, dataset, period, data: [], layout: 'native-report-empty', accounting_status: 'unreconciled' };
      const data: unknown = reportParser.parse(xml);
      return { company: name, dataset, period, data, layout: 'native-xml-tree', accounting_status: 'unreconciled' };
    }
    if (dataset !== 'vouchers' && !Object.hasOwn(voucherTypeForDataset, dataset) &&
        !projectionDatasets.some((item) => item === dataset)) throw new RefusedRequest('Unsupported dataset');
    const selectedLedger = dataset === 'bank-transactions' || dataset === 'gst-transactions' ? companyName.parse(ledger) : undefined;
    const kind = voucherTypeForDataset[dataset as keyof typeof voucherTypeForDataset];
    // A dataset covers its standard voucher type and every type the company created under it, such as "Voucher Payment"
    // under Payment, as Tally's registers do. A voucher type named in the request is matched on its own.
    const types = voucherType ? new Set([companyName.parse(voucherType).toLowerCase()])
      : kind ? orderVoucherTypes(kind, (await this.sourceSnapshot(name, 'voucher-types')).records) : undefined;
    // Read day by day rather than through the native Day Book, which exports every field (about 126 KB per voucher) for
    // the whole period in one response and ignores the dates in Educational mode.
    const rows = await this.vouchersForPeriod(selection, period, inventoryDatasets.has(dataset), true);
    const seen = new Map<string, Xml>();
    for (const row of rows) {
      const date = isoDate(row.DATE);
      if (date < period.from || date > period.to) throw new Error('Tally returned a voucher outside the selected period');
      if (types && !types.has(required(row.VOUCHERTYPENAME ?? row['@_VCHTYPE'], 'voucher type').toLowerCase())) continue;
      if (!matchVoucherProjection(row, dataset, selectedLedger)) continue;
      const guid = required(row.GUID, 'voucher GUID');
      const existing = seen.get(guid);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) throw new Error('Conflicting versions of a voucher in the same snapshot');
      seen.set(guid, row);
    }
    return { company: name, dataset, period, data: [...seen.values()], accounting_status: 'unreconciled' };
  }

  /** The vouchers of `kind` and its subtypes dated within the period, read day by day. */
  private async voucherRegister(name: string, selection: string, dataset: Dataset, period: DateRange, kind: string, layout: string) {
    const records = await this.vouchersForPeriod(selection, period, !registersWithoutStock.has(dataset), true);
    const { records: types } = await this.sourceSnapshot(name, 'voucher-types');
    const supported = orderVoucherTypes(kind, types);
    const data = records.filter((row) => supported.has(voucherSummary(row).type.toLowerCase()));
    return { company: name, dataset, period, data, layout, accounting_status: 'unreconciled' };
  }

  async extract(name: string, dates: DateRange, receiptType = 'Receipt'): Promise<CompanyExtract> {
    const company = companyName.parse(name);
    const period = periodSchema.parse(dates);
    const voucherType = companyName.parse(receiptType);
    const selection = await this.companySelection(company);
    const rows = responseRecords(await this.send(collectionRequest('Ledger', selection)), 'LEDGER');
    const ledgers: Ledger[] = rows.map((row) => ({
      name: required(row.NAME ?? row['@_NAME'], 'ledger name'),
      parent: value(row.PARENT),
      openingBalance: value(row.OPENINGBALANCE),
      closingBalance: value(row.CLOSINGBALANCE),
    }));
    const vouchers = await this.vouchersForPeriod(selection, period, false);
    return { company: { name: company }, period, voucherType, ledgers, receipts: uniqueReceipts(vouchers, period, voucherType) };
  }
}
