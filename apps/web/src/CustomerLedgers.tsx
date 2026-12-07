import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { customerExportFormats, customerLedgerExport, type CustomerExportFormat } from './customer-ledger-export.ts';

const standardColumns = ['Company', 'Customer ledger', 'Ledger group', 'Opening balance', 'Closing balance'];

function field(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  return value && typeof value === 'object' && '#text' in value ? field(value['#text']) : '';
}

function ledgerFields(record: Record<string, unknown>) {
  const columns = new Map<string, string[]>();
  function visit(value: unknown, path: string) {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, path));
      return;
    }
    const text = field(value);
    if (path && text) {
      const values = columns.get(path) ?? [];
      values.push(text);
      columns.set(path, values);
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === '#text' || key.startsWith('@_')) continue;
        const label = key.replace(/\.LIST$/u, '');
        visit(child, path ? path + ' / ' + label : label);
      }
    }
  }
  visit(record, '');
  return new Map([...columns].map(([name, values]) => [name, values.join('\n')]));
}

export default function CustomerLedgers({ companies, jobs, getUrl, sync, busy }: {
  companies: { id: string; name: string }[];
  jobs: { id: string; company_id: string; status: string; dataset?: string }[];
  getUrl: (id: string) => Promise<string>;
  sync: (event: FormEvent<HTMLFormElement>) => void;
  busy: boolean;
}) {
  const [selection, setSelection] = useState('');
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(50);
  const [showAll, setShowAll] = useState(false);
  const [format, setFormat] = useState<CustomerExportFormat>('Excel');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const company = companies.find(({ id }) => id === selection) ?? companies[0];
  const related = jobs.filter((job) => job.company_id === company?.id && ['ledgers', 'customer-ledgers'].includes(job.dataset ?? ''));
  const latest = related[0];
  const completed = related.find((job) => job.status === 'completed');
  const result = useQuery({
    queryKey: ['customer-ledgers', completed?.id],
    enabled: !!completed,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const response = await fetch(await getUrl(completed!.id), { signal });
      if (!response.ok) throw new Error('This export is unavailable. Sync customer ledgers again.');
      const payload = await response.json();
      if (!['ledgers', 'customer-ledgers'].includes(payload?.dataset) || !Array.isArray(payload.data)) throw new Error('Invalid ledger export.');
      const records: Record<string, unknown>[] = payload.data;
      return records.flatMap((row: Record<string, unknown>) => {
        if (!row || typeof row !== 'object') return [];
        const name = field(row.NAME) || field(row['@_NAME']);
        const group = field(row.PARENT);
        return name && group.toLowerCase() === 'sundry debtors'
          ? [{ name, group, opening: field(row.OPENINGBALANCE), closing: field(row.CLOSINGBALANCE), fields: ledgerFields(row) }] : [];
      }).sort((a, b) => a.name.localeCompare(b.name));
    },
  });
  if (!company) return <p>Authorise a company in the paired Tally Connector to sync customer ledgers.</p>;
  const matching = result.data?.filter(({ name }) => name.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const displayed = new Set(['NAME', 'PARENT', 'OPENINGBALANCE', 'CLOSINGBALANCE']);
  const extraColumns = [...new Set(result.data?.flatMap(({ fields }) => [...fields.keys()]) ?? [])]
    .filter((key) => !displayed.has(key) && !standardColumns.includes(key)).sort();
  const visibleColumns = showAll ? extraColumns : [];
  const pending = !!latest && ['pending', 'claimed', 'processing', 'uploading'].includes(latest.status);
  async function download() {
    setExporting(true);
    setExportError('');
    try {
      const rows = matching.map((row) => [company!.name, row.name, row.group, row.opening, row.closing,
        ...extraColumns.map((key) => row.fields.get(key) ?? '')]);
      const { blob, extension } = await customerLedgerExport(format, [...standardColumns, ...extraColumns], rows);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'customer-ledgers.' + extension;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Unable to export customer ledgers.');
    } finally {
      setExporting(false);
    }
  }
  return <>
    <form className="export-form" onSubmit={sync}>
      <label>Company<select name="company" value={company.id} onChange={(event) => {
        setSelection(event.target.value);
        setFilter('');
        setLimit(50);
      }}>{companies.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select></label>
      <button className="primary" disabled={busy || pending}>Sync all customer fields</button>
      <label>Export format<select value={format} onChange={(event) => setFormat(event.target.value as CustomerExportFormat)}>
        {customerExportFormats.map((item) => <option key={item} value={item}>{item === 'SQL' ? 'SQL (PostgreSQL)' : item}</option>)}
      </select></label>
      <button type="button" className="secondary" disabled={exporting || !matching.length} onClick={() => void download()}>
        {exporting ? 'Preparing export...' : 'Export customer data'}
      </button>
    </form>
    {exportError && <p role="alert">{exportError}</p>}
    {pending && <p role="status">Sync in progress. Keep TallyPrime and the paired connector open.</p>}
    {latest && ['failed', 'expired', 'cancelled'].includes(latest.status) && <p role="status">Latest sync {latest.status}.</p>}
    {!completed && !pending && <p>Sync this company to view its Sundry Debtors ledgers.</p>}
    {completed && result.isPending && <p role="status">Loading customer ledgersâ€¦</p>}
    {result.error && <p role="alert">{result.error.message}</p>}
    {result.data && <>
      <label>Filter customers<input value={filter} onChange={(event) => { setFilter(event.target.value); setLimit(50); }} /></label>
      {extraColumns.length > 0 && <label><input type="checkbox" checked={showAll}
        onChange={(event) => setShowAll(event.target.checked)} /> Show all {extraColumns.length + 5} columns</label>}
      <p>{matching.length} matching customer ledgers</p>
      <div className="table-scroll"><table>
        <thead><tr>{[...standardColumns, ...visibleColumns].map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>{matching.slice(0, limit).map((row) => <tr key={row.name}><td>{company.name}</td><td>{row.name}</td><td>{row.group}</td><td>{row.opening}</td><td>{row.closing}</td>
          {visibleColumns.map((key) => <td key={key} className="ledger-detail-cell">{row.fields.get(key)}</td>)}
        </tr>)}</tbody>
      </table></div>
      {matching.length > limit && <button className="secondary" onClick={() => setLimit(limit + 50)}>Show more customers</button>}
    </>}
  </>;
}
