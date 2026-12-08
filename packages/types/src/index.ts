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

export const datasets = [
  'ledgers','customer-ledgers','ledger-groups','vouchers','sales','purchases','receipts','payments','contra','journals',
  'debit-notes','credit-notes','inventory','stock-groups','cost-centres',
  'trial-balance','profit-loss','balance-sheet','receivables','payables',
  'inventory-movements','bill-allocations','bank-transactions','gst-transactions',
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
