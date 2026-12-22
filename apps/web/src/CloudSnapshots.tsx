import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { sourceCollections, type SourceCollection } from '../../../packages/types/src/index.ts';
import { sourceText, transactionLines, transactionSections, voucherSummary, type TransactionSection } from '../../../packages/tally-engine/src/inspection.ts';
import BankStatementReview from './BankStatementReview.tsx';
import GstReview from './GstReview.tsx';
import InventoryOrderReview from './InventoryOrderReview.tsx';
import StockValueReview from './StockValueReview.tsx';

type SnapshotJob = { id: string; company_id: string; collection?: SourceCollection; status: string; created_at: string };

const collectionLabel = (key: string) => key === 'company' ? 'Company details' : key.replaceAll('-', ' ');
const fieldLabels: Record<string, string> = {
  NAME: 'Name', MAILINGNAME: 'Mailing name', STATENAME: 'State', COUNTRYNAME: 'Country',
  PINCODE: 'Postal code', EMAIL: 'Email', PHONENUMBER: 'Phone', MOBILENUMBER: 'Mobile',
};

function snapshotFields(record: unknown) {
  const fields: { path: string; text: string }[] = [];
  function visit(value: unknown, path: string) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const text = String(value).trim();
      if (text) fields.push({ path, text });
    } else if (Array.isArray(value)) {
      value.forEach((child, index) => visit(child, `${path} [${index + 1}]`));
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key.startsWith('@_')) continue;
        const name = fieldLabels[key] ?? key.replace(/\.LIST$/u, '').replaceAll('_', ' ');
        visit(child, key === '#text' ? path : path ? path + ' / ' + name : name);
      }
    }
  }
  visit(record, '');
  return fields;
}

type SnapshotDay = { period: { from: string; to: string }; sha256: string; records: number };

// A Tally date such as "20260909" as the ISO date pushRecordSchema requires.
function isoDate(tallyDate: string) {
  return /^\d{8}$/u.test(tallyDate) ? `${tallyDate.slice(0, 4)}-${tallyDate.slice(4, 6)}-${tallyDate.slice(6, 8)}` : '';
}

export default function CloudSnapshots({ companies, jobs, submit, load, maxDays, busy, savePushDraft, goToPushRecords }: {
  companies: { id: string; name: string }[];
  jobs: SnapshotJob[];
  submit: (event: FormEvent<HTMLFormElement>) => void;
  load: (id: string, signal?: AbortSignal) => Promise<unknown>;
  maxDays: number;
  busy: boolean;
  savePushDraft?: (companyId: string, externalId: string, fields: unknown, knownGuid: string) => Promise<unknown>;
  goToPushRecords?: () => void;
}) {
  const [collection, setCollection] = useState<SourceCollection>('ledgers');
  const [opened, setOpened] = useState<string>();
  const [page, setPage] = useState(0);
  const [details, setDetails] = useState<number>();
  const [voucherType, setVoucherType] = useState('');
  const [voucherState, setVoucherState] = useState('');
  const [search, setSearch] = useState('');
  const [exportSection, setExportSection] = useState<TransactionSection>('Bank allocations');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [editingVoucher, setEditingVoucher] = useState(false);
  const [editNarration, setEditNarration] = useState('');
  const [editReference, setEditReference] = useState('');
  const [editPostings, setEditPostings] = useState<{ ledger: string; amount: string }[]>([]);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');
  const queryClient = useQueryClient();
  async function loadSnapshot(id: string, signal?: AbortSignal) {
    const payload = await load(id, signal).catch((error: unknown) => {
      throw new Error(error instanceof Error && error.message ? error.message : 'Snapshot is unavailable or has expired.');
    }) as { records?: unknown[]; sha256?: string; days?: SnapshotDay[] } | null;
    if (!payload || !Array.isArray(payload.records)) throw new Error('Invalid source snapshot');
    // A range of days is read one day at a time, so it carries one hash per day instead of a single hash.
    return { records: payload.records, hash: payload.sha256, days: Array.isArray(payload.days) ? payload.days : [] };
  }
  const result = useQuery({
    queryKey: ['cloud-source-snapshot', opened],
    enabled: !!opened,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => loadSnapshot(opened!, signal),
  });
  const snapshot = jobs.find(({ id }) => id === opened);
  const companyName = (id: string) => companies.find((company) => company.id === id)?.name ?? id;
  const pageSize = 25;
  const records = result.data?.records ?? [];
  const vouchers = snapshot?.collection === 'vouchers';
  const indexed = records.map((record, ordinal) => ({ record, ordinal, summary: voucherSummary(record) }));
  const types = [...new Set(indexed.map(({ summary }) => summary.type).filter(Boolean))].sort();
  const term = search.trim().toLowerCase();
  const matching = indexed.filter(({ record, summary }) => {
    if (voucherType && voucherType !== summary.type) return false;
    if (voucherState === 'cancelled' && !summary.cancelled) return false;
    if (voucherState === 'optional' && !summary.optional) return false;
    if (voucherState === 'regular' && !summary.regular) return false;
    if (voucherState === 'unknown' && (summary.regular || summary.optional || summary.cancelled)) return false;
    const name = record && typeof record === 'object' && 'NAME' in record ? sourceText(record.NAME) : '';
    return !term || [summary.type, summary.number, summary.date, summary.party, name]
      .some((value) => value.toLowerCase().includes(term));
  });
  const activeRecord = records.length === 1 ? 0 : details;
  const fields = activeRecord === undefined ? [] : snapshotFields(records[activeRecord]);
  const sections = activeRecord === undefined || !vouchers ? undefined : transactionLines(records[activeRecord]);
  function resetPage() { setPage(0); setDetails(undefined); setEditingVoucher(false); }
  function inspectRecord(ordinal: number) {
    setDetails(ordinal);
    setEditingVoucher(false);
    requestAnimationFrame(() => {
      const detail = document.getElementById('snapshot-record-detail');
      detail?.focus();
      detail?.scrollIntoView({ block: 'start' });
    });
  }

  async function downloadLines() {
    if (!snapshot) return;
    setExporting(true);
    setExportError('');
    try {
      const entries = matching.flatMap(({ record, summary, ordinal }) =>
        (transactionLines(record).get(exportSection) ?? []).map((line) => ({
          context: [companyName(snapshot.company_id), String(ordinal + 1), summary.date, summary.type, summary.number,
            summary.party, line.path],
          fields: new Map(snapshotFields(line.record).map(({ path, text }) => [path, text])),
          raw: JSON.stringify(line.record),
        })));
      if (!entries.length) {
        setExportError('No matching source lines were captured for this section.');
        return;
      }
      const fields = [...new Set(entries.flatMap((entry) => [...entry.fields.keys()]))].sort();
      const { customerLedgerExport } = await import('./customer-ledger-export.ts');
      const { blob } = await customerLedgerExport('CSV',
        ['Company', 'Snapshot record', 'Date', 'Voucher type', 'Voucher number', 'Party', 'Source path',
          ...fields.map((field) => 'Tally / ' + field), 'Raw source data'],
        entries.map((entry) => [...entry.context, ...fields.map((field) => entry.fields.get(field) ?? ''), entry.raw]));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = exportSection.toLowerCase().replaceAll(' ', '-') + '.csv';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : 'Unable to export source lines.');
    } finally {
      setExporting(false);
    }
  }

  const activeVoucher = vouchers && activeRecord !== undefined ? records[activeRecord] as Record<string, unknown> : undefined;
  const stockLines = sections?.get('Stock lines') ?? [];
  const ledgerLines = sections?.get('Ledger entries') ?? [];
  const voucherGuid = activeVoucher ? sourceText(activeVoucher.GUID) : '';
  const canEditVoucher = Boolean(savePushDraft && activeVoucher && voucherGuid && stockLines.length === 0 && ledgerLines.length > 0);
  function startVoucherEdit() {
    if (!activeVoucher) return;
    setEditNarration(sourceText(activeVoucher.NARRATION));
    setEditReference(sourceText(activeVoucher.REFERENCE));
    setEditPostings(ledgerLines.map((line) =>
      ({ ledger: line.ledger ?? sourceText(line.record.LEDGERNAME), amount: sourceText(line.record.AMOUNT) })));
    setEditError('');
    setEditingVoucher(true);
  }
  async function saveVoucherEdit() {
    if (!activeVoucher || !savePushDraft || !snapshot) return;
    const summary = voucherSummary(activeVoucher);
    const date = isoDate(summary.date);
    if (!date) { setEditError('This voucher has no usable date.'); return; }
    if (editPostings.some(({ ledger, amount }) => !ledger.trim() || !amount.trim())) {
      setEditError('Every posting needs both a ledger and an amount.');
      return;
    }
    if (!window.confirm(`Push these changes to this ${summary.type || 'voucher'} into Tally? ` +
      'This saves them as a draft in Push records, ready for you to push from there.')) return;
    setEditBusy(true);
    setEditError('');
    try {
      const fields = {
        date, voucherTypeName: summary.type,
        ...(summary.party ? { partyLedgerName: summary.party } : {}),
        ...(editNarration.trim() ? { narration: editNarration.trim() } : {}),
        ...(editReference.trim() ? { reference: editReference.trim() } : {}),
        postings: editPostings.map(({ ledger, amount }) => ({ ledger: ledger.trim(), amount: amount.trim() })),
      };
      await savePushDraft(snapshot.company_id, voucherGuid, fields, voucherGuid);
      setEditingVoucher(false);
      goToPushRecords?.();
    } catch (failure) {
      setEditError(failure instanceof Error ? failure.message : 'Unable to save this edit.');
    } finally {
      setEditBusy(false);
    }
  }

  return <>
    <p>Capture one source collection from an authorised company. The retained snapshot can be viewed while Tally is offline.</p>
    <form className="export-form" onSubmit={submit}>
      <label>Company<select name="company" defaultValue="" required>
        <option value="">Select a company</option>
        {companies.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <label>Collection<select name="collection" value={collection} onChange={(event) => setCollection(event.target.value as SourceCollection)}>
        {Object.keys(sourceCollections).map((key) => <option value={key} key={key}>{collectionLabel(key)}</option>)}
      </select></label>
      {collection === 'vouchers' && <>
        <label>From<input type="date" name="from" required /></label>
        <label>To<input type="date" name="to" required /></label>
        <p>Up to {maxDays} days. The connector reads one day at a time, so Tally stays responsive and each day is checked on its own.</p>
      </>}
      <button className="primary" disabled={busy || !companies.length}>Capture snapshot</button>
    </form>
    {jobs.length > 0 && <div className="table-scroll"><table>
      <thead><tr><th scope="col">Company</th><th scope="col">Collection</th><th scope="col">Requested</th><th scope="col">Status</th><th scope="col">View</th></tr></thead>
      <tbody>{jobs.map((job) => <tr key={job.id}>
        <td>{companyName(job.company_id)}</td><td>{collectionLabel(job.collection ?? '')}</td><td>{new Date(job.created_at).toLocaleString()}</td><td>{job.status}</td>
        <td>{job.status === 'completed' && <button type="button" className="secondary" onClick={() => {
          setOpened(job.id); resetPage(); setVoucherType(''); setVoucherState(''); setSearch(''); setExportError('');
        }}>Inspect</button>}</td>
      </tr>)}</tbody>
    </table></div>}
    {opened && result.isPending && <p role="status">Loading snapshot...</p>}
    {result.error && <p role="alert">{result.error.message}</p>}
    {snapshot && result.data && <>
      <h3>{companyName(snapshot.company_id)} / {collectionLabel(snapshot.collection ?? '')}</h3>
      <p>{records.length} {records.length === 1 ? 'record' : 'records'} captured from Tally.</p>
      {vouchers && opened && <BankStatementReview key={opened} records={records} company={companyName(snapshot.company_id)}
        newerSnapshots={jobs.filter((job) => job.company_id === snapshot.company_id && job.collection === 'vouchers' &&
          job.status === 'completed' && Date.parse(job.created_at) > Date.parse(snapshot.created_at))}
        readSnapshot={async (id) => (await queryClient.fetchQuery({
          queryKey: ['cloud-source-snapshot', id], gcTime: 0, queryFn: ({ signal }) => loadSnapshot(id, signal),
        })).records}
        inspect={inspectRecord} />}
      {vouchers && opened && <GstReview key={opened} records={records} company={companyName(snapshot.company_id)} inspect={inspectRecord} />}
      {vouchers && opened && <InventoryOrderReview key={opened} records={records} company={companyName(snapshot.company_id)} inspect={inspectRecord} />}
      {snapshot.collection === 'stock-items' && <StockValueReview key={opened} records={records} company={companyName(snapshot.company_id)} />}
      {records.length > 1 && <div className="export-form">
        <label>{vouchers ? 'Find voucher' : 'Find by name'}<input value={search} onChange={(event) => { setSearch(event.target.value); resetPage(); }} /></label>
        {vouchers && <>
          <label>Voucher type<select value={voucherType} onChange={(event) => { setVoucherType(event.target.value); resetPage(); }}>
            <option value="">All captured types</option>{types.map((type) => <option key={type}>{type}</option>)}
          </select></label>
          <label>Status<select value={voucherState} onChange={(event) => { setVoucherState(event.target.value); resetPage(); }}>
            <option value="">All statuses</option><option value="regular">Regular</option>
            <option value="optional">Optional</option><option value="cancelled">Cancelled</option><option value="unknown">Status unavailable</option>
          </select></label>
        </>}
      </div>}
      {vouchers && records.length > 0 && <div className="export-form">
        <label>Source lines to export<select value={exportSection} onChange={(event) => {
          setExportSection(event.target.value as TransactionSection); setExportError('');
        }}>
          {transactionSections.map((section) => <option key={section}>{section}</option>)}
        </select></label>
        <button className="secondary" disabled={!matching.length || exporting} onClick={() => void downloadLines()}>Export matching lines as CSV</button>
        {exportError && <p role="status">{exportError}</p>}
      </div>}
      {records.length > 1 && (matching.length > 0 ? <div className="table-scroll"><table>
        <thead><tr>{(vouchers ? ['Date', 'Voucher type', 'Voucher number', 'Party', 'Status'] : ['Name']).map((label) =>
          <th scope="col" key={label}>{label}</th>)}<th scope="col">View</th></tr></thead>
        <tbody>{matching.slice(page * pageSize, (page + 1) * pageSize).map(({ record, ordinal, summary }) => <tr key={ordinal}>
          {vouchers ? <>
            <td>{summary.date}</td><td>{summary.type}</td><td>{summary.number}</td><td>{summary.party}</td>
            <td>{[summary.cancelled && 'Cancelled', summary.optional && 'Optional'].filter(Boolean).join(', ') || (summary.regular ? 'Regular' : 'Unavailable')}</td>
          </> : <td>{record && typeof record === 'object' && 'NAME' in record ? sourceText(record.NAME) : ''}</td>}
          <td><button className="secondary" aria-label={`Inspect record ${ordinal + 1}`} aria-pressed={details === ordinal}
            onClick={() => { setDetails(ordinal); setEditingVoucher(false); }}>Inspect</button></td>
        </tr>)}</tbody>
      </table></div> : <p>No records match these filters.</p>)}
      {activeRecord !== undefined && <div id="snapshot-record-detail" tabIndex={-1}>
        <h4>Record {activeRecord + 1}</h4>
        {savePushDraft && vouchers && !editingVoucher && (canEditVoucher
          ? <button type="button" className="secondary" onClick={startVoucherEdit}>Edit &amp; push</button>
          : <p className="helper">{stockLines.length > 0
            ? 'This voucher has inventory entries, which push does not support yet.'
            : !voucherGuid ? 'This voucher has no GUID, so it cannot be matched back to Tally.'
              : ledgerLines.length === 0 ? 'This voucher has no ledger entries to edit.' : ''}</p>)}
        {editingVoucher && <div className="export-form" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
          <h5>Edit this voucher</h5>
          <label>Narration<input value={editNarration} onChange={(event) => setEditNarration(event.target.value)} /></label>
          <label>Reference<input value={editReference} onChange={(event) => setEditReference(event.target.value)} /></label>
          <table><thead><tr><th scope="col">Ledger</th><th scope="col">Amount</th></tr></thead>
            <tbody>{editPostings.map((posting, index) => <tr key={index}>
              <td><input value={posting.ledger} onChange={(event) => setEditPostings(editPostings.map((row, rowIndex) =>
                rowIndex === index ? { ...row, ledger: event.target.value } : row))} /></td>
              <td><input value={posting.amount} onChange={(event) => setEditPostings(editPostings.map((row, rowIndex) =>
                rowIndex === index ? { ...row, amount: event.target.value } : row))} /></td>
            </tr>)}</tbody>
          </table>
          <p className="helper">A negative amount is a debit and a positive amount is a credit, as Tally stores it.</p>
          {editError && <p role="alert">{editError}</p>}
          <div className="inline">
            <button type="button" className="primary" disabled={editBusy} onClick={() => void saveVoucherEdit()}>Save</button>
            <button type="button" className="secondary" disabled={editBusy} onClick={() => setEditingVoucher(false)}>Cancel</button>
          </div>
        </div>}
        {sections && [...sections].map(([label, lines]) => <details key={label}>
          <summary>{label} ({lines.length})</summary>
          <ol>{lines.map((line) => <li key={line.path}><details>
            <summary>{sourceText(line.record.LEDGERNAME ?? line.record.STOCKITEMNAME ?? line.record.NAME) || line.path}</summary>
            <p>{line.path}</p>
            <dl>{snapshotFields(line.record).map(({ path, text }, index) => <div key={index}><dt>{path}</dt><dd>{text}</dd></div>)}</dl>
          </details></li>)}</ol>
        </details>)}
        {fields.length ? <div className="table-scroll"><table>
          <thead><tr><th scope="col">Field</th><th scope="col">Value</th></tr></thead>
          <tbody>{fields.map(({ path, text }, index) => <tr key={index}>
            <th scope="row">{path}</th><td className="ledger-detail-cell">{text}</td>
          </tr>)}</tbody>
        </table></div> : <p>This record has no populated fields.</p>}
        <details><summary>Raw record</summary><pre className="table-scroll">{JSON.stringify(records[activeRecord], null, 2)}</pre></details>
      </div>}
      {matching.length > pageSize && <div className="inline">
        <button className="secondary" disabled={page === 0} onClick={() => { setPage(page - 1); setDetails(undefined); }}>Previous</button>
        <button className="secondary" disabled={(page + 1) * pageSize >= matching.length}
          onClick={() => { setPage(page + 1); setDetails(undefined); }}>Next</button>
      </div>}
      <details><summary>Snapshot metadata</summary>
        <p>Accounting reconciliation has not been performed.</p>
        {result.data.hash && <p className="ledger-detail-cell">SHA-256 {result.data.hash}</p>}
        {result.data.days.length > 0 && <div className="table-scroll"><table>
          <thead><tr><th scope="col">Day</th><th scope="col">Vouchers</th><th scope="col">SHA-256 of the Tally response</th></tr></thead>
          <tbody>{result.data.days.map((day) => <tr key={day.period.from}>
            <th scope="row">{day.period.from}</th><td>{day.records}</td><td className="ledger-detail-cell">{day.sha256}</td>
          </tr>)}</tbody>
        </table></div>}
      </details>
    </>}
  </>;
}
