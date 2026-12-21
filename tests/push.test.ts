import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { TallyClient } from '../packages/tally-engine/src/index.ts';
import type { PushTask } from '../packages/tally-engine/src/push.ts';
import { fixture, requestText } from './mock-tally.ts';

async function start(handler: (body: string) => { status?: number; xml: string }) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { status = 200, xml } = handler(requestText(chunks));
    response.writeHead(status, { 'Content-Type': 'text/xml; charset=utf-8' }).end(xml);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, client: new TallyClient('127.0.0.1', address.port, 2000) };
}

function importResult(created: number, altered: number, lineErrors: string[] = []) {
  return '<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><IMPORTRESULT>' +
    `<CREATED>${created}</CREATED><ALTERED>${altered}</ALTERED><ERRORS>${lineErrors.length}</ERRORS></IMPORTRESULT>` +
    lineErrors.map((message) => `<LINEERROR>${message}</LINEERROR>`).join('') + '</DATA></BODY></ENVELOPE>';
}

// The exact shape a real TallyPrime instance answers Import Data with: a flat <RESPONSE>, not the
// <ENVELOPE><BODY><DATA><IMPORTRESULT> shape used above - confirmed against a live installation.
function realImportResponse(created: number, altered: number) {
  return `<RESPONSE><CREATED>${created}</CREATED><ALTERED>${altered}</ALTERED><DELETED>0</DELETED>` +
    '<LASTVCHID>0</LASTVCHID><LASTMID>0</LASTMID><COMBINED>0</COMBINED><IGNORED>0</IGNORED>' +
    '<ERRORS>0</ERRORS><CANCELLED>0</CANCELLED><EXCEPTIONS>0</EXCEPTIONS></RESPONSE>';
}

// AlterID, not MasterID: MasterID is a Voucher-only native field, confirmed against a live TallyPrime instance.
function masterReadback(name: string, guid: string, alterId: string) {
  return `<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>` +
    `<LEDGER><NAME>${name}</NAME><GUID>${guid}</GUID><ALTERID>${alterId}</ALTERID></LEDGER>` +
    '</COLLECTION></DATA></BODY></ENVELOPE>';
}

function voucherDay(day: string, remoteId: string, guid: string) {
  return '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>' +
    `<VOUCHER><DATE>${day}</DATE><VOUCHERTYPENAME>Payment</VOUCHERTYPENAME><VOUCHERNUMBER>1</VOUCHERNUMBER>` +
    `<GUID>${guid}</GUID><MASTERID>7</MASTERID><REMOTEID>${remoteId}</REMOTEID><ISOPTIONAL>No</ISOPTIONAL>` +
    '<ISCANCELLED>No</ISCANCELLED></VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>';
}

const ledgerTask: PushTask = {
  collection: 'ledgers', externalId: 'erp-cust-1', action: 'create', fields: { name: 'Acme Corp' },
};

test('creates a ledger and reads back its Tally identity', async (t) => {
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    if (body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
      assert.match(body, /<LEDGER NAME="Acme Corp" ACTION="Create">/u);
      assert.match(body, /<REMOTEID>erp-cust-1<\/REMOTEID>/u);
      return { xml: importResult(1, 0) };
    }
    return { xml: masterReadback('Acme Corp', 'guid-123', '42') };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co', [ledgerTask]);
  assert.deepEqual(outcome, { externalId: 'erp-cust-1', outcome: 'created', guid: 'guid-123', masterId: '42' });
});

test('creates a ledger against the flat RESPONSE shape a real TallyPrime instance actually sends, with no VERSION header', async (t) => {
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    if (body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
      assert.doesNotMatch(body, /<VERSION>/u);
      return { xml: realImportResponse(1, 0) };
    }
    return { xml: masterReadback('Acme Corp', 'guid-123', '42') };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co', [ledgerTask]);
  assert.deepEqual(outcome, { externalId: 'erp-cust-1', outcome: 'created', guid: 'guid-123', masterId: '42' });
});

test('alters an existing ledger when a GUID is already known', async (t) => {
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    if (body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
      assert.match(body, /<LEDGER NAME="Acme Corp" ACTION="Alter">/u);
      assert.match(body, /<GUID>guid-123<\/GUID>/u);
      return { xml: importResult(0, 1) };
    }
    return { xml: masterReadback('Acme Corp', 'guid-123', '42') };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co',
    [{ ...ledgerTask, action: 'alter', guid: 'guid-123', fields: { name: 'Acme Corp', creditLimit: '50000' } }]);
  assert.equal(outcome?.outcome, 'altered');
});

test('reports a duplicate instead of a plain failure', async (t) => {
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    return { xml: importResult(0, 0, ['Ledger "Acme Corp" already exists']) };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co', [ledgerTask]);
  assert.equal(outcome?.outcome, 'duplicate');
});

test('reports an exception with Tally\'s message', async (t) => {
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    return { xml: importResult(0, 0, ['Parent group does not exist']) };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co', [ledgerTask]);
  assert.equal(outcome?.outcome, 'exception');
  assert.match(outcome?.message ?? '', /Parent group does not exist/u);
});

test('resolves a mixed batch record by record after any line error', async (t) => {
  let imports = 0;
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    if (body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
      imports += 1;
      if (imports === 1) return { xml: importResult(1, 0, ['Parent group does not exist']) };
      return { xml: body.includes('bad-row') ? importResult(0, 0, ['Parent group does not exist']) : importResult(1, 0) };
    }
    return { xml: masterReadback('Acme Corp', 'guid-123', '42') };
  });
  t.after(() => server.close());
  const second: PushTask = { collection: 'ledgers', externalId: 'bad-row', action: 'create', fields: { name: 'bad-row' } };
  const outcomes = await client.pushRecords('Synthetic & Co', [ledgerTask, second]);
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes.find((o) => o.externalId === 'erp-cust-1')?.outcome, 'created');
  assert.equal(outcomes.find((o) => o.externalId === 'bad-row')?.outcome, 'exception');
});

test('creates a voucher and reads it back by REMOTEID', async (t) => {
  const task: PushTask = {
    collection: 'vouchers', externalId: 'erp-pay-9', action: 'create',
    fields: { date: '2026-04-05', voucherTypeName: 'Payment', postings: [
      { ledger: 'Bank', amount: '-100' }, { ledger: 'Supplier', amount: '100' },
    ] },
  };
  const { server, client } = await start((body) => {
    if (body.includes('<ID>Tally SaaS Company</ID>')) return { xml: fixture('companies.xml') };
    if (body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
      assert.match(body, /<VOUCHER VCHTYPE="Payment" ACTION="Create">/u);
      assert.match(body, /<ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-100<\/AMOUNT>/u);
      return { xml: importResult(1, 0) };
    }
    if (body.includes('<ID>Tally Workspace Period</ID>')) {
      return { xml: '<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION><COMPANY NAME="Synthetic &amp; Co">' +
        '<WORKSPACEFROM TYPE="Date">20260405</WORKSPACEFROM><WORKSPACETO TYPE="Date">20260405</WORKSPACETO>' +
        '</COMPANY></COLLECTION></DATA></BODY></ENVELOPE>' };
    }
    return { xml: voucherDay('20260405', 'erp-pay-9', 'guid-v1') };
  });
  t.after(() => server.close());
  const [outcome] = await client.pushRecords('Synthetic & Co', [task]);
  assert.deepEqual(outcome, { externalId: 'erp-pay-9', outcome: 'created', guid: 'guid-v1', masterId: '7' });
});

test('reports unknown when the push request never completes', async () => {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  reservation.close();
  const client = new TallyClient('127.0.0.1', address.port, 500);
  const [outcome] = await client.pushRecords('Synthetic & Co', [ledgerTask]);
  assert.equal(outcome?.outcome, 'unknown');
});
