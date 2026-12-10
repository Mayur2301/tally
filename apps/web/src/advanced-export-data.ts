export type ExportSource = {
  companyId: string;
  company: string;
  label: string;
  companyMaster: boolean;
  rows: Record<string, string>[];
};

export function combineExportSources(sources: ExportSource[], includeCompanyFields: boolean) {
  const companies = new Map<string, Record<string, string>[]>();
  for (const source of sources) {
    if (source.companyMaster) {
      companies.set(source.companyId, [...(companies.get(source.companyId) ?? []), ...source.rows]);
    }
  }
  const rows = sources.flatMap<Record<string, string>>((source) => {
    if (includeCompanyFields && source.companyMaster) return [];
    const matches = companies.get(source.companyId);
    const companyFields = includeCompanyFields && matches?.length === 1
      ? Object.fromEntries(Object.entries(matches[0]!).map(([key, value]) => [`Company details / ${key}`, value])) : {};
    return source.rows.map((row) => Object.assign(Object.create(null) as Record<string, string>, row, companyFields, {
      'Export company': source.company,
      'Export dataset': source.label,
    }));
  });
  return { rows, fields: [...new Set(rows.flatMap(Object.keys))] };
}

export function moveExportField(fields: string[], field: string, direction: -1 | 1) {
  const from = fields.indexOf(field);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= fields.length) return fields;
  const ordered = [...fields];
  [ordered[from], ordered[to]] = [ordered[to]!, ordered[from]!];
  return ordered;
}
