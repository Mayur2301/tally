import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isPartsIndex, joinParts, maxParts, partFileName, partsFormat, splitIntoParts, uploadLimitBytes,
  type PartsIndex,
} from '../packages/types/src/parts.ts';

const row = (number: number, size = 40) => ({ VOUCHERNUMBER: String(number), NARRATION: 'x'.repeat(size) });
const decode = (parts: Uint8Array[]) => parts.map((part) => JSON.parse(new TextDecoder().decode(part)) as { data: unknown[] });

test('a large dataset is divided into parts that join back to exactly the same result', () => {
  const result = { company: 'Synthetic & Co', dataset: 'sales', period: { from: '2026-08-01', to: '2026-09-01' },
    data: Array.from({ length: 500 }, (_, number) => row(number)), accounting_status: 'unreconciled' };
  const { index, parts } = splitIntoParts(result, 4096);
  assert.ok(parts.length > 4, 'a small target must produce several parts');
  assert.equal(index.parts, parts.length);
  assert.deepEqual(index.bytes, parts.map((part) => part.byteLength));
  assert.ok(parts.every((part) => part.byteLength <= 4096 + 128), 'each part stays near the target');
  assert.ok(!('data' in index), 'rows live only in the parts');
  assert.equal(index.company, 'Synthetic & Co');
  assert.equal(isPartsIndex(index), true);
  const joined = joinParts(index, decode(parts));
  assert.deepEqual(joined, result);
  assert.deepEqual(Object.keys(joined), ['company', 'dataset', 'period', 'accounting_status', 'data']);
  // The index is what the connector uploads as the result, so it has to stay small however many rows there are.
  assert.ok(JSON.stringify(index).length < 2048);
});

test('a result that fits in one part and an empty result both produce a valid single part', () => {
  const small = splitIntoParts({ dataset: 'ledgers', data: [row(1), row(2)] });
  assert.equal(small.parts.length, 1);
  assert.deepEqual(decode(small.parts)[0]?.data, [row(1), row(2)]);
  const empty = splitIntoParts({ dataset: 'ledgers', data: [] });
  assert.equal(empty.parts.length, 1);
  assert.deepEqual(joinParts(empty.index, decode(empty.parts)), { dataset: 'ledgers', data: [] });
});

test('rows are never split across parts, so each part is complete JSON on its own', () => {
  const rows = [row(1, 3000), row(2, 3000), row(3, 3000)];
  const { parts } = splitIntoParts({ data: rows }, 4000);
  assert.deepEqual(decode(parts).map((part) => part.data.length), [1, 1, 1]);
  assert.deepEqual(decode(parts).flatMap((part) => part.data), rows);
});

test('a record larger than the upload limit and a result needing too many parts are refused', () => {
  assert.throws(() => splitIntoParts({ data: [{ NARRATION: 'x'.repeat(uploadLimitBytes) }] }), /larger than the cloud upload limit/u);
  assert.throws(() => splitIntoParts({ data: Array.from({ length: maxParts + 1 }, () => row(1, 400)) }, 300),
    /more than 64 uploads/u);
  assert.throws(() => splitIntoParts({ rows: [] }), /no rows/u);
});

test('an index is recognised only when it describes its parts exactly', () => {
  const index: PartsIndex = { format: partsFormat, version: 1, key: 'data', parts: 2, bytes: [100, 200] };
  assert.equal(isPartsIndex(index), true);
  assert.equal(isPartsIndex({ ...index, key: 'records' }), true);
  for (const wrong of [
    null, [], 'index', { ...index, format: 'other' }, { ...index, version: 2 }, { ...index, key: 'rows' },
    { ...index, parts: 3 }, { ...index, parts: 0, bytes: [] }, { ...index, parts: maxParts + 1, bytes: Array(maxParts + 1).fill(1) },
    { ...index, bytes: [100, 0] }, { ...index, bytes: [100, uploadLimitBytes + 1] }, { ...index, bytes: [100, 1.5] },
    // Ordinary results are never mistaken for an index.
    { company: 'Synthetic & Co', dataset: 'sales', data: [] },
  ]) assert.equal(isPartsIndex(wrong), false, JSON.stringify(wrong));
});

test('joining refuses an incomplete or invalid set of parts', () => {
  const index: PartsIndex = { format: partsFormat, version: 1, key: 'data', parts: 2, bytes: [20, 20] };
  assert.throws(() => joinParts(index, [{ data: [] }]), /missing/u);
  assert.throws(() => joinParts(index, [{ data: [] }, { rows: [] }]), /invalid/u);
  assert.throws(() => joinParts(index, [{ data: [] }, null]), /invalid/u);
  assert.deepEqual(joinParts({ ...index, key: 'records', company: 'A' }, [{ records: [1] }, { records: [2, 3] }]),
    { company: 'A', records: [1, 2, 3] });
});

test('part files are numbered in order for one attempt', () => {
  const lease = '8f6b0f0e-3f2a-4b86-9d84-0c3a5a2c1f10';
  assert.equal(partFileName(lease, 1), `${lease}.part-0001.json`);
  assert.equal(partFileName(lease, 64), `${lease}.part-0064.json`);
  const names = [12, 2, 1, 33].map((part) => partFileName(lease, part));
  assert.deepEqual([...names].sort(), [1, 2, 12, 33].map((part) => partFileName(lease, part)));
});
