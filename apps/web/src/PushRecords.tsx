import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';

export type DraftRecord = { id: string; external_id: string; fields: Record<string, unknown>; status: string;
  message: string | null; tally_guid: string | null; updated_at: string };

const recordTypes = [
  ['ledgers', 'Ledger'], ['groups', 'Group'], ['stock-items', 'Stock item'],
  ['stock-groups', 'Stock group'], ['cost-centres', 'Cost centre'], ['vouchers', 'Voucher'],
] as const;
type RecordType = typeof recordTypes[number][0];

const templates: Record<RecordType, string> = {
  ledgers: '{\n  "name": "",\n  "parent": "",\n  "openingBalance": "0",\n  "closingBalance": "0",\n  "creditLimit": "",\n  "partyGstin": ""\n}',
  groups: '{\n  "name": "",\n  "parent": ""\n}',
  'stock-items': '{\n  "name": "",\n  "parent": "",\n  "baseUnits": "",\n  "openingBalance": "0",\n  "openingValue": "0",\n  "closingBalance": "0",\n  "closingValue": "0"\n}',
  'stock-groups': '{\n  "name": "",\n  "parent": ""\n}',
  'cost-centres': '{\n  "name": "",\n  "parent": ""\n}',
  vouchers: '{\n  "date": "",\n  "voucherTypeName": "",\n  "partyLedgerName": "",\n  "narration": "",\n  "reference": "",\n  "postings": [\n    { "ledger": "", "amount": "0" },\n    { "ledger": "", "amount": "0" }\n  ]\n}',
};

export default function PushRecords({ companies, busy, run, list, save, push, poll }: {
  companies: { id: string; name: string; write_enabled?: boolean }[];
  busy: boolean;
  run: (action: () => Promise<void>) => Promise<void>;
  list: (companyId: string, collection: RecordType) => Promise<DraftRecord[]>;
  save: (companyId: string, collection: RecordType, externalId: string, fields: unknown) => Promise<DraftRecord>;
  push: (id: string) => Promise<{ job_id: string }>;
  poll: (id: string) => Promise<DraftRecord & { status: string }>;
}) {
  const [companyId, setCompanyId] = useState('');
  const [collection, setCollection] = useState<RecordType>('ledgers');
  const [externalId, setExternalId] = useState('');
  const [text, setText] = useState(templates.ledgers);
  const [error, setError] = useState('');
  const company = companies.find((item) => item.id === companyId) ?? companies[0];
  const records = useQuery({
    queryKey: ['push-records', company?.id, collection],
    enabled: !!company,
    refetchInterval: 5000,
    queryFn: () => list(company!.id, collection),
  });

  async function saveDraft() {
    setError('');
    let fields: unknown;
    try { fields = JSON.parse(text); }
    catch { setError('Fields must be valid JSON.'); return; }
    if (!externalId.trim()) { setError('Give this record an ID — any text you choose, used to match it on a repeat push.'); return; }
    await run(async () => {
      await save(company!.id, collection, externalId.trim(), fields);
      await records.refetch();
    });
  }
  async function pushDraft(id: string) {
    await run(async () => {
      await push(id);
      await records.refetch();
      // Give the connector a little time to pick the job up and report back, then settle on whatever it reports.
      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const row = await poll(id);
        if (row.status !== 'pushing') break;
      }
      await records.refetch();
    });
  }

  if (!company) return <p>Authorise a company in the paired Tally Connector to push records.</p>;
  return <>
    <p className="section-intro">Create or edit one record, save it, then push it into {company.name}'s TallyPrime
      through the paired connector. Pushing the same record ID again alters that same record instead of creating a
      duplicate, once Tally has confirmed it once.</p>
    {!company.write_enabled && <p role="alert">
      Pushed changes are not allowed for this company yet. Turn it on from Tally companies first.</p>}
    <div className="export-form">
      <label>Company<select value={company.id} onChange={(event) => setCompanyId(event.target.value)}>
        {companies.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Record type<select value={collection} onChange={(event) => {
        const next = event.target.value as RecordType;
        setCollection(next); setText(templates[next]); setExternalId('');
      }}>{recordTypes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <label>Record ID<input value={externalId} onChange={(event) => setExternalId(event.target.value)}
        placeholder="e.g. ZZ-TEST-1 — reused to alter the same record later" /></label>
    </div>
    <label>Fields (JSON)<textarea rows={8} value={text} onChange={(event) => setText(event.target.value)} /></label>
    {error && <p role="alert">{error}</p>}
    <button className="primary" disabled={busy} onClick={() => void saveDraft()}>Save draft</button>

    <h3>Drafts for {company.name} · {recordTypes.find(([id]) => id === collection)?.[1]}</h3>
    {records.isLoading ? <p>Loading...</p> : records.data?.length ? <div className="table-scroll"><table>
      <thead><tr><th scope="col">ID</th><th scope="col">Fields</th><th scope="col">Status</th>
        <th scope="col">Tally GUID</th><th scope="col">Message</th><th scope="col"></th></tr></thead>
      <tbody>{records.data.map((row) => <tr key={row.id}>
        <td>{row.external_id}</td>
        <td><pre className="ledger-detail-cell">{JSON.stringify(row.fields)}</pre></td>
        <td><span className={`status status-${row.status}`}>{row.status}</span></td>
        <td>{row.tally_guid ?? '—'}</td>
        <td>{row.message ?? '—'}</td>
        <td><button className="secondary" disabled={busy || row.status === 'pushing' || !company.write_enabled}
          onClick={() => void pushDraft(row.id)}>{row.tally_guid ? 'Push alter' : 'Push create'}</button></td>
      </tr>)}</tbody>
    </table></div> : <p>No drafts yet for this record type.</p>}
  </>;
}
