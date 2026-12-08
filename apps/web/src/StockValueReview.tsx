import { useState } from 'react';
import { compareStockRegister } from '../../../packages/tally-engine/src/inventory-review.ts';
import { customerLedgerExport } from './customer-ledger-export.ts';

export default function StockValueReview({ records, company }: { records: unknown[]; company: string }) {
  const [review, setReview] = useState<ReturnType<typeof compareStockRegister>>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const size = 25;

  async function load(file?: File) {
    setReview(undefined);
    setError('');
    setPage(0);
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { setError('Use a CSV file up to 2 MiB.'); return; }
    setLoading(true);
    try { setReview(compareStockRegister(await file.text(), records)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to read the stock register.'); }
    finally { setLoading(false); }
  }

  async function download() {
    if (!review) return;
    const { blob } = await customerLedgerExport('CSV', ['Company', 'Item', 'Reference quantity', 'Reference value',
      'Tally quantity', 'Tally value', 'Review status'], [
      ...review.result.map((row) => [company, row.item, row.quantity, row.value, row.sourceQuantity, row.sourceValue, row.status]),
      ...review.extra.map((item) => [company, item, '', '', '', '', 'Missing from reference register']),
    ]);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'stock-value-review.csv';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  return <details>
    <summary>Compare stock quantities and values</summary>
    <p>Prepare a Stock Summary CSV for this company with <code>item,closing_quantity,closing_value</code>. Use matching dates, units, valuation settings, and currency. The comparison uses only captured closing fields.</p>
    <label>Reference stock register<input type="file" accept=".csv,text/csv" disabled={loading}
      onChange={(event) => void load(event.target.files?.[0])} /></label>
    {error && <p role="alert">{error}</p>}
    {review && <>
      <p>{review.result.length} reference items. {review.extra.length} snapshot items are missing from the reference register.</p>
      <button className="secondary" onClick={() => void download().catch(() => setError('Unable to download the stock value review.'))}>Download stock value review CSV</button>
      <div className="table-scroll"><table>
        <thead><tr>{['Item', 'Reference quantity', 'Reference value', 'Tally quantity', 'Tally value', 'Result']
          .map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{review.result.slice(page * size, (page + 1) * size).map((row, index) => <tr key={page * size + index}>
          <td>{row.item}</td><td>{row.quantity}</td><td>{row.value}</td><td>{row.sourceQuantity}</td><td>{row.sourceValue}</td><td>{row.status}</td>
        </tr>)}</tbody>
      </table></div>
      {review.result.length > size && <div className="inline">
        <button className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Previous stock rows</button>
        <button className="secondary" disabled={(page + 1) * size >= review.result.length} onClick={() => setPage(page + 1)}>Next stock rows</button>
      </div>}
    </>}
  </details>;
}
