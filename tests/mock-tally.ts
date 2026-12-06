import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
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
    const daybook = body.includes('<ID>DayBook</ID>') &&
      body.includes('<SVFROMDATE TYPE="Date">20260401</SVFROMDATE>') &&
      body.includes('<SVTODATE TYPE="Date">20260430</SVTODATE>');
    const selected = body.includes('<SVCURRENTCOMPANY TYPE="String">Synthetic &amp; Co</SVCURRENTCOMPANY>');
    if (request.method !== 'POST' || !body.includes('<TALLYREQUEST>Export</TALLYREQUEST>') ||
        !(company || (selected && (ledgers || daybook)))) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    response.end(fixture(company ? 'companies.xml' : ledgers ? 'ledgers.xml' : 'daybook.xml'));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  mockTally().listen(19000, '127.0.0.1', () => console.log('Synthetic Tally mock listening on 127.0.0.1:19000'));
}
