import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { TallyClient } from '../../../packages/tally-engine/src/index.ts';
import type { PushTask } from '../../../packages/tally-engine/src/push.ts';
import { writeWorkbook } from '../../../packages/report-engine/src/index.ts';
import { sourceCollections, type SourceCollection } from '../../../packages/types/src/index.ts';
import { pushRecordSchema } from '../../../packages/validation/src/index.ts';

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '9000' },
      company: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      output: { type: 'string' },
      'receipt-type': { type: 'string', default: 'Receipt' },
      'native-totals': { type: 'string' },
      collection: { type: 'string' },
      'batch-days': { type: 'string', default: '1' },
      snapshot: { type: 'string' },
      before: { type: 'string' },
      after: { type: 'string', default: '0' },
      limit: { type: 'string', default: '50' },
      search: { type: 'string' },
      refresh: { type: 'boolean' },
      records: { type: 'string' },
      help: { type: 'boolean' },
    },
  });

  const [command] = positionals;
  if (values.help) {
    console.log('companies [--host HOST] [--port PORT]\n' +
      'export --company NAME --from YYYY-MM-DD --to YYYY-MM-DD --output FILE.xlsx ' +
      '[--receipt-type NAME] [--native-totals FILE.json] [--host HOST] [--port PORT]\n' +
      'archive --company NAME --collection COLLECTION --output FILE.sqlite [--from DATE --to DATE] [--batch-days N] [--refresh]\n' +
      'archive-status --output FILE.sqlite\n' +
      'archive-batches --output FILE.sqlite [--company NAME] [--collection COLLECTION] [--after ID] [--limit N]\n' +
      'archive-records --output FILE.sqlite --snapshot ID [--after ORDINAL] [--limit N] [--search TEXT]\n' +
      'archive-compare --output FILE.sqlite --before SNAPSHOT_ID --after SNAPSHOT_ID\n' +
      'push --company NAME --records FILE.json [--host HOST] [--port PORT]\n' +
      'Collections: ' + Object.keys(sourceCollections).join(', '));
    return;
  }
  if (positionals.length === 1 && values.output?.toLowerCase().endsWith('.sqlite') &&
      (command === 'archive-batches' || command === 'archive-records' || command === 'archive-compare')) {
    const { archiveBatches, archiveRecords, compareArchiveBatches } = await import('../../../packages/tally-engine/src/archive-reader.ts');
    const after = Number(values.after);
    const limit = Number(values.limit);
    const result = command === 'archive-batches'
      ? archiveBatches(values.output, { after, limit, company: values.company, collection: values.collection })
      : command === 'archive-records'
        ? archiveRecords(values.output, Number(values.snapshot), { after, limit, search: values.search })
        : compareArchiveBatches(values.output, Number(values.before), after);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const tally = new TallyClient(values.host, Number(values.port));
  if (positionals.length === 1 && command === 'companies') {
    console.log(JSON.stringify(await tally.companies(), null, 2));
    return;
  }
  if (positionals.length === 1 && command === 'archive-status' && values.output?.toLowerCase().endsWith('.sqlite')) {
    const { archiveStatus } = await import('../../../packages/tally-engine/src/archive.ts');
    console.log(JSON.stringify({ collections: archiveStatus(values.output), accountingStatus: 'unreconciled' }, null, 2));
    return;
  }
  if (positionals.length === 1 && command === 'archive') {
    if (!values.company || !values.collection || !Object.hasOwn(sourceCollections, values.collection) ||
      !values.output?.toLowerCase().endsWith('.sqlite') || Boolean(values.from) !== Boolean(values.to)) {
      throw new Error('Run npm run tally -- --help for archive usage');
    }
    const { archiveSource } = await import('../../../packages/tally-engine/src/archive.ts');
    const totals = await archiveSource({
      client: tally, file: values.output, connection: `${values.host}:${values.port}`, company: values.company,
      collection: values.collection as SourceCollection,
      dates: values.from && values.to ? { from: values.from, to: values.to } : undefined,
      batchDays: Number(values['batch-days']), refresh: values.refresh ?? false,
    });
    console.log(JSON.stringify({ ...totals, accountingStatus: 'unreconciled' }));
    return;
  }
  if (positionals.length === 1 && command === 'push') {
    if (!values.company || !values.records) throw new Error('Run npm run tally -- --help for push usage');
    const parsed = JSON.parse(await readFile(values.records, 'utf8'));
    const records = Array.isArray(parsed) ? parsed.map((record) => pushRecordSchema.parse(record)) : [];
    if (records.length === 0) throw new Error('The records file must contain a JSON array of at least one record');
    const tasks: PushTask[] = records;
    console.log(JSON.stringify(await tally.pushRecords(values.company, tasks), null, 2));
    return;
  }
  if (positionals.length !== 1 || command !== 'export' || !values.company ||
      !values.from || !values.to || !values.output?.toLowerCase().endsWith('.xlsx')) {
    throw new Error('Run npm run tally -- --help for usage');
  }

  const reference: unknown = values['native-totals']
    ? JSON.parse(await readFile(values['native-totals'], 'utf8'))
    : undefined;
  const extract = await tally.extract(values.company, { from: values.from, to: values.to }, values['receipt-type']);
  await writeWorkbook(extract, values.output, reference);
  console.log(reference === undefined ? 'Workbook saved. Receipt totals are unreconciled.' :
    'Workbook saved. Receipt totals match the supplied reference.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Extraction failed');
  process.exitCode = 1;
});
