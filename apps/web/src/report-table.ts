type Row = Record<string, string>;
type RecordValue = Record<string, unknown>;

const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function fields(value: RecordValue, row: Row, parent = '') {
  for (const [key, raw] of Object.entries(value)) {
    if (key === ':@') {
      if (record(raw)) fields(raw, row, parent);
      continue;
    }
    const name = key === '#text' && parent ? parent : parent ? `${parent} / ${key}` : key;
    if (record(raw)) fields(raw, row, name);
    else if (Array.isArray(raw)) {
      if (raw.every(record)) {
        const child: Row = Object.create(null);
        for (const entry of raw) {
          const values: Row = Object.create(null);
          fields(entry, values, name);
          for (const [label, text] of Object.entries(values)) {
            let column = label;
            let index = 1;
            while (Object.hasOwn(child, column) || Object.hasOwn(row, column)) column = `${label} [${++index}]`;
            child[column] = text;
          }
        }
        Object.assign(row, child);
      } else if (raw.length) row[name] = JSON.stringify(raw);
    } else if (raw !== null && raw !== undefined && String(raw).trim()) row[name] = String(raw).trim();
  }
}

function nativeRows(tree: unknown[]): Row[] {
  const root = tree.find((item): item is RecordValue => record(item) && Array.isArray(item.ENVELOPE));
  if (!root || !Array.isArray(root.ENVELOPE)) return [];
  const body = root.ENVELOPE.find((item: unknown) => record(item) && Array.isArray(item.BODY));
  const data = body?.BODY?.find((item: unknown) => record(item) && Array.isArray(item.DATA));
  const nodes: unknown[] = data?.DATA ?? root.ENVELOPE;
  const entries = nodes.flatMap((node) => record(node)
    ? Object.entries(node).filter(([tag]) => !['HEADER', 'BODY', '#text', ':@'].includes(tag)) : []);
  const first = entries[0]?.[0];
  if (!first) return [];
  // The first tag starts each row when it repeats. A report with a single row has every tag once, such as one month of a
  // register (a period followed by its amounts), and is one row rather than one per tag.
  const grouped = entries.filter(([tag]) => tag === first).length > 1 || new Set(entries.map(([tag]) => tag)).size === entries.length;
  const rows: Row[] = [];
  let row: Row = Object.create(null);
  for (const [tag, value] of entries) {
    if ((!grouped || tag === first) && Object.keys(row).length) {
      rows.push(row);
      row = Object.create(null);
    }
    fields({ [tag]: value }, row);
  }
  if (Object.keys(row).length) rows.push(row);
  return rows;
}

export function reportTable(payload: unknown) {
  if (!record(payload)) throw new Error('This result has no supported report table.');
  const source = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.records) ? payload.records : undefined;
  if (!source) throw new Error('This result has no supported report table.');
  const rows = payload.layout === 'native-xml-tree' ? nativeRows(source) : source.filter(record).map((value) => {
    const row: Row = Object.create(null);
    fields(value, row);
    return row;
  });
  const columns = Array.from(new Set(rows.flatMap(Object.keys)));
  const period = record(payload.period) && typeof payload.period.from === 'string' && typeof payload.period.to === 'string'
    ? { from: payload.period.from, to: payload.period.to } : undefined;
  return { rows, columns, period, layout: typeof payload.layout === 'string' ? payload.layout : undefined };
}
