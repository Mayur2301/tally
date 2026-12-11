import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { customerLedgerExport } from './customer-ledger-export.ts';
import { reportTable } from './report-table.ts';
import StockValueReview from './StockValueReview.tsx';

const pageSize = 30;
const columnPageSize = 32;
const descriptions: Record<string, string> = {
  'stock-item-balances': 'Tally returned an empty Stock Summary. These are the stock item balances returned for the requested end date. Compare them with Tally’s stock valuation before use.',
  'order-vouchers': 'Tally returned an empty native report. These are matching order vouchers dated within the selected period. Outstanding quantities require the native order report.',
  'register-vouchers': 'TallyPrime in Educational mode does not accept these report dates, so these are the matching vouchers dated within the selected period, read one day at a time. Totals and outstanding quantities require the native report on a 1st, 2nd or 31st.',
  'stock-movements': 'Each row is a captured stock line with its voucher identity, batch allocations and source path.',
  'native-report-empty': 'Tally returned no report rows. Check the period and whether the relevant features are enabled in the company.',
  'voucher-detail': 'These rows show source voucher fields and their original paths. Use Tally’s native reports for reconciliation and filing.',
};

export default function ReportResult({ scope, id, label, company, load }: {
  scope: string; id: string; label: string; company: string; load: (signal?: AbortSignal) => Promise<unknown>;
}) {
  const [page, setPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const result = useQuery({ queryKey: ['report-result', scope, id], gcTime: 0,
    queryFn: async ({ signal }) => reportTable(await load(signal)) });
  async function download(format: 'CSV' | 'Excel') {
    const table = result.data;
    if (!table?.columns.length) return;
    setExporting(true);
    setError('');
    try {
      if (format === 'Excel' && (table.columns.length > 16_384 || table.rows.length >= 1_048_576 ||
        table.rows.some((row) => Object.values(row).some((cell) => cell.length > 32_767)))) {
        throw new Error('This report exceeds Excel’s sheet limits. Download CSV or the source JSON.');
      }
      const { blob, extension } = await customerLedgerExport(format, table.columns,
        table.rows.map((row) => table.columns.map((name) => row[name] ?? '')), 'Tally report');
      const href = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = href;
      link.download = `tally-report-${id}.${extension}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Unable to export this report.');
    } finally {
      setExporting(false);
    }
  }
  if (result.isPending) return <p role="status">Loading report…</p>;
  if (result.isError) return <p role="alert">{result.error.message}</p>;
  const { columns, rows, layout, period } = result.data;
  const start = page * pageSize;
  const end = Math.min(start + pageSize, rows.length);
  const columnStart = columnPage * columnPageSize;
  const visibleColumns = columns.slice(columnStart, columnStart + columnPageSize);
  const description = layout && descriptions[layout];
  return <>
    {period && <p className="helper">Requested period {period.from} to {period.to}</p>}
    {description && <p>{description}</p>}
    {layout === 'stock-item-balances' && rows.length > 0 && <StockValueReview key={id} records={rows} company={company} />}
    {columns.length ? <>
      <div className="inline">
        <button type="button" className="secondary" disabled={exporting} onClick={() => void download('CSV')}>Download CSV</button>
        <button type="button" className="secondary" disabled={exporting} onClick={() => void download('Excel')}>Download Excel</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {columns.length > columnPageSize && <div className="inline">
        <span>Columns {columnStart + 1}–{columnStart + visibleColumns.length} of {columns.length}</span>
        <button type="button" className="secondary" disabled={!columnPage} onClick={() => setColumnPage(columnPage - 1)}>Previous columns</button>
        <button type="button" className="secondary" disabled={columnStart + visibleColumns.length >= columns.length}
          onClick={() => setColumnPage(columnPage + 1)}>Next columns</button>
      </div>}
      <div className="table-scroll"><table aria-label={label}><thead><tr>{visibleColumns.map((column) =>
        <th key={column} scope="col">{column}</th>)}</tr></thead><tbody>{rows.slice(start, end).map((row, index) =>
        <tr key={start + index}>{visibleColumns.map((column) => <td key={column}>{row[column]}</td>)}</tr>)}</tbody></table></div>
      <div className="inline"><span>Rows {start + 1}–{end} of {rows.length}</span>
        <button type="button" className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
        <button type="button" className="secondary" disabled={end >= rows.length} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </> : layout !== 'native-report-empty' && <p>No populated report rows were returned.</p>}
  </>;
}
