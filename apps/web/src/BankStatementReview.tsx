import { useMemo, useState } from 'react';
import { capturedBankAllocations, matchBankStatement, readBankStatement, verifyBankDate } from '../../../packages/tally-engine/src/bank-review.ts';

const pageSize = 25;

export default function BankStatementReview({ records, company, inspect, newerSnapshots, readSnapshot }: {
  records: unknown[];
  company: string;
  inspect: (ordinal: number) => void;
  newerSnapshots: { id: string; created_at: string }[];
  readSnapshot: (id: string) => Promise<unknown[]>;
}) {
  const allocations = useMemo(() => capturedBankAllocations(records), [records]);
  const ledgers = useMemo(() => [...new Set(allocations.map(({ ledger }) => ledger))].sort(), [allocations]);
  const [ledger, setLedger] = useState('');
  const [statement, setStatement] = useState<ReturnType<typeof readBankStatement>>();
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [approved, setApproved] = useState<Record<number, string>>({});
  const [verificationId, setVerificationId] = useState('');
  const [verification, setVerification] = useState<Awaited<ReturnType<typeof capturedBankAllocations>>>();
  const [checking, setChecking] = useState(false);
  const result = useMemo(() => statement && ledger ? matchBankStatement(statement, allocations, ledger) : [], [statement, ledger, allocations]);
  const matching = filter ? result.filter(({ status }) => status === filter) : result;
  const approvedRows = result.filter(({ index }) => approved[index]);

  async function importStatement(file?: File) {
    setStatement(undefined);
    setError('');
    setFilter('');
    setApproved({});
    setVerification(undefined);
    setPage(0);
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError('Use a CSV file up to 2 MiB.');
      return;
    }
    setLoading(true);
    try { setStatement(readBankStatement(await file.text())); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not read the bank statement.'); }
    finally { setLoading(false); }
  }

  async function downloadReview(onlyApproved = false) {
    setError('');
    try {
      const { customerLedgerExport } = await import('./customer-ledger-export.ts');
      const { blob } = await customerLedgerExport('CSV',
        ['Company', 'Tally bank ledger', 'Statement bank date', 'Reference', 'Amount', 'Match status', 'Approved at',
          'Tally bank date read-back', 'Voucher candidates', 'Source locations'],
        (onlyApproved ? approvedRows : matching).map((row) => [company, ledger, row.date, row.reference, row.amount, row.status,
          approved[row.index] ?? '', verification && approved[row.index] && row.candidates[0]
            ? verifyBankDate(row, row.candidates[0], verification) : '',
          row.candidates.map(({ voucher }) => voucher).join('\n'),
          row.candidates.map(({ ordinal, path }) => `Record ${ordinal + 1} ${path}`).join('\n'),
        ]));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = onlyApproved ? 'approved-bank-dates.csv' : 'bank-statement-review.csv';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to export the statement review.');
    }
  }

  async function verify() {
    setChecking(true);
    setError('');
    setVerification(undefined);
    try { setVerification(capturedBankAllocations(await readSnapshot(verificationId))); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not read the newer Tally snapshot.'); }
    finally { setChecking(false); }
  }

  return <details>
    <summary>Review a bank statement</summary>
    {ledgers.length ? <>
      <p>Use a CSV with <code>date,reference,amount</code> in that order. Use YYYY-MM-DD dates, positive amounts for deposits, and negative amounts for withdrawals. Use the same currency as the selected ledger.</p>
      <p>The statement stays in this browser. Candidate matches use the exact reference and signed amount for the selected ledger and require review.</p>
      <div className="export-form">
        <label>Tally bank ledger<select value={ledger} disabled={checking} onChange={(event) => {
          setLedger(event.target.value); setPage(0); setApproved({}); setVerification(undefined);
        }}>
          <option value="">Choose a ledger</option>
          {ledgers.map((name) => <option key={name}>{name}</option>)}
        </select></label>
        <label>Bank statement CSV<input type="file" accept=".csv,text/csv" disabled={loading || checking}
          onChange={(event) => void importStatement(event.target.files?.[0])} /></label>
        {result.length > 0 && <label>Match status<select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(0); }}>
          <option value="">All results</option>
          {['Candidate match', 'Unmatched', 'Ambiguous'].map((status) => <option key={status}>{status}</option>)}
        </select></label>}
      </div>
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">Reading statement...</p>}
      {statement && !ledger && <p role="status">Choose the Tally ledger for this statement.</p>}
      {result.length > 0 && <>
        <p>{matching.length} of {result.length} statement rows</p>
        <button type="button" className="secondary" disabled={!matching.length} onClick={() => void downloadReview()}>Download review CSV</button>
        <div className="table-scroll"><table>
          <thead><tr>{['Statement date', 'Reference', 'Amount', 'Status', 'Tally voucher candidates', 'Approval'].map((label) =>
            <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{matching.slice(page * pageSize, (page + 1) * pageSize).map((row, index) => <tr key={page * pageSize + index}>
            <td>{row.date}</td><td>{row.reference}</td><td>{row.amount}</td><td>{row.status}</td>
            <td>{row.candidates.length > 0 && <ul>{row.candidates.map((candidate) =>
              <li key={`${candidate.ordinal}:${candidate.path}`}><button type="button" className="text-button"
                onClick={() => inspect(candidate.ordinal)}>{candidate.voucher || 'Voucher'} · Record {candidate.ordinal + 1}</button>
                {' '}{candidate.path}</li>)}</ul>}</td>
            <td>{row.status === 'Candidate match' && row.candidates[0] && <>
              <label><input type="checkbox" checked={!!approved[row.index]} onChange={(event) => {
                const checked = event.target.checked;
                setApproved((previous) => ({ ...previous, [row.index]: checked ? new Date().toISOString() : '' }));
              }} /> Approve bank date</label>
              {approved[row.index] && verification && <p>{verifyBankDate(row, row.candidates[0], verification)}</p>}
            </>}</td>
          </tr>)}</tbody>
        </table></div>
        {matching.length > pageSize && <div className="inline">
          <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous statement rows</button>
          <button className="secondary" disabled={(page + 1) * pageSize >= matching.length}
            onClick={() => setPage(page + 1)}>Next statement rows</button>
        </div>}
      </>}
      {approvedRows.length > 0 && <>
        <p>{approvedRows.length} approved. Download the bank dates before closing this review.</p>
        <button type="button" className="secondary" onClick={() => void downloadReview(true)}>Download approved bank dates</button>
        <p>Use the approved dates in TallyPrime’s Bank Reconciliation (Manual) report. Capture a new voucher snapshot after saving the dates.</p>
        <div className="export-form">
          <label>Newer voucher snapshot<select value={verificationId} disabled={checking}
            onChange={(event) => { setVerificationId(event.target.value); setVerification(undefined); }}>
            <option value="">Choose a completed snapshot</option>
            {newerSnapshots.map((snapshot) => <option key={snapshot.id} value={snapshot.id}>{new Date(snapshot.created_at).toLocaleString()}</option>)}
          </select></label>
          <button type="button" className="secondary" disabled={!verificationId || checking}
            onClick={() => void verify()}>{checking ? 'Checking bank dates...' : 'Verify bank dates from Tally'}</button>
        </div>
      </>}
    </> : <p>This snapshot contains no bank allocations with a usable ledger, amount, and reference.</p>}
  </details>;
}
