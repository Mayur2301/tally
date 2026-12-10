import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { combineExportSources, moveExportField } from './advanced-export-data.ts';
import { customerLedgerExport } from './customer-ledger-export.ts';
import { reportTable } from './report-table.ts';

type Source = { id: string; companyId: string; company: string; label: string; companyMaster: boolean; createdAt: string };
const batchSize = 50;
const previewRows = 10;
const formats = ['CSV', 'Excel', 'JSON'] as const;

export default function AdvancedExport({ scope, list, getUrl }: {
  scope: string;
  list: (offset: number, limit: number) => Promise<{ sources: Source[]; more: boolean }>;
  getUrl: (id: string) => Promise<string>;
}) {
  const [candidate, setCandidate] = useState('');
  const [selected, setSelected] = useState<Source[]>([]);
  const [orderedFields, setOrderedFields] = useState<string[]>([]);
  const [fieldSearch, setFieldSearch] = useState('');
  const [rowSearch, setRowSearch] = useState('');
  const [includeCompany, setIncludeCompany] = useState(false);
  const [format, setFormat] = useState<(typeof formats)[number]>('CSV');
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const jobs = useInfiniteQuery({
    queryKey: ['advanced-export-jobs', scope], initialPageParam: 0,
    queryFn: ({ pageParam }) => list(pageParam, batchSize),
    getNextPageParam: (last, _pages, offset) => last.more ? offset + batchSize : undefined,
  });
  const options = Array.from(new Map(jobs.data?.pages.flatMap(({ sources }) => sources)
    .map((source) => [source.id, source])).values()).filter((source) => !selected.some(({ id }) => source.id === id));
  const results = useQuery({
    queryKey: ['advanced-export-tables', scope, selected.map(({ id }) => id)], enabled: selected.length > 0, gcTime: 0,
    queryFn: async ({ signal }) => Promise.all(selected.map(async (source) => {
      const response = await fetch(await getUrl(source.id), { signal, credentials: 'omit' });
      if (!response.ok) throw new Error(`${source.label} for ${source.company} is unavailable. Remove it or sync it again.`);
      return { ...source, rows: reportTable(await response.json()).rows };
    })),
  });
  const canIncludeCompany = selected.some((source) => source.companyMaster) && selected.some((source) => !source.companyMaster);
  const { rows, fields } = useMemo(() => combineExportSources(results.data ?? [], canIncludeCompany && includeCompany),
    [results.data, canIncludeCompany, includeCompany]);
  const availableKeys = new Set(fields);
  const columns = orderedFields.filter((field) => availableKeys.has(field));
  const chosenKeys = new Set(columns);
  const matchingFields = fields.filter((field) => field.toLocaleLowerCase().includes(fieldSearch.trim().toLocaleLowerCase()));
  const match = rowSearch.trim().toLocaleLowerCase();
  const matchingRows = match ? rows.filter((row) => columns.some((column) => row[column]?.toLocaleLowerCase().includes(match))) : rows;

  async function download() {
    if (!columns.length || !matchingRows.length) return;
    setExporting(true);
    setError('');
    try {
      if (format === 'Excel' && (columns.length > 16_384 || matchingRows.length >= 1_048_576 ||
        matchingRows.some((row) => columns.some((column) => (row[column]?.length ?? 0) > 32_767)))) {
        throw new Error('The selection exceeds Excel’s sheet limits. Choose CSV or select fewer fields or rows.');
      }
      const { blob, extension } = await customerLedgerExport(format, columns,
        matchingRows.map((row) => columns.map((key) => row[key] ?? '')), 'Advanced export');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `tally-advanced-export-${new Date().toISOString().slice(0, 10)}.${extension}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to create the export.');
    } finally {
      setExporting(false);
    }
  }

  return <div className="advanced-export">
    <section className="panel">
      <h2>Data sources</h2>
      <p>Choose completed company, ledger, voucher, stock or report captures. Sync the data first if it hasn’t been captured yet.</p>
      <div className="export-form">
        <label>Completed capture<select value={candidate} onChange={(event) => setCandidate(event.target.value)}>
          <option value="">Select a capture</option>
          {options.map((source) => <option key={source.id} value={source.id}>
            {source.company} · {source.label} · {new Date(source.createdAt).toLocaleString()}
          </option>)}
        </select></label>
        <button type="button" className="primary" disabled={!candidate} onClick={() => {
          const source = options.find(({ id }) => id === candidate);
          if (source) setSelected([...selected, source]);
          setCandidate('');
          setError('');
        }}>Add source</button>
        {jobs.hasNextPage && <button type="button" className="secondary" disabled={jobs.isFetchingNextPage}
          onClick={() => void jobs.fetchNextPage()}>Load older captures</button>}
      </div>
      {jobs.isPending && <p role="status">Loading captures…</p>}
      {jobs.isError && <p role="alert">{jobs.error.message}</p>}
      {!options.length && !selected.length && !jobs.isPending && !jobs.hasNextPage && !jobs.isError &&
        <p>No completed captures are available for export.</p>}
      {selected.length > 0 && <ul className="advanced-sources">{selected.map((source) => <li key={source.id}>
        <span>{source.company} · {source.label} · {new Date(source.createdAt).toLocaleString()}</span>
        <button type="button" className="icon-button" aria-label={`Remove ${source.company} ${source.label}`}
          onClick={() => setSelected(selected.filter(({ id }) => id !== source.id))}><X size={16} /></button>
      </li>)}</ul>}
      {selected.length > 1 && <p>Selected captures are appended as separate rows. Export company and Export dataset identify where each row came from.</p>}
      {canIncludeCompany && <label className="report-toggle">
        <input type="checkbox" checked={includeCompany} onChange={(event) => setIncludeCompany(event.target.checked)} />
        Add company details to matching data rows instead of exporting separate company rows
      </label>}
      {canIncludeCompany && includeCompany && <p>Select one company details capture per company to attach its details.</p>}
      {selected.length > 0 && results.isPending && <p role="status">Reading captures…</p>}
      {results.isError && <p role="alert">{results.error.message}</p>}
      {results.isSuccess && rows.length === 0 && <p>No records are available in this selection.</p>}
    </section>

    {fields.length > 0 && <>
      <section className="panel"><h2>Choose and order columns</h2>
        <div className="advanced-field-grid">
          <div>
            <label>Find a field<input value={fieldSearch} onChange={(event) => setFieldSearch(event.target.value)} /></label>
            <div className="inline">
              <button type="button" className="secondary" disabled={!matchingFields.some((field) => !chosenKeys.has(field))}
                onClick={() => setOrderedFields([...columns, ...matchingFields.filter((field) => !chosenKeys.has(field))])}>Select matching fields</button>
            </div>
            <div className="advanced-field-list" aria-label="Available fields">{matchingFields.map((field) =>
              <label key={field}><input type="checkbox" checked={chosenKeys.has(field)} onChange={(event) =>
                setOrderedFields(event.target.checked ? [...columns, field] : columns.filter((key) => key !== field))} />{field}</label>)}
              {!matchingFields.length && <p>No matching fields.</p>}
            </div>
          </div>
          <div>
            <div className="advanced-column-head"><strong>{columns.length} selected</strong>
              <button type="button" className="text-button" disabled={!columns.length} onClick={() => setOrderedFields([])}>Clear selection</button>
            </div>
            <ol className="advanced-field-list">{columns.map((field, index) => <li key={field}>
              <span>{field}</span>
              <button type="button" className="icon-button" disabled={!index} aria-label={`Move ${field} up`}
                onClick={() => setOrderedFields(moveExportField(columns, field, -1))}><ArrowUp size={15} /></button>
              <button type="button" className="icon-button" disabled={index === columns.length - 1} aria-label={`Move ${field} down`}
                onClick={() => setOrderedFields(moveExportField(columns, field, 1))}><ArrowDown size={15} /></button>
            </li>)}</ol>
          </div>
        </div>
      </section>
      <section className="panel"><h2>Preview and download</h2>
        <div className="export-form">
          <label>Filter rows by selected fields<input disabled={!columns.length} value={rowSearch} onChange={(event) => setRowSearch(event.target.value)} /></label>
          <label>File format<select value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
            {formats.map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <button type="button" className="primary" disabled={exporting || !columns.length || !matchingRows.length}
            onClick={() => void download()}>{exporting ? 'Preparing file…' : 'Download export'}</button>
        </div>
        {error && <p role="alert">{error}</p>}
        {columns.length > 0 && <p>{matchingRows.length} matching rows · {columns.length} columns{matchingRows.length > previewRows && ` · Preview shows the first ${previewRows} rows`}</p>}
        {columns.length > 0 && matchingRows.length > 0 && <div className="table-scroll"><table aria-label="Export preview">
          <thead><tr>{columns.map((field) => <th key={field} scope="col">{field}</th>)}</tr></thead>
          <tbody>{matchingRows.slice(0, previewRows).map((row, index) => <tr key={index}>
            {columns.map((field) => <td key={field}>{row[field]}</td>)}
          </tr>)}</tbody>
        </table></div>}
      </section>
    </>}
  </div>;
}
