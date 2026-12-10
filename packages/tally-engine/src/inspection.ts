type SourceRecord = Record<string, unknown>;

export function sourceText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  if (value && typeof value === 'object' && '#text' in value) return sourceText(value['#text']);
  return '';
}

export type PopulatedSourceField = { name: string; text: string; children: PopulatedSourceField[]; isList: boolean };

export function populatedSourceFields(value: unknown): PopulatedSourceField[] {
  const entries = Array.isArray(value) ? value.map((child: unknown, index) => [`Entry ${index + 1}`, child] as const)
    : isRecord(value) ? Object.entries(value) : [];
  return entries.flatMap(([name, child]) => {
    if (name === '#text' || name.startsWith('@_')) return [];
    const text = sourceText(child);
    const children = populatedSourceFields(child);
    return text || children.length ? [{ name, text, children, isList: Array.isArray(child) }] : [];
  });
}

function isRecord(value: unknown): value is SourceRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const transactionCollections = {
  'Bank allocations': ['BANKALLOCATIONS'],
  'Bill allocations': ['BILLALLOCATIONS'],
  'Stock lines': ['ALLINVENTORYENTRIES', 'INVENTORYENTRIES', 'INVENTORYENTRIESIN', 'INVENTORYENTRIESOUT', 'INVENTORYALLOCATIONS'],
  'Batches and locations': ['BATCHALLOCATIONS', 'GODOWNALLOCATIONS'],
  'Order allocations': ['ORDERALLOCATIONS'],
  'Payroll and attendance': ['EMPLOYEEENTRIES', 'EMPLOYEEENTRY', 'PAYHEADALLOCATIONS', 'ATTENDANCEENTRIES', 'ATTENDANCEALLOCATIONS'],
  'Tax details': ['GSTDETAILS', 'GSTCLASSIFICATIONDETAILS', 'RATEDETAILS', 'TAXALLOCATIONS'],
  'Ledger entries': ['ALLLEDGERENTRIES', 'LEDGERENTRIES', 'ACCOUNTINGALLOCATIONS'],
} as const;

export type TransactionSection = keyof typeof transactionCollections;
export const transactionSections = Object.keys(transactionCollections) as TransactionSection[];
export type TransactionLine = { path: string; record: SourceRecord; ledger?: string };
const sectionByTag = new Map<string, TransactionSection>();
for (const section of transactionSections) {
  for (const tag of transactionCollections[section]) sectionByTag.set(tag, section);
}

export function transactionLines(source: unknown) {
  const sections = new Map<TransactionSection, TransactionLine[]>();
  function walk(record: unknown, path: string, parentLedger?: string) {
    if (!isRecord(record)) return;
    const ledger = sourceText(record.LEDGERNAME) || parentLedger;
    for (const [tag, value] of Object.entries(record)) {
      if (tag.startsWith('@_')) continue;
      const section = sectionByTag.get(tag.toUpperCase().replace(/\.LIST$/u, ''));
      const items = Array.isArray(value) ? value : [value];
      items.forEach((item, index) => {
        if (!isRecord(item)) return;
        const childPath = `${path}/${tag}[${index + 1}]`;
        if (section && Object.keys(item).some((key) => key !== '#text' && !key.startsWith('@_'))) {
          const lines = sections.get(section) ?? [];
          lines.push({ path: childPath, record: item, ledger: sourceText(item.LEDGERNAME) || ledger });
          sections.set(section, lines);
        }
        walk(item, childPath, ledger);
      });
    }
  }
  walk(source, '');
  return sections;
}

export function voucherSummary(source: unknown) {
  const row = isRecord(source) ? source : {};
  const affirmative = (value: unknown) => /^(?:yes|true)$/iu.test(sourceText(value));
  const negative = (value: unknown) => /^(?:no|false)$/iu.test(sourceText(value));
  return {
    type: sourceText(row.VOUCHERTYPENAME) || sourceText(row['@_VCHTYPE']),
    number: sourceText(row.VOUCHERNUMBER),
    date: sourceText(row.DATE),
    party: sourceText(row.PARTYLEDGERNAME),
    cancelled: affirmative(row.ISCANCELLED),
    optional: affirmative(row.ISOPTIONAL),
    regular: negative(row.ISCANCELLED) && negative(row.ISOPTIONAL),
  };
}
