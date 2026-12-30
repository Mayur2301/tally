// A JSON result larger than one cloud upload is stored as numbered parts plus a small index that replaces the result.
// The connector writes them, the cloud API checks and stores them, and the workspace joins them back into one result.

export const partsFormat = 'tally-workspace-parts';
/** The largest body the cloud API and its private storage accept in one upload. */
export const uploadLimitBytes = 8 * 1024 * 1024;
/** Parts stay well under the limit so that each upload finishes quickly on a slow connection. */
export const partTargetBytes = 4 * 1024 * 1024;
export const maxParts = 64;

/**
 * The rows a part carries: `data` for datasets, `records` for a voucher snapshot (one day per part), and `snapshot`
 * for any other source snapshot, where a part is just an opaque slice of bytes with no shape of its own - the whole
 * snapshot (its records and its raw xml alike) is only valid once every part is concatenated back in order.
 */
export type PartsKey = 'data' | 'records' | 'snapshot';
export type PartsIndex = Record<string, unknown> & {
  format: typeof partsFormat;
  version: 1;
  key: PartsKey;
  parts: number;
  /** The byte length of each part, in order, so a reader can tell that every part arrived intact. */
  bytes: number[];
};

const bookkeeping = new Set(['format', 'version', 'key', 'parts', 'bytes']);
const encoder = new TextEncoder();

export function isPartsIndex(value: unknown): value is PartsIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { format, version, key, parts, bytes } = value as Record<string, unknown>;
  return format === partsFormat && version === 1 && (key === 'data' || key === 'records' || key === 'snapshot') &&
    Number.isInteger(parts) && (parts as number) >= 1 && (parts as number) <= maxParts &&
    Array.isArray(bytes) && bytes.length === parts &&
    bytes.every((size) => Number.isInteger(size) && size > 0 && size <= uploadLimitBytes);
}

/** The part file name for one attempt (lease) of a job. Parts are numbered from 1. */
export function partFileName(lease: string, part: number) {
  return `${lease}.part-${String(part).padStart(4, '0')}.json`;
}

function concat(pieces: Uint8Array[]) {
  const joined = new Uint8Array(pieces.reduce((total, piece) => total + piece.byteLength, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.byteLength;
  }
  return joined;
}

/**
 * Splits an arbitrary byte buffer into ordered, opaque slices of about `target` bytes each - unlike `splitIntoParts`,
 * this does not need the buffer to be a JSON array of rows, so it fits any snapshot regardless of its shape. Use
 * `joinBytes` to put the exact original bytes back together before parsing them.
 */
export function splitBytes(bytes: Uint8Array, target = partTargetBytes): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += target) parts.push(bytes.subarray(offset, offset + target));
  if (!parts.length) parts.push(bytes);
  if (parts.length > maxParts) throw new Error(`This result needs more than ${maxParts} uploads.`);
  return parts;
}

/** Puts the ordered, opaque parts `splitBytes` produced back into the exact original bytes. */
export function joinBytes(parts: Uint8Array[]): Uint8Array {
  return concat(parts);
}

/**
 * Splits the rows of a dataset result into parts of about `target` bytes, each `{ "data": [...] }`, and returns the
 * index that is uploaded in place of the result. Rows keep their order and are serialised once.
 */
export function splitIntoParts(result: Record<string, unknown>, target = partTargetBytes) {
  const rows = result.data;
  if (!Array.isArray(rows)) throw new Error('This result has no rows to divide into parts');
  const open = encoder.encode('{"data":[');
  const close = encoder.encode(']}');
  const comma = encoder.encode(',');
  const parts: Uint8Array[] = [];
  let pieces: Uint8Array[] = [];
  let size = 0;
  const finish = () => {
    parts.push(concat([open, ...pieces, close]));
    pieces = [];
    size = 0;
  };
  for (const row of rows) {
    const bytes = encoder.encode(JSON.stringify(row) ?? 'null');
    if (open.byteLength + bytes.byteLength + close.byteLength > uploadLimitBytes) {
      throw new Error('One record is larger than the cloud upload limit');
    }
    if (pieces.length && open.byteLength + size + comma.byteLength + bytes.byteLength + close.byteLength > target) finish();
    if (pieces.length) {
      pieces.push(comma);
      size += comma.byteLength;
    }
    pieces.push(bytes);
    size += bytes.byteLength;
  }
  if (pieces.length || !parts.length) finish();
  if (parts.length > maxParts) {
    throw new Error(`This result needs more than ${maxParts} uploads. Choose a shorter period.`);
  }
  const index: PartsIndex = {
    ...Object.fromEntries(Object.entries(result).filter(([name]) => name !== 'data')),
    format: partsFormat, version: 1, key: 'data', parts: parts.length, bytes: parts.map((part) => part.byteLength),
  };
  return { index, parts };
}

/** Joins an index and its parts, given in order, back into the result they were divided from. */
export function joinParts(index: PartsIndex, parts: unknown[]): Record<string, unknown> {
  if (parts.length !== index.parts) throw new Error('Some parts of this result are missing');
  const rows = parts.flatMap((part) => {
    const values = part && typeof part === 'object' ? (part as Record<string, unknown>)[index.key] : undefined;
    if (!Array.isArray(values)) throw new Error('A part of this result is invalid');
    return values;
  });
  return { ...Object.fromEntries(Object.entries(index).filter(([name]) => !bookkeeping.has(name))), [index.key]: rows };
}
