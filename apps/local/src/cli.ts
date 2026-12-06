import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { TallyClient } from '../../../packages/tally-engine/src/index.ts';
import { writeWorkbook } from '../../../packages/report-engine/src/index.ts';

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
      help: { type: 'boolean' },
    },
  });

  const [command] = positionals;
  if (values.help) {
    console.log('companies [--host HOST] [--port PORT]\n' +
      'export --company NAME --from YYYY-MM-DD --to YYYY-MM-DD --output FILE.xlsx ' +
      '[--receipt-type NAME] [--native-totals FILE.json] [--host HOST] [--port PORT]');
    return;
  }
  const tally = new TallyClient(values.host, Number(values.port));
  if (positionals.length === 1 && command === 'companies') {
    console.log(JSON.stringify(await tally.companies(), null, 2));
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
