import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { customerLedgerExport } from './customer-ledger-export.ts';
import { reportTable } from './report-table.ts';
import StockValueReview from './StockValueReview.tsx';
import { groupAmount, voucherRegister } from './voucher-register.ts';

const pageSize = 30;
const columnPageSize = 32;
// The master datasets this report can also push edits back into, and which push collection each corresponds to -
// see collectionForDataset in packages/tally-engine/src/index.ts, which reads these same Tally types.
const pushCollectionForDataset: Record<string, string> = {
  ledgers: 'ledgers', 'ledger-groups': 'groups', inventory: 'stock-items',
  'stock-groups': 'stock-groups', 'cost-centres': 'cost-centres',
};
// The editable fields for each push collection, and the Tally column each is read back under (see masterFieldTag in
// packages/tally-engine/src/push.ts). Name is excluded: Tally matches a master by name, so changing it here would
// create a second record instead of renaming the one being edited.
const pushFieldsForCollection: Record<string, { key: string; label: string; column: string }[]> = {
  ledgers: [
    { key: 'parent', label: 'Parent', column: 'PARENT' },
    { key: 'openingBalance', label: 'Opening balance', column: 'OPENINGBALANCE' },
    { key: 'closingBalance', label: 'Closing balance', column: 'CLOSINGBALANCE' },
    { key: 'creditLimit', label: 'Credit limit', column: 'CREDITLIMIT' },
    { key: 'partyGstin', label: 'GSTIN', column: 'PARTYGSTIN' },
  ],
  groups: [{ key: 'parent', label: 'Parent', column: 'PARENT' }],
  'stock-items': [
    { key: 'parent', label: 'Parent', column: 'PARENT' },
    { key: 'baseUnits', label: 'Base units', column: 'BASEUNITS' },
    { key: 'openingBalance', label: 'Opening balance', column: 'OPENINGBALANCE' },
    { key: 'openingValue', label: 'Opening value', column: 'OPENINGVALUE' },
    { key: 'closingBalance', label: 'Closing balance', column: 'CLOSINGBALANCE' },
    { key: 'closingValue', label: 'Closing value', column: 'CLOSINGVALUE' },
  ],
  'stock-groups': [{ key: 'parent', label: 'Parent', column: 'PARENT' }],
  'cost-centres': [{ key: 'parent', label: 'Parent', column: 'PARENT' }],
};
const descriptions: Record<string, string> = {
  'stock-item-balances': 'Tally returned an empty Stock Summary. These are the stock item balances returned for the requested end date. Compare them with Tally’s stock valuation before use.',
  'order-vouchers': 'Tally returned an empty native report. These are matching order vouchers dated within the selected period. Outstanding quantities require the native order report.',
  'register-vouchers': 'TallyPrime in Educational mode does not accept these report dates, so these are the matching vouchers dated within the selected period, read one day at a time. Totals and outstanding quantities require the native report on a 1st, 2nd or 31st.',
  'stock-movements': 'Each row is a captured stock line with its voucher identity, batch allocations and source path.',
  'native-report-empty': 'Tally returned no report rows. Check the period and whether the relevant features are enabled in the company.',
  'voucher-detail': 'These rows show source voucher fields and their original paths. Use Tally’s native reports for reconciliation and filing.',
};
// Readable names for the columns of Tally's native reports, which arrive under Tally's internal names.
const columnLabels: Record<string, string> = {
  DSPPERIOD: 'Period', 'DSPACCNAME / DSPDISPNAME': 'Particulars', 'BSNAME / DSPACCNAME / DSPDISPNAME': 'Particulars',
  'DSPACCINFO / DSPDRAMT / DSPDRAMTA': 'Debit', 'DSPACCINFO / DSPCRAMT / DSPCRAMTA': 'Credit',
  'DSPACCINFO / DSPCLDRAMT / DSPCLDRAMTA': 'Debit', 'DSPACCINFO / DSPCLCRAMT / DSPCLCRAMTA': 'Credit',
  'DSPACCINFO / DSPCLAMT / DSPCLAMTA': 'Closing balance',
  'PLAMT / BSMAINAMT': 'Amount', 'PLAMT / PLSUBAMT': 'Sub-amount',
  'BSAMT / BSMAINAMT': 'Amount', 'BSAMT / BSSUBAMT': 'Sub-amount',
  'BILLFIXED / BILLDATE': 'Bill date', 'BILLFIXED / BILLREF': 'Bill number', 'BILLFIXED / BILLPARTY': 'Party',
  BILLCL: 'Pending amount', BILLDUE: 'Due on', BILLOVERDUE: 'Days overdue',
  'DSPSTKINFO / DSPSTKCL / DSPCLQTY': 'Closing quantity', 'DSPSTKINFO / DSPSTKCL / DSPCLRATE': 'Rate',
  'DSPSTKINFO / DSPSTKCL / DSPCLAMTA': 'Closing value', RATIONAME: 'Ratio', RATIOVALUE: 'Value',
  DORDATE: 'Order date', DORNAME: 'Order number', DORITEM: 'Item', DORPNDGQTY: 'Pending quantity', DORRATE: 'Rate',
  DORVALUE: 'Value', DORDUEON: 'Due on', ORDERDUEDAYS: 'Overdue by',
  NAMEFIELD: 'Section', GSTCOMPPARTICULARS: 'Particulars',
};
// Shown with Indian digit grouping, as in Tally. Downloads keep the plain numbers.
const amountLabels = new Set(['Amount', 'Sub-amount', 'Debit', 'Credit', 'Closing balance', 'Pending amount', 'Closing value',
  'Rate', 'Value']);
// Each of these registers has one row per month. The option that lists its vouchers one by one:
const voucherOptions: Record<string, string> = {
  'sales-register': 'Sales', 'purchase-register': 'Purchases', 'payment-register': 'Payments', 'contra-register': 'Contra',
  'journal-register': 'Journals', 'credit-note-register': 'Credit notes', 'debit-note-register': 'Debit notes',
};
// These report how many vouchers each month has rather than amounts, with the cancelled ones in brackets.
const countRegisters = new Set(['payment-register', 'contra-register', 'journal-register', 'credit-note-register', 'debit-note-register']);

export default function ReportResult({ scope, id, label, company, load, savePushDraft, goToPushRecords }: {
  scope: string; id: string; label: string; company: string; load: (signal?: AbortSignal) => Promise<unknown>;
  savePushDraft?: (collection: string, externalId: string, fields: Record<string, string>) => Promise<unknown>;
  goToPushRecords?: () => void;
}) {
  const [page, setPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const [allFields, setAllFields] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [editingRow, setEditingRow] = useState<number>();
  const [editFields, setEditFields] = useState<Record<string, string>>({});
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');
  const result = useQuery({ queryKey: ['report-result', scope, id], gcTime: 0, queryFn: async ({ signal }) => {
    const payload = await load(signal);
    const dataset = String((payload as { dataset?: unknown }).dataset ?? '');
    return { ...reportTable(payload), dataset, register: voucherRegister(payload) };
  } });
  const register = allFields ? undefined : result.data?.register;
  const counted = countRegisters.has(result.data?.dataset ?? '');
  const heading = (column: string) => counted && column.startsWith('DSPACCINFO')
    ? column.includes('DSPCRAMT') ? 'Cancelled' : 'Vouchers' : columnLabels[column] ?? column;
  async function download(format: 'CSV' | 'Excel') {
    const table = register ?? result.data;
    if (!table?.columns.length) return;
    setExporting(true);
    setError('');
    try {
      if (format === 'Excel' && (table.columns.length > 16_384 || table.rows.length >= 1_048_576 ||
        table.rows.some((row) => Object.values(row).some((cell) => cell.length > 32_767)))) {
        throw new Error('This report exceeds Excel’s sheet limits. Download CSV or the source JSON.');
      }
      const { blob, extension } = await customerLedgerExport(format, table.columns.map(heading),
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
  const { layout, period, dataset } = result.data;
  const { columns, rows } = register ?? result.data;
  const pushCollection = savePushDraft ? pushCollectionForDataset[dataset] : undefined;
  const pushFields = pushCollection ? pushFieldsForCollection[pushCollection] ?? [] : [];
  function rowIdentity(row: Record<string, string>) {
    return { name: row.NAME ?? row['@_NAME'] ?? '', guid: row.GUID ?? row['@_GUID'] ?? '' };
  }
  function startEdit(ordinal: number) {
    const row = rows[ordinal];
    if (!row) return;
    const next: Record<string, string> = {};
    for (const { key, column } of pushFields) next[key] = row[column] ?? '';
    setEditFields(next);
    setEditError('');
    setEditingRow(ordinal);
  }
  async function saveEdit() {
    if (editingRow === undefined || !pushCollection || !savePushDraft) return;
    const row = rows[editingRow];
    if (!row) return;
    const { name, guid } = rowIdentity(row);
    if (!guid) { setEditError('This record has no GUID, so it cannot be matched back to Tally.'); return; }
    if (!window.confirm(`Push these changes to ${name || 'this record'} into Tally? ` +
      'This saves them as a draft in Push records, ready for you to push from there.')) return;
    setEditBusy(true);
    setEditError('');
    try {
      const fields: Record<string, string> = { name };
      for (const { key } of pushFields) if (editFields[key]?.trim()) fields[key] = editFields[key].trim();
      await savePushDraft(pushCollection, guid, fields);
      setEditingRow(undefined);
      goToPushRecords?.();
    } catch (failure) {
      setEditError(failure instanceof Error ? failure.message : 'Unable to save this edit.');
    } finally {
      setEditBusy(false);
    }
  }
  const start = page * pageSize;
  const end = Math.min(start + pageSize, rows.length);
  const columnStart = columnPage * columnPageSize;
  const visibleColumns = columns.slice(columnStart, columnStart + columnPageSize);
  const description = layout && descriptions[layout];
  const native = layout === 'native-xml-tree';
  const voucherOption = native && columns.includes('DSPPERIOD') ? voucherOptions[dataset] : undefined;
  const signed = native && columns.some((column) => amountLabels.has(heading(column)) &&
    rows.some((row) => row[column]?.startsWith('-')));
  return <>
    {period && <p className="helper">Requested period {period.from} to {period.to}</p>}
    {description && <p>{description}</p>}
    {voucherOption && <p>{counted
      ? 'Tally’s register reports the number of vouchers in each month of this period. Cancelled vouchers are included and counted again in brackets.'
      : 'Tally’s register reports one total for each month in this period.'} To list every voucher for these dates, request
      {' '}{voucherOption} under Reports and datasets.</p>}
    {signed && <p className="helper">A minus sign marks a debit amount, as Tally exports it.</p>}
    {dataset === 'gst-computation' && !columns.some((column) => /GSTCOMP\w*VAL/u.test(column)) && <p>Tally exported this
      report’s headings without amounts. Open GST Computation in TallyPrime for the figures.</p>}
    {layout === 'stock-item-balances' && rows.length > 0 && <StockValueReview key={id} records={rows} company={company} />}
    {register && <p><strong>{register.summary.vouchers} {register.summary.vouchers === 1 ? 'voucher' : 'vouchers'}</strong>
      {register.summary.total !== undefined && <> · total <strong>{groupAmount(register.summary.total)}</strong></>}
      {(register.summary.cancelled > 0 || register.summary.optional > 0) && <> · {register.summary.cancelled} cancelled and{' '}
        {register.summary.optional} optional {register.summary.total !== undefined ? 'listed but not counted' : 'included'}</>}</p>}
    {columns.length ? <>
      <div className="inline">
        <button type="button" className="secondary" disabled={exporting} onClick={() => void download('CSV')}>Download CSV</button>
        <button type="button" className="secondary" disabled={exporting} onClick={() => void download('Excel')}>Download Excel</button>
        {result.data.register && <button type="button" className="secondary" onClick={() => {
          setAllFields(!allFields); setPage(0); setColumnPage(0);
        }}>{allFields ? 'Show register' : 'Show all voucher fields'}</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      {columns.length > columnPageSize && <div className="inline">
        <span>Columns {columnStart + 1}–{columnStart + visibleColumns.length} of {columns.length}</span>
        <button type="button" className="secondary" disabled={!columnPage} onClick={() => setColumnPage(columnPage - 1)}>Previous columns</button>
        <button type="button" className="secondary" disabled={columnStart + visibleColumns.length >= columns.length}
          onClick={() => setColumnPage(columnPage + 1)}>Next columns</button>
      </div>}
      <div className="table-scroll"><table aria-label={label}><thead><tr>{visibleColumns.map((column) =>
        <th key={column} scope="col">{heading(column)}</th>)}{pushCollection && <th scope="col">Edit</th>}</tr></thead>
        <tbody>{rows.slice(start, end).map((row, index) => <tr key={start + index}>
          {visibleColumns.map((column) =>
            <td key={column}>{amountLabels.has(heading(column)) ? groupAmount(row[column] ?? '') : row[column]}</td>)}
          {pushCollection && <td><button type="button" className="secondary"
            onClick={() => startEdit(start + index)}>Edit</button></td>}
        </tr>)}</tbody></table></div>
      {editingRow !== undefined && pushCollection && rows[editingRow] && (() => {
        const { name, guid } = rowIdentity(rows[editingRow]!);
        return <div>
          <h4>Edit {name || 'record'}</h4>
          {!guid ? <p role="alert">This record has no GUID, so it cannot be matched back to Tally for editing.</p> : <>
            <div className="export-form">{pushFields.map(({ key, label: fieldLabel }) => <label key={key}>{fieldLabel}
              <input value={editFields[key] ?? ''}
                onChange={(event) => setEditFields({ ...editFields, [key]: event.target.value })} />
            </label>)}</div>
            {editError && <p role="alert">{editError}</p>}
            <div className="inline">
              <button type="button" className="primary" disabled={editBusy} onClick={() => void saveEdit()}>Save</button>
              <button type="button" className="secondary" disabled={editBusy}
                onClick={() => setEditingRow(undefined)}>Cancel</button>
            </div>
          </>}
        </div>;
      })()}
      <div className="inline"><span>Rows {start + 1}–{end} of {rows.length}</span>
        <button type="button" className="secondary" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
        <button type="button" className="secondary" disabled={end >= rows.length} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </> : layout !== 'native-report-empty' && <p>No populated report rows were returned.</p>}
  </>;
}
