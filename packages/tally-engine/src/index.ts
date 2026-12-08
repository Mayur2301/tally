import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { Company, CompanyExtract, Dataset, DateRange, Ledger, Posting, Receipt } from '../../types/src/index.ts';
import { companyName, decimalText, periodSchema } from '../../validation/src/index.ts';
import { createHash } from 'node:crypto';
import { sourceCollections, type SourceCollection } from '../../types/src/index.ts';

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
  'trial-balance': 'Trial Balance', 'profit-loss': 'Profit and Loss',
  'balance-sheet': 'Balance Sheet', receivables: 'Bills Receivable', payables: 'Bills Payable',
} as const;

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

function dateVariables(period: DateRange) {
  return `<SVFROMDATE TYPE="Date">${period.from.replaceAll('-', '')}</SVFROMDATE>` +
    `<SVTODATE TYPE="Date">${period.to.replaceAll('-', '')}</SVTODATE>`;
}

function dayBookVariables(period: DateRange) {
  const date = period.from.replaceAll('-', '');
  return dateVariables(period) + (period.from === period.to ? `<SVCURRENTDATE TYPE="Date">${date}</SVCURRENTDATE>` : '');
}

export class TallyClient {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;

  constructor(host = '127.0.0.1', port = 9000, timeoutMs = 30_000) {
    if (!/^(?:[a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])$/iu.test(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
      throw new Error('Invalid Tally connection settings');
    }
    this.endpoint = new URL(`http://${host}:${port}/`);
    this.timeoutMs = timeoutMs;
  }

  private async send(body: string): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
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
        if (length > 16 * 1024 * 1024) throw new Error('Tally response exceeds 16 MiB. Use a shorter period.');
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

  private async companySelection(name: string) {
    const company = companyName.parse(name);
    const matches = (await this.companies()).filter((item) => item.name === company);
    if (matches.length !== 1) throw new Error('Choose a uniquely named company loaded in Tally');
    return `<SVCURRENTCOMPANY TYPE="String">${escapeXml(company)}</SVCURRENTCOMPANY>`;
  }

  async sourceSnapshot(company: string, collection: SourceCollection, dates?: DateRange) {
    if (!Object.hasOwn(sourceCollections, collection)) throw new Error('Unsupported source collection');
    const type = sourceCollections[collection];
    const period = collection === 'vouchers' ? periodSchema.parse(dates) : undefined;
    if (!period && dates) throw new Error('Only voucher snapshots accept a date range');
    const selection = await this.companySelection(company);
    const id = 'Tally Workspace Source';
    const voucherFilter = '<FILTER>WorkspaceVoucherPeriod</FILTER>';
    const formula = '<SYSTEM TYPE="Formulae" NAME="WorkspaceVoucherPeriod">$Date &gt;= ##SVFromDate AND $Date &lt;= ##SVToDate</SYSTEM>';
    const companyFilter = '<FILTER>WorkspaceSourceCompany</FILTER>';
    const companyFormula = '<SYSTEM TYPE="Formulae" NAME="WorkspaceSourceCompany">$Name = ##SVCurrentCompany</SYSTEM>';
    const tdl = '<TDL><TDLMESSAGE>' +
      `<COLLECTION NAME="${id}"><TYPE>${type}</TYPE><FETCH>*</FETCH>${period ? voucherFilter : collection === 'company' ? companyFilter : ''}</COLLECTION>` +
      (period ? formula : collection === 'company' ? companyFormula : '') + '</TDLMESSAGE></TDL>';
    const xml = await this.send(envelope('Collection', id, selection + (period ? dateVariables(period) : ''), tdl));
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
    if (period && records.some((record) => {
      const date = value(record.DATE);
      return !/^\d{8}$/u.test(date) || date < period.from.replaceAll('-', '') || date > period.to.replaceAll('-', '');
    })) throw new Error('Tally returned vouchers outside the requested period or without a verifiable date');
    return {
      company, collection, period, sourceType: type, records, xml,
      sha256: createHash('sha256').update(xml, 'utf8').digest('hex'),
      extractedAt: new Date().toISOString(), mappingVersion: 1, accountingStatus: 'unreconciled' as const,
    };
  }

  async dataset(name: string, dataset: Dataset, dates?: DateRange, voucherType?: string, ledger?: string) {
    const selection = await this.companySelection(name);
    if (dataset === 'customer-ledgers') {
      const id = 'Tally SaaS Customer Ledgers';
      const tdl = '<TDL><TDLMESSAGE>' +
        `<COLLECTION NAME="${id}"><TYPE>Ledger</TYPE><FETCH>*</FETCH><FILTER>IsCustomerLedger</FILTER></COLLECTION>` +
        '<SYSTEM TYPE="Formulae" NAME="IsCustomerLedger">$Parent = "Sundry Debtors"</SYSTEM></TDLMESSAGE></TDL>';
      const data = responseRecords(await this.send(envelope('Collection', id, selection, tdl)), 'LEDGER')
        .filter((row) => value(row.PARENT).toLowerCase() === 'sundry debtors');
      return { company: name, dataset, data, accounting_status: 'unreconciled' };
    }
    if (Object.hasOwn(collectionForDataset, dataset)) {
      const collection = collectionForDataset[dataset as keyof typeof collectionForDataset];
      const data = responseRecords(await this.send(collectionRequest(collection, selection)), collection.toUpperCase());
      return { company: name, dataset, data, accounting_status: 'unreconciled' };
    }
    const period = periodSchema.parse(dates);
    const variables = selection + dateVariables(period);
    if (Object.hasOwn(nativeReportForDataset, dataset)) {
      const report = nativeReportForDataset[dataset as keyof typeof nativeReportForDataset];
      const xml = await this.send(envelope('Data', report, variables));
      const { envelope: source, body } = decodeResponse(xml);
      if (Object.keys(object(body?.DATA) ?? source).filter((key) => !['HEADER','BODY'].includes(key)).length === 0) {
        throw new Error('Tally returned an empty or unsupported native report');
      }
      const data: unknown = reportParser.parse(xml);
      return { company: name, dataset, period, data, layout: 'native-xml-tree', accounting_status: 'unreconciled' };
    }
    if (dataset !== 'vouchers' && !Object.hasOwn(voucherTypeForDataset, dataset) &&
        !projectionDatasets.some((item) => item === dataset)) throw new Error('Unsupported dataset');
    const selectedLedger = dataset === 'bank-transactions' || dataset === 'gst-transactions' ? companyName.parse(ledger) : undefined;
    const type = voucherType ? companyName.parse(voucherType) : voucherTypeForDataset[dataset as keyof typeof voucherTypeForDataset];
    const rows = responseRecords(await this.send(envelope('Data', 'DayBook', selection + dayBookVariables(period))), 'VOUCHER');
    const seen = new Map<string, Xml>();
    for (const row of rows) {
      const date = isoDate(row.DATE);
      if (date < period.from || date > period.to) throw new Error('Tally returned a voucher outside the selected period');
      if (type && type !== required(row.VOUCHERTYPENAME ?? row['@_VCHTYPE'], 'voucher type')) continue;
      if (!matchVoucherProjection(row, dataset, selectedLedger)) continue;
      const guid = required(row.GUID, 'voucher GUID');
      const existing = seen.get(guid);
      if (existing && JSON.stringify(existing) !== JSON.stringify(row)) throw new Error('Conflicting versions of a voucher in the same snapshot');
      seen.set(guid, row);
    }
    return { company: name, dataset, period, data: [...seen.values()], accounting_status: 'unreconciled' };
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
    const vouchers = responseRecords(await this.send(envelope('Data', 'DayBook', selection + dayBookVariables(period))), 'VOUCHER');
    return { company: { name: company }, period, voucherType, ledgers, receipts: uniqueReceipts(vouchers, period, voucherType) };
  }
}
