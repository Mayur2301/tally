import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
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

/** The synthetic fixture's vouchers dated `day`. */
export function fixtureVouchers(day: string) {
  return [...fixture('daybook.xml').matchAll(/<VOUCHER[ >][\s\S]*?<\/VOUCHER>/gu)]
    .map(([voucher]) => voucher).filter((voucher) => voucher.includes(`<DATE>${day}</DATE>`));
}

export function mockTally() {
  return createServer(async (request, response) => {
    request.setEncoding('utf8');
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 16_384) {
        response.writeHead(413).end();
        return;
      }
    }
    const company = body.includes('<ID>Tally SaaS Company</ID>');
    const ledgers = body.includes('<ID>Tally SaaS Ledger</ID>');
    const period = body.includes('<ID>Tally Workspace Period</ID>');
    const day = body.includes('<ID>Tally Workspace Vouchers</ID>') ? requestedDay(body) : undefined;
    const selected = body.includes('<SVCURRENTCOMPANY TYPE="String">Synthetic &amp; Co</SVCURRENTCOMPANY>');
    if (request.method !== 'POST' || !body.includes('<TALLYREQUEST>Export</TALLYREQUEST>') ||
        !(company || (selected && (ledgers || period || day)))) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    response.end(company ? fixture('companies.xml') : ledgers ? fixture('ledgers.xml')
      : period ? periodResponse(body) : voucherCollection(fixtureVouchers(day!)));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  mockTally().listen(19000, '127.0.0.1', () => console.log('Synthetic Tally mock listening on 127.0.0.1:19000'));
}
