import type { TallyClient } from '../../../../packages/tally-engine/src/index.ts';
import { sourceCollections, type Dataset, type DateRange, type SourceCollection } from '../../../../packages/types/src/index.ts';
import { partsFormat, splitBytes, splitIntoParts, uploadLimitBytes, type PartsIndex } from '../../../../packages/types/src/parts.ts';

/** A job failure that would repeat on every attempt, so the service is told not to offer the job again. */
export class PermanentError extends Error {}

/** Sends one numbered part of a result that does not fit in a single upload. Parts are numbered from 1. */
export type UploadPart = (bytes: Uint8Array, part: number) => Promise<unknown>;

export type JsonJob = {
  company: string;
  parameters: {
    period?: DateRange; voucher_type?: string; ledger?: string; collection?: SourceCollection;
    dataset?: Dataset | 'source-snapshot';
  };
};

/**
 * Uploads each day of a voucher range as its own part as soon as Tally returns it, so only one day is held in memory,
 * and returns the index that completes the snapshot.
 */
async function voucherDays(job: JsonJob, period: DateRange, tally: TallyClient, uploadPart: UploadPart) {
  const days: { period: unknown; sha256: string; records: number }[] = [];
  const bytes: number[] = [];
  let extractedAt = '';
  for await (const snapshot of tally.voucherSnapshots(job.company, period)) {
    const part = Buffer.from(JSON.stringify(snapshot));
    if (part.byteLength > uploadLimitBytes) {
      throw new PermanentError(`Vouchers for ${snapshot.period?.from} are larger than the cloud upload limit`);
    }
    await uploadPart(part, days.length + 1);
    days.push({ period: snapshot.period, sha256: snapshot.sha256, records: snapshot.records.length });
    bytes.push(part.byteLength);
    extractedAt ||= snapshot.extractedAt;
  }
  const index: PartsIndex = {
    format: partsFormat, version: 1, key: 'records', parts: days.length, bytes,
    company: job.company, collection: 'vouchers', period, sourceType: sourceCollections.vouchers,
    extractedAt, mappingVersion: 1, accountingStatus: 'unreconciled', days,
  };
  return { bytes: Buffer.from(JSON.stringify(index)), parts: days.length };
}

/**
 * Reads the JSON result of a dataset or source snapshot job from Tally. A result that fits one upload is returned as it
 * is. Rows that do not fit are sent as numbered parts of about 4 MiB through `uploadPart`, and the small index that
 * replaces the result is returned along with the number of parts, to be uploaded last. Returns nothing for a job that
 * is not a dataset or snapshot.
 */
export async function readJson(job: JsonJob, tally: TallyClient, uploadPart: UploadPart) {
  const { collection, dataset, period, voucher_type, ledger } = job.parameters;
  if (dataset === 'source-snapshot') {
    if (!collection) throw new PermanentError('The snapshot job is missing its source collection');
    if (collection === 'vouchers' && period && period.from !== period.to) return voucherDays(job, period, tally, uploadPart);
    const bytes = Buffer.from(JSON.stringify(await tally.sourceSnapshot(job.company, collection, period)));
    if (bytes.byteLength <= uploadLimitBytes) return { bytes, parts: 0 };
    // A large master collection (thousands of ledgers or stock items) does not fit one upload. Its records and raw
    // xml are already fully captured and verified against Tally; only moving them to the cloud needs splitting, so
    // this slices the already-read bytes into opaque, numbered parts instead of asking Tally for less and risking a
    // narrower, less complete capture.
    let divided: Uint8Array[];
    try {
      divided = splitBytes(bytes);
    } catch (failure) {
      throw new PermanentError(failure instanceof Error ? failure.message : 'The result could not be divided');
    }
    for (const [offset, part] of divided.entries()) await uploadPart(part, offset + 1);
    const index: PartsIndex = { format: partsFormat, version: 1, key: 'snapshot', parts: divided.length, bytes: divided.map((part) => part.byteLength) };
    return { bytes: Buffer.from(JSON.stringify(index)), parts: divided.length };
  }
  if (!dataset) return undefined;
  const data = await tally.dataset(job.company, dataset, period, voucher_type, ledger);
  const bytes = Buffer.from(JSON.stringify(data));
  // A native report is one XML tree and cannot be divided.
  if (bytes.byteLength <= uploadLimitBytes || !Array.isArray(data.data) || ('layout' in data && data.layout === 'native-xml-tree')) {
    return { bytes, parts: 0 };
  }
  let divided: ReturnType<typeof splitIntoParts>;
  try {
    divided = splitIntoParts(data);
  } catch (failure) {
    throw new PermanentError(failure instanceof Error ? failure.message : 'The result could not be divided');
  }
  for (const [offset, part] of divided.parts.entries()) await uploadPart(part, offset + 1);
  return { bytes: Buffer.from(JSON.stringify(divided.index)), parts: divided.parts.length };
}
