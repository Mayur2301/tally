import { sourceCollections } from '../../types/src/index.ts';
import type { PushRecord } from '../../validation/src/index.ts';

/** A push record together with the Tally identity resolved for it, when one is already known. */
export type PushTask = PushRecord & { guid?: string };

const escapeXml = (value: string) => value.replace(/[&<>"']/gu, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[character]!);

// The field each writable master collection accepts, and the Tally XML tag it is sent under. This is the same
// surface those collections are read with (see masterFetch and customerFetch in index.ts), kept intentionally small.
const masterFieldTag: Record<string, string> = {
  parent: 'PARENT', openingBalance: 'OPENINGBALANCE', closingBalance: 'CLOSINGBALANCE',
  creditLimit: 'CREDITLIMIT', partyGstin: 'PARTYGSTIN', baseUnits: 'BASEUNITS',
  openingValue: 'OPENINGVALUE', closingValue: 'CLOSINGVALUE',
};

type MasterTask = Extract<PushTask, { collection: 'ledgers' | 'groups' | 'stock-items' | 'stock-groups' | 'cost-centres' }>;
type VoucherTask = Extract<PushTask, { collection: 'vouchers' }>;

function masterMessage(task: MasterTask) {
  const tag = sourceCollections[task.collection].toUpperCase();
  const action = task.action === 'alter' ? 'Alter' : 'Create';
  const { name, ...rest } = task.fields as Record<string, string | undefined> & { name: string };
  if (name.includes('"')) throw new Error('Master names containing a double quote are not supported for push');
  const fields = Object.entries(rest).map(([key, raw]) => {
    const fieldTag = masterFieldTag[key];
    if (!fieldTag || raw === undefined) return '';
    return `<${fieldTag}>${escapeXml(raw)}</${fieldTag}>`;
  }).join('');
  const guidTag = task.guid ? `<GUID>${escapeXml(task.guid)}</GUID>` : '';
  return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><${tag} NAME="${escapeXml(name)}" ACTION="${action}">` +
    `${guidTag}<REMOTEID>${escapeXml(task.externalId)}</REMOTEID><NAME>${escapeXml(name)}</NAME>${fields}</${tag}></TALLYMESSAGE>`;
}

function voucherMessage(task: VoucherTask) {
  const action = task.action === 'alter' ? 'Alter' : 'Create';
  const { date, voucherTypeName, partyLedgerName, narration, reference, postings } = task.fields;
  const guidTag = task.guid ? `<GUID>${escapeXml(task.guid)}</GUID>` : '';
  const entries = postings.map(({ ledger, amount }) =>
    '<ALLLEDGERENTRIES.LIST>' +
    `<LEDGERNAME>${escapeXml(ledger)}</LEDGERNAME>` +
    `<ISDEEMEDPOSITIVE>${amount.trim().startsWith('-') ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>` +
    `<AMOUNT>${escapeXml(amount)}</AMOUNT></ALLLEDGERENTRIES.LIST>`).join('');
  return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${escapeXml(voucherTypeName)}" ACTION="${action}">` +
    `${guidTag}<REMOTEID>${escapeXml(task.externalId)}</REMOTEID><DATE>${date.replaceAll('-', '')}</DATE>` +
    `<VOUCHERTYPENAME>${escapeXml(voucherTypeName)}</VOUCHERTYPENAME>` +
    (partyLedgerName ? `<PARTYLEDGERNAME>${escapeXml(partyLedgerName)}</PARTYLEDGERNAME>` : '') +
    (narration ? `<NARRATION>${escapeXml(narration)}</NARRATION>` : '') +
    (reference ? `<REFERENCE>${escapeXml(reference)}</REFERENCE>` : '') +
    `${entries}</VOUCHER></TALLYMESSAGE>`;
}

/** One Tally Import envelope covering every task in the batch, sent as a single HTTP request. A `<VERSION>` tag in
 *  the header, harmless for Export, makes a real TallyPrime instance reject an Import request outright with
 *  "Unknown Request, cannot be processed" - confirmed against a live installation, so it is deliberately omitted. */
export function buildImportEnvelope(selection: string, tasks: PushTask[]): string {
  const messages = tasks.map((task) => task.collection === 'vouchers' ? voucherMessage(task) : masterMessage(task)).join('');
  return '<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>' +
    '<BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>All Masters</REPORTNAME>' +
    `<STATICVARIABLES>${selection}</STATICVARIABLES></REQUESTDESC>` +
    `<REQUESTDATA>${messages}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
}
