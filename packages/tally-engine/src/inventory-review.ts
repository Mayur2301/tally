import { sourceText, transactionLines, voucherSummary, type TransactionLine } from './inspection.ts';
import { readCsv } from './csv-reader.ts';

const read = (row: Record<string, unknown>, ...keys: string[]) => keys.map((key) => sourceText(row[key])).find(Boolean) ?? '';
const reference = (value: string) => /^(?:not applicable|primary batch|none)$/iu.test(value.replace(/^\u0004\s*/u, '').trim())
  ? '' : value.trim();

const orderTypes = {
  'sales order': ['Sales', 'Order'],
  'delivery note': ['Sales', 'Delivery'],
  sales: ['Sales', 'Invoice'],
  'rejection in': ['Sales', 'Return'],
  'credit note': ['Sales', 'Return'],
  'purchase order': ['Purchase', 'Order'],
  'receipt note': ['Purchase', 'Receipt'],
  purchase: ['Purchase', 'Invoice'],
  'rejection out': ['Purchase', 'Return'],
  'debit note': ['Purchase', 'Return'],
} as const;

export function orderVoucherTypes(kind: string, records: Record<string, unknown>[]) {
  const included = new Set([kind.toLowerCase()]);
  const children = new Map<string, string[]>();
  for (const row of records) {
    const name = read(row, 'NAME', '@_NAME').toLowerCase();
    const parent = read(row, 'PARENT').toLowerCase();
    if (name && parent && name !== parent) children.set(parent, [...(children.get(parent) ?? []), name]);
  }
  const queue = [...included];
  for (const parent of queue) {
    for (const name of children.get(parent) ?? []) {
      if (included.has(name)) continue;
      included.add(name);
      queue.push(name);
    }
  }
  return included;
}

function attachChildren(parents: TransactionLine[], children: TransactionLine[]) {
  const grouped = new Map<string, TransactionLine[]>();
  const parentPaths = new Set(parents.map(({ path }) => path));
  for (const child of children) {
    let path = child.path.slice(0, child.path.lastIndexOf('/'));
    while (path && !parentPaths.has(path)) path = path.slice(0, path.lastIndexOf('/'));
    if (!path) continue;
    const entries = grouped.get(path) ?? [];
    entries.push(child);
    grouped.set(path, entries);
  }
  return grouped;
}

export function inventoryEvidence(records: unknown[]) {
  const movements = records.flatMap((source, ordinal) => {
    const voucher = voucherSummary(source);
    const header = (source && typeof source === 'object' ? source : {}) as Record<string, unknown>;
    const kind = voucher.type.toLowerCase();
    const classification = Object.hasOwn(orderTypes, kind) ? orderTypes[kind as keyof typeof orderTypes] : undefined;
    const sections = transactionLines(source);
    const lines = sections.get('Stock lines') ?? [];
    const locations = attachChildren(lines, sections.get('Batches and locations') ?? []);
    const orders = attachChildren(lines, sections.get('Order allocations') ?? []);
    return lines.map(({ record, path }) => {
      const batches = (locations.get(path) ?? []).map((line) => ({
        path: line.path, godown: read(line.record, 'GODOWNNAME'), destination: read(line.record, 'DESTINATIONGODOWNNAME'),
        batch: read(line.record, 'BATCHNAME'), manufacture: read(line.record, 'MFDON', 'MFGDATE', 'MANUFACTURINGDATE'),
        expiry: read(line.record, 'EXPIRYPERIOD', 'EXPIRYDATE'), actual: read(line.record, 'ACTUALQTY'),
        billed: read(line.record, 'BILLEDQTY'), tracking: reference(read(line.record, 'TRACKINGNUMBER')),
      }));
      const orderRefs = [...new Set([record, ...((locations.get(path) ?? []).map((line) => line.record)),
        ...((orders.get(path) ?? []).map((line) => line.record))]
        .map((row) => reference(read(row, 'ORDERNO', 'ORDERNUMBER'))).filter(Boolean))];
      if (!orderRefs.length && classification?.[1] === 'Order') {
        const origin = reference(read(header, 'ORDERNO', 'ORDERNUMBER', 'BASICORDERREF', 'BASICBUYERORDERNO') || voucher.number);
        if (origin) orderRefs.push(origin);
      }
      return {
        ordinal, path, item: read(record, 'STOCKITEMNAME'), actual: read(record, 'ACTUALQTY'), billed: read(record, 'BILLEDQTY'),
        amount: read(record, 'AMOUNT'), rate: read(record, 'RATE'), voucher, batches, orderRefs,
        side: classification?.[0] ?? '',
        phase: classification?.[1] ?? (/INVENTORYENTRIESIN\.LIST\[/iu.test(path) ? 'Stock in'
          : /INVENTORYENTRIESOUT\.LIST\[/iu.test(path) ? 'Stock out' : 'Stock line'),
      };
    });
  });

  const chains = new Map<string, { order: string; side: string; party: string; item: string; movements: typeof movements }>();
  for (const movement of movements) {
    if (!movement.side || !movement.item || !movement.voucher.party || movement.voucher.cancelled || movement.voucher.optional) continue;
    for (const order of movement.orderRefs) {
      const key = JSON.stringify([movement.side, movement.voucher.party, movement.item, order]);
      const chain = chains.get(key) ?? { order, side: movement.side, party: movement.voucher.party, item: movement.item, movements: [] };
      chain.movements.push(movement);
      chains.set(key, chain);
    }
  }
  return { movements, orders: [...chains.values()].map((chain) => {
    const origins = new Set(chain.movements.filter(({ phase }) => phase === 'Order').map(({ ordinal }) => ordinal));
    const status = origins.size > 1 ? 'Ambiguous order reference' : origins.size ? 'Order captured' : 'Order voucher missing from snapshot';
    const stages = [...new Set(chain.movements.map(({ phase }) => phase))];
    return { ...chain, status, stages };
  }) };
}

export function compareStockRegister(csv: string, records: unknown[]) {
  const rows = readCsv(csv);
  if (rows.shift()?.join(',').toLowerCase() !== 'item,closing_quantity,closing_value' || !rows.length) {
    throw new Error('Use a nonempty CSV with item,closing_quantity,closing_value in that order.');
  }
  const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ').replace(/([+-]?\d+)\.(\d+)/u,
    (_, whole: string, fraction: string) => { const significant = fraction.replace(/0+$/u, ''); return whole + (significant ? '.' + significant : ''); });
  const counts = new Map<string, number>();
  const captured = new Map<string, Record<string, unknown>[]>();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const row = record as Record<string, unknown>;
    const name = read(row, 'NAME', '@_NAME');
    if (name) captured.set(name, [...(captured.get(name) ?? []), row]);
  }
  for (const [index, row] of rows.entries()) {
    if (row.length !== 3 || row.some((field) => !field)) throw new Error(`Stock register row ${index + 2} requires an item, closing quantity and closing value.`);
    const name = row[0]!;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const result = rows.map(([item = '', quantity = '', value = '']) => {
    const candidates = captured.get(item) ?? [];
    const source = candidates.length === 1 ? candidates[0] : undefined;
    const sourceQuantity = source ? read(source, 'CLOSINGBALANCE') : '';
    const sourceValue = source ? read(source, 'CLOSINGVALUE') : '';
    const status = (counts.get(item) ?? 0) > 1 || candidates.length > 1 ? 'Ambiguous item'
      : !source ? 'Missing from snapshot'
        : !sourceQuantity || !sourceValue ? 'Source value unavailable'
          : normalize(quantity) === normalize(sourceQuantity) && normalize(value) === normalize(sourceValue)
            ? 'Captured values match' : 'Review differences';
    return { item, quantity, value, sourceQuantity, sourceValue, status };
  });
  const extra = [...captured.keys()].filter((item) => !counts.has(item));
  return { result, extra };
}
