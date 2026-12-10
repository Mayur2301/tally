import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowRight, Building2, Database, Layers3, ListTree } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { sourceCollections, type SourceCollection } from '../../../packages/types/src/index.ts';
import { populatedSourceFields, sourceText, transactionLines, voucherSummary, type PopulatedSourceField } from '../../../packages/tally-engine/src/inspection.ts';

type Company = { id: string; name: string };
type Snapshot = { id: string; collection?: SourceCollection; status: string; created_at: string };
const pageSize = 30;
const label = (key: SourceCollection) => key === 'company' ? 'Company details'
  : key === 'groups' ? 'Accounting groups' : key[0]?.toUpperCase() + key.slice(1).replaceAll('-', ' ');

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function TreeField({ field, initiallyOpen = false }: { field: PopulatedSourceField; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const { name, text, children, isList } = field;
  const title = name.replace(/\.LIST$/u, '').replaceAll('_', ' ');
  if (!children.length) return <div className="whiteboard-field"><dt>{title}</dt><dd>{text}</dd></div>;
  return <div className="whiteboard-branch"><dt>
    <button type="button" className="text-button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? '−' : '+'} {title} ({children.length})
    </button>
  </dt>{open && <dd>{text && <p>{text}</p>}<dl>{children.map((child, index) =>
    <TreeField key={child.name} field={child} initiallyOpen={initiallyOpen && isList && index === 0} />)}</dl></dd>}</div>;
}

function Lane({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return <section className="whiteboard-lane" aria-label={title}>
    <h3>{icon}{title}</h3><div className="whiteboard-lane-content">{children}</div>
  </section>;
}

export default function CompanyWhiteboard({ scope, companies, list, getUrl, capture, busy }: {
  scope: string; companies: Company[];
  list: (company: string, offset: number) => Promise<Snapshot[]>;
  getUrl: (id: string) => Promise<string>;
  capture: (event: FormEvent<HTMLFormElement>) => void;
  busy: boolean;
}) {
  const [companyId, setCompanyId] = useState('');
  const [collection, setCollection] = useState<SourceCollection>('company');
  const [snapshotId, setSnapshotId] = useState('');
  const [group, setGroup] = useState('');
  const [ordinal, setOrdinal] = useState<number>();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const company = companies.find(({ id }) => id === companyId) ?? companies[0];
  const snapshots = useInfiniteQuery({
    queryKey: ['whiteboard-snapshots', scope, company?.id],
    enabled: !!company,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => list(company!.id, pageParam),
    getNextPageParam: (chunk, _pages, offset) => chunk.length === 100 && offset < 100000 ? offset + 100 : undefined,
    refetchInterval: 8000,
  });
  const history = snapshots.data?.pages.flat().filter((job) => job.collection === collection) ?? [];
  const completed = history.filter((job) => job.status === 'completed');
  const current = completed.find(({ id }) => id === snapshotId) ?? completed[0];
  const snapshot = useQuery({
    queryKey: ['whiteboard-records', scope, current?.id],
    enabled: !!current,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const response = await fetch(await getUrl(current!.id), { signal });
      if (!response.ok) throw new Error('The retained snapshot is unavailable or expired.');
      const payload = await response.json() as { collection?: unknown; records?: unknown };
      if (payload.collection !== collection || !Array.isArray(payload.records)) throw new Error('Invalid snapshot response.');
      return (payload.records as unknown[]).map((record, index) => {
        const source = object(record);
        const voucher = voucherSummary(record);
        const title = collection === 'vouchers' ? [voucher.type, voucher.number, voucher.date].filter(Boolean).join(' · ')
          : sourceText(source.NAME) || sourceText(source['@_NAME']);
        return { record, index, title: title || `Record ${index + 1}`, party: voucher.party,
          group: (collection === 'vouchers' ? voucher.type : sourceText(source.PARENT)) || 'Ungrouped' };
      });
    },
  });
  const records = snapshot.data ?? [];
  const groups = [...new Set(records.map((row) => row.group))].sort();
  const term = search.trim().toLowerCase();
  const matching = records.filter((row) => (!group || row.group === group) &&
    [row.title, row.group, row.party].some((value) => value.toLowerCase().includes(term)));
  const active = records.find((row) => row.index === ordinal) ?? (records.length === 1 ? records[0] : undefined);
  const voucherSections = active && collection === 'vouchers' ? transactionLines(active.record) : undefined;
  const fields = active ? populatedSourceFields(active.record) : [];
  const voucherFields = voucherSections ? populatedSourceFields(Object.fromEntries(
    [...voucherSections].map(([section, lines]) => [section, lines.map((line) => line.record)]))) : [];
  const latest = history[0];
  const pending = !!latest && ['pending', 'claimed', 'processing', 'uploading'].includes(latest.status);

  function clearSelection() { setOrdinal(undefined); setGroup(''); setSearch(''); setPage(0); }
  if (!company) return <p>Authorise a Tally company on the paired connector to populate the whiteboard.</p>;

  return <div className="company-whiteboard">
    <p>Follow the hierarchy from company to collection to source record. Capture collections individually, then browse the retained data offline.</p>
    <div className="whiteboard-toolbar">
      <form className="export-form" onSubmit={capture}>
        <input type="hidden" name="company" value={company.id} />
        <input type="hidden" name="collection" value={collection} />
        {collection === 'vouchers' && <>
          <label>From<input required type="date" name="from" /></label>
          <label>To<input required type="date" name="to" /></label>
        </>}
        <button className="primary" disabled={busy || pending}>Capture {label(collection).toLowerCase()}</button>
      </form>
      {completed.length > 0 && <label>Retained snapshot<select value={current?.id ?? ''} onChange={(event) => {
        setSnapshotId(event.target.value); clearSelection();
      }}>{completed.map((job) => <option value={job.id} key={job.id}>{new Date(job.created_at).toLocaleString()}</option>)}</select></label>}
      {snapshots.hasNextPage && <button className="secondary" disabled={snapshots.isFetchingNextPage}
        onClick={() => void snapshots.fetchNextPage()}>Load older snapshots</button>}
      {latest && <p role="status">Latest capture: {latest.status}</p>}
    </div>
    {(snapshot.error || snapshots.error) && <p role="alert">{(snapshot.error ?? snapshots.error)?.message}</p>}
    <div className="whiteboard-canvas">
      <Lane title="Companies" icon={<Building2 size={17} />}>
        {companies.map(({ id, name }) => <button type="button" key={id} aria-pressed={id === company.id} onClick={() => {
          setCompanyId(id); setSnapshotId(''); clearSelection();
        }}>{name}</button>)}
      </Lane>
      <ArrowRight className="whiteboard-connector" size={16} aria-hidden="true" />
      <Lane title="Collections" icon={<Database size={17} />}>
        {(Object.keys(sourceCollections) as SourceCollection[]).map((key) => <button type="button" key={key} aria-pressed={key === collection}
          onClick={() => { setCollection(key); setSnapshotId(''); clearSelection(); }}>{label(key)}</button>)}
      </Lane>
      <ArrowRight className="whiteboard-connector" size={16} aria-hidden="true" />
      <Lane title="Records" icon={<Layers3 size={17} />}>
        {current && snapshot.isPending ? <p role="status">Loading records...</p> : !current ? <p>No completed snapshot for this collection.</p> : <>
          {groups.length > 1 && <label>{collection === 'vouchers' ? 'Voucher type' : 'Group'}<select value={group}
            onChange={(event) => { setGroup(event.target.value); setOrdinal(undefined); setPage(0); }}>
            <option value="">All groups</option>{groups.map((name) => <option key={name}>{name}</option>)}
          </select></label>}
          <label>Filter records<input value={search} onChange={(event) => { setSearch(event.target.value); setOrdinal(undefined); setPage(0); }} /></label>
          <p>{matching.length} of {records.length} records</p>
          {matching.slice(page * pageSize, (page + 1) * pageSize).map((row) => <button type="button" key={row.index}
            aria-pressed={active?.index === row.index} onClick={() => { setSnapshotId(current.id); setOrdinal(row.index); }}>
            <strong>{row.title}</strong><small>{row.party || (row.group === 'Ungrouped' ? '' : row.group)}</small>
          </button>)}
          {matching.length > pageSize && <div className="inline">
            <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
            <button type="button" disabled={(page + 1) * pageSize >= matching.length} onClick={() => setPage(page + 1)}>Next</button>
          </div>}
        </>}
      </Lane>
      <ArrowRight className="whiteboard-connector" size={16} aria-hidden="true" />
      <Lane title="Entries & fields" icon={<ListTree size={17} />}>
        {active ? <><strong>{active.title}</strong>
          <div key={`${current?.id}:${active.index}`}>
            {voucherSections && (voucherFields.length ? <dl>{voucherFields.map((field, index) =>
              <TreeField key={field.name} field={field} initiallyOpen={index === 0} />)}</dl>
              : <p>No posting or allocation lines were captured. Capture the voucher period again with the latest connector.</p>)}
            {voucherSections ? <details><summary>Populated voucher fields</summary><dl>{fields.map((field) =>
              <TreeField key={field.name} field={field} />)}</dl></details>
              : fields.length ? <dl>{fields.map((field) => <TreeField key={field.name} field={field} />)}</dl>
                : <p>No populated fields in this record.</p>}
          </div>
        </> : <p>Select a record to expand its fields and nested entries.</p>}
      </Lane>
    </div>
  </div>;
}
