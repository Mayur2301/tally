export function readCsv(csv: string) {
  const text = csv.replace(/^\uFEFF/u, '');
  const token = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/uy;
  const lines: string[][] = [];
  let row: string[] = [];
  let offset = 0;
  while (offset < text.length || row.length) {
    token.lastIndex = offset;
    const match = token.exec(text);
    if (!match) throw new Error(`Invalid CSV quoting in record ${lines.length + 1}`);
    offset = token.lastIndex;
    row.push((match[1]?.replaceAll('""', '"') ?? match[2] ?? '').trim());
    if (match[3] !== ',') {
      if (row.some(Boolean)) lines.push(row);
      row = [];
    }
  }
  return lines;
}
