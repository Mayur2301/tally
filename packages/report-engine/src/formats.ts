import type { CompanyExtract } from '../../types/src/index.ts';

function csvText(value: string) {
  const safe = /^\s*[=@+\-\t\r\n]/u.test(value) || /^[\t\r\n]/u.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function receiptCsv(extract: CompanyExtract) {
  const columns = ['Company','GUID','Voucher Number','Date','Voucher Type','Cancelled','Optional','Ledger','Signed Amount'];
  const rows = extract.receipts.flatMap((voucher) => {
    const prefix = [extract.company.name, voucher.guid, voucher.number, voucher.date, voucher.type, String(voucher.cancelled), String(voucher.optional)].map(csvText);
    if (!voucher.postings.length) return [[...prefix, '', ''].join(',')];
    return voucher.postings.map((posting) => [...prefix, csvText(posting.ledger), posting.amount].join(','));
  });
  return [columns.join(','), ...rows].join('\r\n') + '\r\n';
}
