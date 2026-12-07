import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import ExcelJS from 'exceljs';
import { receiptImportFiles } from './receipt-import-package.ts';

const pageSize = 25;
const maxWorkbookBytes = 8 * 1024 * 1024;
const sheetNames = ['Receipts', 'Allocations'] as const;
type SheetName = (typeof sheetNames)[number];
type ExportSheet = { columns: string[]; rows: string[][]; total: number };

async function readWorkbook(url: string, signal?: AbortSignal) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error('Could not load the synced workbook. It may have expired.');
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxWorkbookBytes) throw new Error('This workbook is too large to preview.');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheets = new Map<SheetName, ExportSheet>();
  for (const name of sheetNames) {
    const sheet = workbook.getWorksheet(name);
    if (!sheet) continue;
    const header = sheet.getRow(1);
    const columns = Array.from({ length: Math.min(header.cellCount, 32) }, (_, index) => header.getCell(index + 1).text);
    const rows: string[][] = [];
    let total = 0;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      total += 1;
      rows.push(columns.map((_, index) => {
        const cell = row.getCell(index + 1);
        return cell.value instanceof Date ? cell.value.toISOString().slice(0, 10) : cell.text;
      }));
    });
    sheets.set(name, { columns, rows, total });
  }
  if (!sheets.has('Receipts')) throw new Error('No receipt sheet found in this workbook.');
  return sheets;
}

export default function SyncedReceipts({ cacheKey, companyId, getUrl }: {
  cacheKey: string[];
  companyId: string;
  getUrl: () => Promise<string>;
}) {
  const [tab, setTab] = useState<SheetName>('Receipts');
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState('');
  const [order, setOrder] = useState('');
  const [descending, setDescending] = useState(false);
  const [layout, setLayout] = useState<number[] | null>(null);
  const [exportError, setExportError] = useState('');
  const [packaging, setPackaging] = useState(false);
  const result = useQuery({
    queryKey: ['synced-receipts', ...cacheKey],
    queryFn: async ({ signal }) => {
      const url = await getUrl();
      if (!new URL(url).pathname.toLowerCase().endsWith('.xlsx')) {
        throw new Error('Choose a completed XLSX receipt export to view receipts and allocations here.');
      }
      return readWorkbook(url, signal);
    },
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (result.isPending) return <p role="status">Loading synced receipts...</p>;
  if (result.error) return <p role="alert">{result.error.message}</p>;
  const sheet = result.data?.get(tab);
  const from = page * pageSize;
  const available = sheet?.columns.map((label, index) => ({ label, index })) ?? [];
  const selected = layout ?? available.filter(({ label }) => label !== 'GUID' && label !== 'Master ID').map(({ index }) => index);
  const columns = selected.flatMap((index) => available[index] ?? []);
  const matching = sheet?.rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(filter.trim().toLowerCase()))) ?? [];
  if (order !== '') {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    matching.sort((a, b) => collator.compare(a[Number(order)] ?? '', b[Number(order)] ?? '') * (descending ? -1 : 1));
  }
  const rows = matching.slice(from, from + pageSize);
  function download(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  async function exportImportPackage() {
    setPackaging(true);
    setExportError('');
    try {
      const receipts = result.data?.get('Receipts');
      if (!receipts) throw new Error('No receipt sheet found in this workbook.');
      const files = receiptImportFiles(receipts, result.data?.get('Allocations'), companyId);
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      for (const [name, content] of Object.entries(files)) zip.file(name, content);
      const file = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      download(file, 'tally-receipt-import.zip');
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Import package failed');
    } finally {
      setPackaging(false);
    }
  }
  function exportCsv(name: SheetName) {
    setExportError('');
    try {
      const source = result.data?.get(name);
      if (!source) throw new Error('This workbook does not contain that sheet.');
      const escape = (value: string) => {
        const formula = /^[\s]*[=+\-@]|^[\t\r\n]/u.test(value) && !/^[+-]?\d+(?:\.\d+)?$/u.test(value);
        return '"' + (formula ? "'" + value : value).replaceAll('"', '""') + '"';
      };
      const lines = [source.columns, ...matching].map((row) => selected.map((index) => escape(row[index] ?? '')).join(','));
      download(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }), name.toLowerCase() + '.csv');
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'CSV export failed');
    }
  }
  return <>
    <div className="inline" aria-label="Synced workbook sheets">
      {sheetNames.map((name) => <button key={name} className={tab === name ? 'primary' : 'secondary'}
        aria-pressed={tab === name} onClick={() => { setTab(name); setPage(0); setLayout(null); setOrder(''); }}>{name}</button>)}
      {sheet && <button className="secondary" disabled={!selected.length} onClick={() => exportCsv(tab)}>
        Download current view as CSV
      </button>}
      <button className="primary" disabled={packaging} onClick={() => void exportImportPackage()}>
        {packaging ? 'Preparing package…' : 'Download SQL import package'}
      </button>
    </div>
    {sheet && <div className="export-form">
      <label>Filter rows<input value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }} /></label>
      <label>Sort by<select value={order} onChange={(event) => { setOrder(event.target.value); setPage(0); }}>
        <option value="">Workbook order</option>
        {available.map(({ label, index }) => <option value={index} key={index}>{label}</option>)}
      </select></label>
      <label>Direction<select value={String(descending)} onChange={(event) => { setDescending(event.target.value === 'true'); setPage(0); }}>
        <option value="false">Ascending</option><option value="true">Descending</option>
      </select></label>
      <details><summary>Choose and reorder columns</summary>
        {(layout ? [...selected, ...available.map(({ index }) => index).filter((index) => !selected.includes(index))] : available.map(({ index }) => index)).map((index) => {
          const position = selected.indexOf(index);
          return <div className="inline" key={index}>
            <label><input type="checkbox" checked={position >= 0} onChange={(event) => setLayout(event.target.checked ? [...selected, index] : selected.filter((item) => item !== index))} />{available[index]?.label}</label>
            <button className="secondary" disabled={position <= 0} aria-label={'Move ' + available[index]?.label + ' earlier'} onClick={() => {
              const next = [...selected];
              next.splice(position, 1);
              next.splice(position - 1, 0, index);
              setLayout(next);
            }}>Move earlier</button>
          </div>;
        })}
      </details>
    </div>}
    {exportError && <p role="alert">{exportError}</p>}
    {rows.length > 0 ? <>
      <p>Showing {from + 1}–{from + rows.length} of {matching.length} matching rows.</p>
      <div className="table-scroll"><table><thead><tr>{columns.map(({ label, index }) =>
        <th key={index} scope="col">{label}</th>)}</tr></thead>
        <tbody>{rows.map((row, rowIndex) => <tr key={from + rowIndex}>{columns.map(({ index }) =>
          <td key={index}>{row[index]}</td>)}</tr>)}</tbody></table></div>
      {matching.length > pageSize && <div className="inline">
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={from + pageSize >= matching.length} onClick={() => setPage(page + 1)}>Next</button>
      </div>}
    </> : <p>No {tab.toLowerCase()} in this synced workbook.</p>}
  </>;
}
