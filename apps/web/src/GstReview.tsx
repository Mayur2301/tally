import { useMemo, useState } from 'react';
import { compareGstRegister, gstEvidence, gstHeads, parseGstRegister, type GstHead } from '../../../packages/tally-engine/src/gst-review.ts';
import { sourceText } from '../../../packages/tally-engine/src/inspection.ts';
import { customerLedgerExport } from './customer-ledger-export.ts';

const pageSize = 25;

export default function GstReview({ records, company, inspect }: {
  records: unknown[]; company: string; inspect: (ordinal: number) => void;
}) {
  const evidence = useMemo(() => gstEvidence(records), [records]);
  const ledgerNames = useMemo(() => [...new Set(evidence.flatMap(({ postings }) =>
    (postings ?? []).map((posting) => sourceText(posting.LEDGERNAME)).filter(Boolean)))].sort(), [evidence]);
  const [register, setRegister] = useState<ReturnType<typeof parseGstRegister>>();
  const [ledgers, setLedgers] = useState<Partial<Record<GstHead, string>>>({});
  const [review, setReview] = useState<ReturnType<typeof compareGstRegister>>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [exceptions, setExceptions] = useState(false);
  const [page, setPage] = useState(0);
  const matching = review?.results.filter((row) => !exceptions || row.status !== 'Mapped values match') ?? [];

  async function readRegister(file?: File) {
    setRegister(undefined);
    setReview(undefined);
    setError('');
    setPage(0);
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { setError('Use a CSV file up to 2 MiB.'); return; }
    setLoading(true);
    try { setRegister(parseGstRegister(await file.text())); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to read the register.'); }
    finally { setLoading(false); }
  }

  async function download() {
    if (!review) return;
    setError('');
    try {
      const columns = ['Company', 'Date', 'Voucher type', 'Voucher number', 'Reference GSTIN', 'Review status',
        ...gstHeads.map((head) => `Reference ${head.toUpperCase()}`), ...gstHeads.map((head) => `Source ${head.toUpperCase()}`), 'Notes'];
      const rows = review.results.map((row) => [company, row.date, row.type, row.number, row.gstin, row.status,
        ...row.amounts, ...row.actual, row.notes.join('; ')]);
      rows.push(...review.extra.map((row) => [company, row.date, row.type, row.number, '', 'Missing from reference register',
        ...gstHeads.map(() => ''), ...gstHeads.map(() => ''), 'Contains a mapped GST ledger']));
      const { blob } = await customerLedgerExport('CSV', columns, rows);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'gst-voucher-review.csv';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to export the GST review.');
    }
  }

  return <details>
    <summary>Review GST register</summary>
    <p>Use the same company, GST registration and period for both exports. Upload a prepared CSV with <code>date,voucher_type,voucher_number,gstin,cgst,sgst,igst,cess</code>. Use ISO dates and signed Tally posting amounts, with zero for absent components.</p>
    <p>The register stays in this browser. The review compares only the GST ledgers you select. Use TallyPrime’s native return export for filing.</p>
    <form className="export-form" onSubmit={(event) => {
      event.preventDefault();
      if (!register) return;
      setError(''); setPage(0);
      try { setReview(compareGstRegister(register, evidence, ledgers)); }
      catch (cause) { setError(cause instanceof Error ? cause.message : 'Unable to compare the register.'); }
    }}>
      <label>Reference GST register CSV<input type="file" accept=".csv,text/csv" disabled={loading}
        onChange={(event) => void readRegister(event.target.files?.[0])} /></label>
      {gstHeads.map((head) => <label key={head}>{head.toUpperCase()} ledger<select value={ledgers[head] ?? ''} onChange={(event) => {
        setLedgers({ ...ledgers, [head]: event.target.value }); setReview(undefined); setError('');
      }}>
        <option value="">Choose a ledger if applicable</option>
        {ledgerNames.map((ledger) => <option key={ledger}>{ledger}</option>)}
      </select></label>)}
      <button className="primary" disabled={!register || !ledgerNames.length || loading}>Compare GST register</button>
    </form>
    {error && <p role="alert">{error}</p>}
    {review && <>
      <div className="inline">
        <label><input type="checkbox" checked={exceptions} onChange={(event) => { setExceptions(event.target.checked); setPage(0); }} /> Show exceptions only</label>
        <button className="secondary" onClick={() => void download()}>Download GST review CSV</button>
      </div>
      <p>{matching.length} of {review.results.length} reference vouchers shown. {review.extra.length} captured vouchers with mapped GST postings are missing from the reference register.</p>
      <div className="table-scroll"><table>
        <thead><tr>{['Date', 'Type', 'Voucher number', 'Reference GSTIN', 'Result', 'Details'].map((heading) => <th key={heading} scope="col">{heading}</th>)}</tr></thead>
        <tbody>{matching.slice(page * pageSize, (page + 1) * pageSize).map((row, index) => <tr key={page * pageSize + index}>
          <td>{row.date}</td><td>{row.type}</td><td>{row.number}</td><td>{row.gstin}</td><td>{row.status}</td>
          <td>{row.notes.join(', ')} {row.ordinal !== undefined && <button className="text-button"
            onClick={() => inspect(row.ordinal!)}>Inspect voucher</button>}</td>
        </tr>)}</tbody>
      </table></div>
      {matching.length > pageSize && <div className="inline">
        <button className="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous GST rows</button>
        <button className="secondary" disabled={(page + 1) * pageSize >= matching.length} onClick={() => setPage(page + 1)}>Next GST rows</button>
      </div>}
    </>}
    <p><a href="https://help.tallysolutions.com/tally-prime/gstr-1/india-gst-data-capturing-in-gstr-1-e-return-tally/" target="_blank" rel="noreferrer">TallyPrime GSTR-1 export guide</a></p>
  </details>;
}
