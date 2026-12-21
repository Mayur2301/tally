export interface Company {
  name: string;
}

export interface Ledger {
  name: string;
  parent: string;
  openingBalance: string;
  closingBalance: string;
}

export interface Posting {
  ledger: string;
  amount: string;
  allocations?: { reference: string; type: string; amount: string }[];
}

export interface Receipt {
  guid: string;
  masterId: string;
  number: string;
  type: string;
  date: string;
  cancelled: boolean;
  optional: boolean;
  postings: Posting[];
}

export interface DateRange {
  from: string;
  to: string;
}

export interface CompanyExtract {
  company: Company;
  period: DateRange;
  voucherType: string;
  ledgers: Ledger[];
  receipts: Receipt[];
}

export interface NativeLedgerTotal {
  ledger: string;
  debit: string;
  credit: string;
}

export interface NativeReceiptTotals {
  company: string;
  period: DateRange;
  voucherType: string;
  totals: NativeLedgerTotal[];
}

export const additionalNativeReports = {
  'cash-flow': 'Cash Flow',
  'funds-flow': 'Funds Flow',
  'ratio-analysis': 'Ratio Analysis',
  'sales-register': 'Sales Register',
  'purchase-register': 'Purchase Register',
  'receipt-register': 'Receipt Vouchers',
  'payment-register': 'Payment Register',
  'contra-register': 'Contra Register',
  'journal-register': 'Journal Register',
  'credit-note-register': 'Credit Note Register',
  'debit-note-register': 'Debit Note Register',
  'stock-summary': 'Stock Summary',
  'stock-journal-register': 'Stock Journal Register',
  'physical-stock-register': 'Physical Stock Register',
  'delivery-note-register': 'Delivery Note Register',
  'receipt-note-register': 'Receipt Note Register',
  'sales-orders-report': 'Sales Orders',
  'purchase-orders-report': 'Purchase Orders',
  'gst-computation': 'GST Computation',
  'payroll-register': 'Payroll Register',
  'attendance-register': 'Attendance Register',
} as const;

export const additionalNativeReportIds = Object.keys(additionalNativeReports) as (keyof typeof additionalNativeReports)[];

export const voucherDetailReports = {
  'stock-movement-detail': 'Stock movements',
  'bank-allocation-report': 'Bank allocation detail',
  'voucher-tax-detail': 'Voucher tax detail',
  'payroll-attendance-detail': 'Payroll and attendance detail',
} as const;
export const voucherDetailReportIds = Object.keys(voucherDetailReports) as (keyof typeof voucherDetailReports)[];

export const datasets = [
  'ledgers','customer-ledgers','ledger-groups','vouchers','sales','purchases','receipts','payments','contra','journals',
  'debit-notes','credit-notes','inventory','stock-groups','cost-centres',
  'trial-balance','profit-loss','balance-sheet','receivables','payables',
  'inventory-movements','bill-allocations','bank-transactions','gst-transactions',
  ...additionalNativeReportIds,
  ...voucherDetailReportIds,
] as const;
export type Dataset = (typeof datasets)[number];

export const sourceCollections = {
  company: 'Company',
  ledgers: 'Ledger',
  groups: 'Group',
  'voucher-types': 'VoucherType',
  'stock-items': 'StockItem',
  'stock-groups': 'StockGroup',
  'stock-categories': 'StockCategory',
  units: 'Unit',
  godowns: 'Godown',
  'cost-centres': 'CostCentre',
  'cost-categories': 'CostCategory',
  currencies: 'Currency',
  vouchers: 'Voucher',
} as const;
export type SourceCollection = keyof typeof sourceCollections;

// Collections the connector can push changes into, a subset of sourceCollections: every one is also readable, so a
// pushed record can always be verified by reading it back the same way it would be exported.
export const writableCollections = ['ledgers', 'groups', 'stock-items', 'stock-groups', 'cost-centres', 'vouchers'] as const;
export type WritableCollection = (typeof writableCollections)[number];
