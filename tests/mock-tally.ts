import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

/** The text of a request to Tally, which the engine sends in UTF-16. */
export function requestText(chunks: Uint8Array[]) {
  return Buffer.concat(chunks).toString('utf16le');
}

/** The period a request names, as Tally's YYYYMMDD strings. */
export function requestedPeriod(body: string) {
  return {
    from: body.match(/<SVFROMDATE TYPE="Date">(\d{8})<\/SVFROMDATE>/u)?.[1] ?? '',
    to: body.match(/<SVTODATE TYPE="Date">(\d{8})<\/SVTODATE>/u)?.[1] ?? '',
  };
}

/**
 * Answers the engine's period check with the period Tally applies. A licensed TallyPrime applies any period. Pass
 * `accepts` to emulate Educational mode, which applies only the 1st, 2nd and 31st and otherwise leaves the period blank.
 */
export function periodResponse(body: string, accepts: (date: string) => boolean = () => true) {
  const { from, to } = requestedPeriod(body);
  const applied = accepts(from) && accepts(to);
  return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><COMPANY NAME="Synthetic &amp; Co">' +
    `<WORKSPACEFROM TYPE="Date">${applied ? from : ''}</WORKSPACEFROM>` +
    `<WORKSPACETO TYPE="Date">${applied ? to : ''}</WORKSPACETO>` +
    '</COMPANY></COLLECTION></DATA></BODY></ENVELOPE>';
}

/** The single day a voucher request filters to. */
export function requestedDay(body: string) {
  return body.match(/ = (\d{8})<\/SYSTEM>/u)?.[1];
}

export function voucherCollection(vouchers: string[]) {
  return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' +
    vouchers.join('') + '</COLLECTION></DATA></BODY></ENVELOPE>';
}

/** The company's voucher types, each with the type it was created under. */
export function voucherTypeCollection(types: [name: string, parent: string][]) {
  return voucherCollection(types.map(([name, parent]) => `<VOUCHERTYPE NAME="${name}"><PARENT>${parent}</PARENT></VOUCHERTYPE>`));
}

/** The synthetic fixture's vouchers dated `day`. */
export function fixtureVouchers(day: string) {
  return [...fixture('daybook.xml').matchAll(/<VOUCHER[ >][\s\S]*?<\/VOUCHER>/gu)]
    .map(([voucher]) => voucher).filter((voucher) => voucher.includes(`<DATE>${day}</DATE>`));
}

/** A synthetic import reply: as many created or altered records as TALLYMESSAGE elements were sent. */
export function importResult(body: string) {
  const messages = [...body.matchAll(/<TALLYMESSAGE[\s\S]*?ACTION="(Create|Alter)"/gu)];
  const created = messages.filter(([, action]) => action === 'Create').length;
  const altered = messages.length - created;
  return '<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><IMPORTRESULT>' +
    `<CREATED>${created}</CREATED><ALTERED>${altered}</ALTERED><ERRORS>0</ERRORS></IMPORTRESULT></DATA></BODY></ENVELOPE>`;
}

let nextMasterId = 1;
const masterGuids = new Map<string, { tag: string; guid: string; masterId: string }>();

/** Records the name of every master an Import Data request just created or altered, so a later read-back can find it. */
export function registerPushedMasters(body: string) {
  for (const match of body.matchAll(/<(LEDGER|GROUP|STOCKITEM|STOCKGROUP|COSTCENTRE) NAME="([^"]*)" ACTION=/gu)) {
    const [, tag, name] = match;
    if (tag && name && !masterGuids.has(name)) masterGuids.set(name, { tag, guid: `mock-guid-${name}`, masterId: String(nextMasterId++) });
  }
}

/**
 * A synthetic read-back reply for every master pushed so far of the requested type. The real read-back (see
 * `readBackMaster` in the engine) fetches the whole collection with no FILTER/SYSTEM formula and matches the name in
 * code, because that combination, sent right after an Import Data write, reliably crashed a live TallyPrime
 * instance - so this mock must answer the same shape of request, not a filtered one.
 */
export function pushReadback(body: string) {
  const [, tag] = body.match(/<COLLECTION NAME="Tally Workspace Push Readback [^"]*"><TYPE>(\w+)<\/TYPE>/u) ?? [];
  if (!tag) return undefined;
  const matches = [...masterGuids.entries()].filter(([, identity]) => identity.tag.toUpperCase() === tag.toUpperCase());
  if (matches.length === 0) return undefined;
  // AlterID, not MasterID: MasterID is a Voucher-only native field, confirmed against a live TallyPrime instance.
  const records = matches.map(([name, identity]) =>
    `<${tag.toUpperCase()}><NAME>${name}</NAME><GUID>${identity.guid}</GUID><ALTERID>${identity.masterId}</ALTERID></${tag.toUpperCase()}>`);
  return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' + records.join('') + '</COLLECTION></DATA></BODY></ENVELOPE>';
}

export function mockTally() {
  return createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
      chunks.push(chunk);
      length += chunk.length;
      if (length > 32_768) {
        response.writeHead(413).end();
        return;
      }
    }
    const body = requestText(chunks);
    const company = body.includes('<ID>Tally SaaS Company</ID>');
    const ledgers = body.includes('<ID>Tally SaaS Ledger</ID>');
    const period = body.includes('<ID>Tally Workspace Period</ID>');
    const day = body.includes('<ID>Tally Workspace Vouchers</ID>') ? requestedDay(body) : undefined;
    const types = body.includes('<TYPE>VoucherType</TYPE>');
    const importing = body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>');
    if (importing) registerPushedMasters(body);
    const readback = importing ? undefined : pushReadback(body);
    const selected = body.includes('<SVCURRENTCOMPANY TYPE="String">Synthetic &amp; Co</SVCURRENTCOMPANY>');
    if (request.method !== 'POST' || !(importing || body.includes('<TALLYREQUEST>Export</TALLYREQUEST>')) ||
        !(importing || readback || company || (selected && (ledgers || period || types || day)))) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    response.end(importing ? importResult(body) : readback ? readback
      : company ? fixture('companies.xml') : ledgers ? fixture('ledgers.xml')
      : period ? periodResponse(body) : types ? voucherTypeCollection([]) : voucherCollection(fixtureVouchers(day!)));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  mockTally().listen(19000, '127.0.0.1', () => console.log('Synthetic Tally mock listening on 127.0.0.1:19000'));
}
