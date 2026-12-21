import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { TallyClient } from '../packages/tally-engine/src/index.ts';
import { fixture, requestText, voucherCollection } from './mock-tally.ts';

test('customer ledgers include groups below Sundry Debtors, ask for every field and keep Tally\'s exact text', async (t) => {
  let asked = '';
  let contentType: string | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    asked = body;
    contentType = request.headers['content-type'];
    // A request in UTF-16 is answered in UTF-16.
    response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-16' });
    response.end(Buffer.from(voucherCollection([
      '<LEDGER NAME="Direct – “quoted”"><PARENT>Sundry Debtors</PARENT><ADDRESS>Pune ₹ पुणे</ADDRESS></LEDGER>',
      '<LEDGER NAME="Nested"><PARENT>MSTS - Sundry Debtors</PARENT></LEDGER>',
    ]), 'utf16le'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const result = await new TallyClient('127.0.0.1', address.port).dataset('Synthetic & Co', 'customer-ledgers');

  assert.equal(contentType, 'text/xml; charset=utf-16');
  assert.match(asked, /<CHILDOF>\$\$GroupSundryDebtors<\/CHILDOF><BELONGSTO>Yes<\/BELONGSTO>/u);
  assert.match(asked, /<FETCH>\*<\/FETCH>/u);
  const rows = result.data as { '@_NAME': string; PARENT: string; ADDRESS?: string }[];
  assert.deepEqual(rows.map((row) => row['@_NAME']), ['Direct – “quoted”', 'Nested']);
  assert.equal(rows[0]?.ADDRESS, 'Pune ₹ पुणे');
});

test('a customer ledger fetch too large for every field automatically retries with the narrow field list', async (t) => {
  const asked: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = requestText(chunks);
    if (body.includes('<ID>Tally SaaS Company</ID>')) return response.end(fixture('companies.xml'));
    asked.push(body);
    response.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-16' });
    const everyField = body.includes('<FETCH>*</FETCH>');
    response.end(Buffer.from(voucherCollection([everyField
      ? `<LEDGER NAME="Huge"><PARENT>Sundry Debtors</PARENT><NOTE>${'x'.repeat(33 * 1024 * 1024)}</NOTE></LEDGER>`
      : '<LEDGER NAME="Huge"><PARENT>Sundry Debtors</PARENT></LEDGER>']), 'utf16le'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const result = await new TallyClient('127.0.0.1', address.port).dataset('Synthetic & Co', 'customer-ledgers');

  assert.equal(asked.length, 2, 'the oversized full-field attempt and the narrow-field retry');
  assert.match(asked[0]!, /<FETCH>\*<\/FETCH>/u);
  assert.match(asked[1]!, /<FETCH>Name, Parent, GUID,/u);
  assert.doesNotMatch(asked[1]!, /<FETCH>\*<\/FETCH>/u);
  const rows = result.data as { '@_NAME': string }[];
  assert.deepEqual(rows.map((row) => row['@_NAME']), ['Huge']);
});
