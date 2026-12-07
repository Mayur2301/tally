import { useState } from 'react';
import type { FormEvent } from 'react';

const escapeXml = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export default function ReceiptEntry({ companies }: { companies: { id: string; name: string }[] }) {
  const [error, setError] = useState('');

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const company = companies.find(({ id }) => id === field('company'));
    const debit = field('debit');
    const credit = field('credit');
    const amount = field('amount');
    const date = field('date');
    const narration = field('narration');
    if (!company || !debit || !credit || debit.toLowerCase() === credit.toLowerCase() ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !/^\d{1,10}(\.\d{1,2})?$/u.test(amount) || Number(amount) <= 0 ||
      [company.name, debit, credit, narration].some((value) => /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value))) {
      setError('Select a company and date, enter two different ledger names, and enter a positive amount with up to two decimal places. Remove any unsupported control characters.');
      return;
    }
    const value = Number(amount).toFixed(2);
    const ledger = (name: string, isDebit: boolean) => `<ALLLEDGERENTRIES.LIST>
      <LEDGERNAME>${escapeXml(name)}</LEDGERNAME><ISDEEMEDPOSITIVE>${isDebit ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
      <AMOUNT>${isDebit ? '-' : ''}${value}</AMOUNT>
    </ALLLEDGERENTRIES.LIST>`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA>
<REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company.name)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>
<REQUESTDATA><TALLYMESSAGE><VOUCHER VCHTYPE="Receipt" ACTION="Create">
<DATE>${date.replaceAll('-', '')}</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW><ISINVOICE>No</ISINVOICE><NARRATION>${escapeXml(narration)}</NARRATION>
${ledger(debit, true)}
${ledger(credit, false)}
</VOUCHER></TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
    const url = URL.createObjectURL(new Blob([xml], { type: 'application/xml;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `tally-receipt-${date}.xml`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  return <form className="export-form" onSubmit={save}>
    <p>Create a simple receipt using two existing ledgers. Download the XML, open the matching company in TallyPrime, and import it once under Import → Transactions.</p>
    <label>Company<select name="company" required defaultValue="">
      <option value="">Select a company</option>
      {companies.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
    </select></label>
    <label>Receipt date<input name="date" type="date" required /></label>
    <label>Cash or bank ledger<input name="debit" required maxLength={150} /></label>
    <label>Credit ledger<input name="credit" required maxLength={150} /></label>
    <label>Amount<input name="amount" type="number" min="0.01" max="9999999999.99" step="0.01" required /></label>
    <label>Narration<input name="narration" maxLength={250} /></label>
    <button className="primary" disabled={!companies.length}>Download Tally import XML</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}
