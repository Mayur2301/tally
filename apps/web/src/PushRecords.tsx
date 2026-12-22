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

// Plain-field forms for the non-voucher collections; vouchers get their own postings-table form instead.
const simpleFieldDefs: Record<Exclude<RecordType, 'vouchers'>, { key: string; label: string; required?: boolean }[]> = {
  ledgers: [{ key: 'name', label: 'Name', required: true }, { key: 'parent', label: 'Under group' },
    { key: 'openingBalance', label: 'Opening balance' }, { key: 'closingBalance', label: 'Closing balance' },
    { key: 'creditLimit', label: 'Credit limit' }, { key: 'partyGstin', label: 'GSTIN' }],
  groups: [{ key: 'name', label: 'Name', required: true }, { key: 'parent', label: 'Under group' }],
  'stock-items': [{ key: 'name', label: 'Name', required: true }, { key: 'parent', label: 'Under group' },
    { key: 'baseUnits', label: 'Base unit' }, { key: 'openingBalance', label: 'Opening quantity' },
    { key: 'openingValue', label: 'Opening value' }, { key: 'closingBalance', label: 'Closing quantity' },
    { key: 'closingValue', label: 'Closing value' }],
  'stock-groups': [{ key: 'name', label: 'Name', required: true }, { key: 'parent', label: 'Under group' }],
  'cost-centres': [{ key: 'name', label: 'Name', required: true }, { key: 'parent', label: 'Under cost centre' }],
};
const voucherTypeOptions = ['Payment', 'Receipt', 'Journal', 'Contra'];
type Posting = { ledger: string; amount: string };
const blankPostings = (): Posting[] => [{ ledger: '', amount: '' }, { ledger: '', amount: '' }];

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
  const [mode, setMode] = useState<'simple' | 'json'>('simple');
  const [simpleValues, setSimpleValues] = useState<Record<string, string>>({});
  const [voucherDate, setVoucherDate] = useState('');
  const [voucherType, setVoucherType] = useState('Payment');
  const [voucherParty, setVoucherParty] = useState('');
  const [voucherNarration, setVoucherNarration] = useState('');
  const [voucherReference, setVoucherReference] = useState('');
  const [postings, setPostings] = useState<Posting[]>(blankPostings());
  const [error, setError] = useState('');
  const company = companies.find((item) => item.id === companyId) ?? companies[0];
  const records = useQuery({
    queryKey: ['push-records', company?.id, collection],
    enabled: !!company,
    refetchInterval: 5000,
    queryFn: () => list(company!.id, collection),
  });

  function buildSimpleFields(): unknown {
    if (collection === 'vouchers') {
      if (!voucherDate.trim()) { setError('Give the voucher a date.'); return undefined; }
      if (!voucherType.trim()) { setError('Give the voucher a type.'); return undefined; }
      const filled = postings.filter((row) => row.ledger.trim() && row.amount.trim());
      if (filled.length < 2) { setError('Add at least two postings, each with a ledger and an amount.'); return undefined; }
      return { date: voucherDate, voucherTypeName: voucherType.trim(),
        ...(voucherParty.trim() ? { partyLedgerName: voucherParty.trim() } : {}),
        ...(voucherNarration.trim() ? { narration: voucherNarration.trim() } : {}),
        ...(voucherReference.trim() ? { reference: voucherReference.trim() } : {}),
        postings: filled.map((row) => ({ ledger: row.ledger.trim(), amount: row.amount.trim() })) };
    }
    const defs = simpleFieldDefs[collection];
    const missing = defs.find((def) => def.required && !simpleValues[def.key]?.trim());
    if (missing) { setError(`Give this record a ${missing.label.toLowerCase()}.`); return undefined; }
    const fields: Record<string, string> = {};
    for (const def of defs) if (simpleValues[def.key]?.trim()) fields[def.key] = simpleValues[def.key]!.trim();
    return fields;
  }

  async function saveDraft() {
    setError('');
    let fields: unknown;
    if (mode === 'json') {
      try { fields = JSON.parse(text); }
      catch { setError('Fields must be valid JSON.'); return; }
    } else {
      fields = buildSimpleFields();
      if (fields === undefined) return;
    }
    if (!externalId.trim()) { setError('Give this record an ID — any text you choose, used to match it on a repeat push.'); return; }
    await run(async () => {
      await save(company!.id, collection, externalId.trim(), fields);
      await records.refetch();
      setSimpleValues({}); setVoucherDate(''); setVoucherParty(''); setVoucherNarration('');
      setVoucherReference(''); setPostings(blankPostings());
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
        setSimpleValues({}); setVoucherDate(''); setVoucherParty(''); setVoucherNarration('');
        setVoucherReference(''); setPostings(blankPostings());
      }}>{recordTypes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <label>Record ID<input value={externalId} onChange={(event) => setExternalId(event.target.value)}
        placeholder="e.g. ZZ-TEST-1 — reused to alter the same record later" /></label>
    </div>
    <div className="export-form">
      <label><input type="radio" name="push-mode" checked={mode === 'simple'}
        onChange={() => setMode('simple')} /> Simple form</label>
      <label><input type="radio" name="push-mode" checked={mode === 'json'}
        onChange={() => setMode('json')} /> Advanced (JSON)</label>
    </div>
    {mode === 'json'
      ? <label>Fields (JSON)<textarea rows={8} value={text} onChange={(event) => setText(event.target.value)} /></label>
      : collection === 'vouchers'
        ? <>
          <div className="export-form">
            <label>Date<input type="date" value={voucherDate} onChange={(event) => setVoucherDate(event.target.value)} /></label>
            <label>Voucher type<input list="voucher-types" value={voucherType}
              onChange={(event) => setVoucherType(event.target.value)} />
              <datalist id="voucher-types">{voucherTypeOptions.map((type) => <option key={type} value={type} />)}</datalist></label>
            <label>Party ledger<input value={voucherParty} onChange={(event) => setVoucherParty(event.target.value)} /></label>
            <label>Narration<input value={voucherNarration} onChange={(event) => setVoucherNarration(event.target.value)} /></label>
            <label>Reference<input value={voucherReference} onChange={(event) => setVoucherReference(event.target.value)} /></label>
          </div>
          <table><thead><tr><th scope="col">Ledger</th><th scope="col">Amount</th><th scope="col"></th></tr></thead>
            <tbody>{postings.map((row, index) => <tr key={index}>
              <td><input value={row.ledger} onChange={(event) => setPostings((prev) =>
                prev.map((item, idx) => idx === index ? { ...item, ledger: event.target.value } : item))} /></td>
              <td><input value={row.amount} onChange={(event) => setPostings((prev) =>
                prev.map((item, idx) => idx === index ? { ...item, amount: event.target.value } : item))} /></td>
              <td>{postings.length > 2 && <button type="button" className="secondary"
                onClick={() => setPostings((prev) => prev.filter((_, idx) => idx !== index))}>Remove</button>}</td>
            </tr>)}</tbody></table>
          <button type="button" className="secondary" onClick={() => setPostings((prev) => [...prev, { ledger: '', amount: '' }])}>
            Add posting</button>
          <p className="helper">A negative amount is a debit and a positive amount is a credit, as Tally stores it.</p>
        </>
        : <div className="export-form">{simpleFieldDefs[collection].map((def) => <label key={def.key}>
          {def.label}{def.required ? ' *' : ''}
          <input value={simpleValues[def.key] ?? ''}
            onChange={(event) => setSimpleValues((prev) => ({ ...prev, [def.key]: event.target.value }))} />
        </label>)}</div>}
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
