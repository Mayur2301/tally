import { useMemo, useState } from 'react';
import { inventoryEvidence } from '../../../packages/tally-engine/src/inventory-review.ts';
import { customerLedgerExport } from './customer-ledger-export.ts';

const pageSize = 25;

export default function InventoryOrderReview({ records, company, inspect }: {
  records: unknown[];
  company: string;
  inspect: (ordinal: number) => void;
}) {
  const evidence = useMemo(() => inventoryEvidence(records), [records]);
  const [view, setView] = useState<'movements' | 'orders'>('movements');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const term = search.trim().toLowerCase();
  const matches = (values: string[]) => values.some((value) => value.toLowerCase().includes(term));
  const movements = evidence.movements.filter((line) => matches([line.item, line.voucher.number, line.voucher.type, line.voucher.party,
    ...line.orderRefs, ...line.batches.flatMap((batch) => [batch.batch, batch.godown, batch.destination, batch.tracking])]));
  const orders = evidence.orders.filter((order) => matches([order.order, order.side, order.party, order.item, ...order.stages]));
  const count = view === 'movements' ? movements.length : orders.length;

  async function download() {
    setError('');
    try {
      const columns = view === 'movements'
        ? ['Company', 'Voucher date', 'Voucher type', 'Voucher number', 'Party', 'Item', 'Movement', 'Actual quantity', 'Billed quantity',
          'Rate', 'Source amount', 'Order references', 'Godown', 'Destination', 'Batch', 'Manufacture date', 'Expiry', 'Batch actual quantity',
          'Batch billed quantity', 'Tracking number', 'Stock line path', 'Batch path']
        : ['Company', 'Order reference', 'Side', 'Party', 'Item', 'Order status', 'Stage', 'Voucher type', 'Voucher number', 'Voucher date', 'Stock line path'];
      const csvRows = view === 'movements' ? movements.flatMap((line) => {
        const row = [company, line.voucher.date, line.voucher.type, line.voucher.number, line.voucher.party, line.item, line.phase,
          line.actual, line.billed, line.rate, line.amount, line.orderRefs.join('\n')];
        return line.batches.length ? line.batches.map((batch) => [...row, batch.godown, batch.destination, batch.batch,
          batch.manufacture, batch.expiry, batch.actual, batch.billed, batch.tracking, line.path, batch.path])
          : [[...row, '', '', '', '', '', '', '', '', line.path, '']];
      }) : orders.flatMap((order) => order.movements.map((line) => [company, order.order, order.side, order.party, order.item, order.status,
        line.phase, line.voucher.type, line.voucher.number, line.voucher.date, line.path]));
      const { blob } = await customerLedgerExport('CSV', columns, csvRows);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = view === 'movements' ? 'inventory-movements.csv' : 'order-trace.csv';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to download the inventory review.');
    }
  }

  return <details>
    <summary>Review inventory and orders</summary>
    <p>Explore captured stock lines and source order references. Capture the full order period to include the order, its deliveries or receipts, and invoices.</p>
    <div className="export-form">
      <label>View<select value={view} onChange={(event) => { setView(event.target.value as typeof view); setPage(0); }}>
        <option value="movements">Stock movements</option><option value="orders">Order trace</option>
      </select></label>
      <label>Filter records<input value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} /></label>
      <button className="secondary" disabled={!count} onClick={() => void download()}>Download {view === 'orders' ? 'order trace' : 'stock movements'} CSV</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {count === 0 && <p>{view === 'orders' ? 'No matching explicit order references.' : 'No matching stock lines.'}</p>}
    {view === 'movements' && count > 0 && <div className="table-scroll"><table>
      <thead><tr>{['Date', 'Voucher', 'Item', 'Movement', 'Actual quantity', 'Billed quantity', 'Order references', 'Batches and locations', 'Source']
        .map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{movements.slice(page * pageSize, (page + 1) * pageSize).map((line) => <tr key={`${line.ordinal}:${line.path}`}>
        <td>{line.voucher.date}</td><td>{line.voucher.type} {line.voucher.number}{line.voucher.cancelled && ' (cancelled)'}
          {line.voucher.optional && ' (optional)'}</td><td>{line.item}</td><td>{line.phase}</td><td>{line.actual}</td><td>{line.billed}</td>
        <td>{line.orderRefs.join(', ')}</td>
        <td>{line.batches.length > 0 && <details><summary>{line.batches.length} captured allocations</summary><ul>
          {line.batches.map((batch) => <li key={batch.path}>
            {[batch.godown, batch.destination && 'Destination ' + batch.destination, batch.batch, batch.actual && 'Actual ' + batch.actual,
              batch.manufacture && 'Manufactured ' + batch.manufacture, batch.expiry && 'Expiry ' + batch.expiry,
              batch.tracking && 'Tracking ' + batch.tracking].filter(Boolean).join(' · ')}
          </li>)}
        </ul></details>}</td>
        <td><button className="text-button" onClick={() => inspect(line.ordinal)}>Inspect voucher</button></td>
      </tr>)}</tbody>
    </table></div>}
    {view === 'orders' && count > 0 && <div className="table-scroll"><table>
      <thead><tr>{['Order reference', 'Side', 'Party', 'Item', 'Evidence', 'Captured stages']
        .map((label) => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{orders.slice(page * pageSize, (page + 1) * pageSize).map((order) => <tr key={JSON.stringify([order.side, order.party, order.item, order.order])}>
        <td>{order.order}</td><td>{order.side}</td><td>{order.party}</td><td>{order.item}</td><td>{order.status}</td>
        <td><details><summary>{order.stages.join(', ')}</summary><ul>
          {order.movements.map((line) => <li key={`${line.ordinal}:${line.path}`}>
            <button className="text-button" onClick={() => inspect(line.ordinal)}>
              {line.phase} · {line.voucher.type} {line.voucher.number} · {line.voucher.date}
            </button> {line.actual || line.billed}
          </li>)}
        </ul></details></td>
      </tr>)}</tbody>
    </table></div>}
    {count > pageSize && <div className="inline">
      <button className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Previous inventory rows</button>
      <button className="secondary" disabled={(page + 1) * pageSize >= count} onClick={() => setPage(page + 1)}>Next inventory rows</button>
    </div>}
    <p>Quantities and amounts come from the captured voucher lines. For official pending quantities and stock valuation, use the corresponding reports in TallyPrime.</p>
  </details>;
}
