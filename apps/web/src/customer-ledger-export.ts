export const customerExportFormats = ['XML', 'JSON', 'CSV', 'Excel', 'SQL'] as const;
export type CustomerExportFormat = typeof customerExportFormats[number];

const xmlText = (value: string) => value
  .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function csvCell(value: string) {
  const formula = /^\s*[=+\-@]|^[\t\r\n]/u.test(value) && !/^[+-]?\d+(?:\.\d+)?$/u.test(value);
  return '"' + (formula ? "'" + value : value).replaceAll('"', '""') + '"';
}

export async function customerLedgerExport(format: CustomerExportFormat, columns: string[], rows: string[][], worksheetName = 'Customer ledgers') {
  switch (format) {
    case 'XML': {
      const records = rows.map((row) => '  <Ledger>' + columns.map((column, index) =>
        `<Field name="${xmlText(column)}">${xmlText(row[index] ?? '')}</Field>`).join('') + '</Ledger>');
      const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<CustomerLedgers>', ...records, '</CustomerLedgers>'].join('\n');
      return { blob: new Blob([xml], { type: 'application/xml' }), extension: 'xml' };
    }
    case 'JSON': {
      const records = rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, row[index] || null])));
      return { blob: new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' }), extension: 'json' };
    }
    case 'CSV': {
      const csv = [columns, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
      return { blob: new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }), extension: 'csv' };
    }
    case 'Excel': {
      const { default: ExcelJS } = await import('exceljs');
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet(worksheetName, { views: [{ state: 'frozen', xSplit: Math.min(2, columns.length - 1), ySplit: 1 }] });
      sheet.addRow(columns).font = { bold: true };
      sheet.addRows(rows);
      sheet.columns.forEach((column, index) => { column.width = index < 2 ? 28 : 20; });
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
      const bytes = await workbook.xlsx.writeBuffer();
      return { blob: new Blob([new Uint8Array(bytes)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), extension: 'xlsx' };
    }
    case 'SQL': {
      const names = columns.map((label, index) => {
        const safe = label.toLowerCase().replace(/[^a-z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 48);
        return `"c${index + 1}_${safe || 'field'}"`;
      });
      const literal = (value: string) => value
        ? "'" + value.replaceAll('\u0000', '\uFFFD').replaceAll("'", "''") + "'" : 'NULL';
      const mapping = columns.map((column, index) => `-- ${names[index]} = ${JSON.stringify(column)}`);
      const inserts = rows.map((row) => 'INSERT INTO tally_customer_ledgers VALUES (' + row.map(literal).join(', ') + ');');
      const sql = ['-- PostgreSQL customer ledger export', ...mapping, 'BEGIN;', 'SET LOCAL standard_conforming_strings = on;',
        'CREATE TABLE tally_customer_ledgers (' + names.map((name) => name + ' TEXT').join(', ') + ');',
        ...inserts, 'COMMIT;', ''].join('\n');
      return { blob: new Blob([sql], { type: 'application/sql' }), extension: 'sql' };
    }
  }
}
