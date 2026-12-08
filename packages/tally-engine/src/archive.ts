import { DatabaseSync } from 'node:sqlite';
import { hostname } from 'node:os';
import { periodSchema } from '../../validation/src/index.ts';
import { type DateRange, type SourceCollection } from '../../types/src/index.ts';
import type { TallyClient } from './index.ts';

const day = 86_400_000;
const iso = (date: number) => new Date(date).toISOString().slice(0, 10);

export function archiveStatus(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT h.connection, h.company, h.collection, COUNT(*) AS batches, SUM(s.record_count) AS source_records,
      MIN(NULLIF(h.period_from,'')) AS earliest_batch_start, MAX(NULLIF(h.period_to,'')) AS latest_batch_end
      FROM source_heads h JOIN source_snapshots s ON s.id=h.snapshot_id
      GROUP BY h.connection, h.company, h.collection ORDER BY h.connection, h.company, h.collection`).all();
  } finally {
    db.close();
  }
}

export async function archiveSource(options: {
  client: Pick<TallyClient, 'sourceSnapshot'>;
  file: string;
  connection: string;
  company: string;
  collection: SourceCollection;
  dates?: DateRange;
  batchDays: number;
  refresh: boolean;
}) {
  const { client, file, connection, company, collection, dates, batchDays, refresh } = options;
  if (!Number.isSafeInteger(batchDays) || batchDays < 1) throw new Error('Batch days must be a positive integer');
  const period = collection === 'vouchers' ? periodSchema.parse(dates) : undefined;
  if (!period && dates) throw new Error('Only voucher archives accept a date range');
  const source = hostname() + '/' + connection;
  const db = new DatabaseSync(file, { timeout: 5000 });
  const totals = { fetched: 0, reused: 0, records: 0 };
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS source_snapshots (
        id INTEGER PRIMARY KEY, connection TEXT NOT NULL, company TEXT NOT NULL, collection TEXT NOT NULL,
        period_from TEXT NOT NULL, period_to TEXT NOT NULL, source_type TEXT NOT NULL, sha256 TEXT NOT NULL,
        extracted_at TEXT NOT NULL, mapping_version INTEGER NOT NULL, record_count INTEGER NOT NULL,
        source_xml TEXT NOT NULL, UNIQUE (connection, company, collection, period_from, period_to, sha256)
      );
      CREATE TABLE IF NOT EXISTS source_records (
        snapshot_id INTEGER NOT NULL REFERENCES source_snapshots(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, source_json TEXT NOT NULL CHECK (json_valid(source_json)),
        PRIMARY KEY(snapshot_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS source_splits (
        connection TEXT NOT NULL, company TEXT NOT NULL, collection TEXT NOT NULL, period_from TEXT NOT NULL,
        period_to TEXT NOT NULL, PRIMARY KEY (connection, company, collection, period_from, period_to)
      );
      CREATE TABLE IF NOT EXISTS source_heads (
        connection TEXT NOT NULL, company TEXT NOT NULL, collection TEXT NOT NULL, period_from TEXT NOT NULL,
        period_to TEXT NOT NULL, snapshot_id INTEGER NOT NULL REFERENCES source_snapshots(id),
        PRIMARY KEY (connection, company, collection, period_from, period_to)
      );
    `);
    const existing = db.prepare(`SELECT s.record_count FROM source_heads h JOIN source_snapshots s ON s.id=h.snapshot_id
      WHERE h.connection=? AND h.company=? AND h.collection=? AND h.period_from=? AND h.period_to=?`);
    const snapshot = db.prepare(`INSERT INTO source_snapshots (connection,company,collection,period_from,period_to,source_type,sha256,
      extracted_at,mapping_version,record_count,source_xml) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (connection,company,collection,period_from,period_to,sha256) DO NOTHING RETURNING id`);
    const record = db.prepare('INSERT INTO source_records (snapshot_id,ordinal,source_json) VALUES (?,?,?)');
    const byHash = db.prepare('SELECT id FROM source_snapshots WHERE connection=? AND company=? AND collection=? AND period_from=? AND period_to=? AND sha256=?');
    const setHead = db.prepare(`INSERT INTO source_heads VALUES (?,?,?,?,?,?)
      ON CONFLICT (connection,company,collection,period_from,period_to) DO UPDATE SET snapshot_id=excluded.snapshot_id`);
    const splitExists = db.prepare('SELECT 1 FROM source_splits WHERE connection=? AND company=? AND collection=? AND period_from=? AND period_to=?');
    const putSplit = db.prepare('INSERT OR IGNORE INTO source_splits VALUES (?,?,?,?,?)');

    async function capture(range?: DateRange): Promise<void> {
      const from = range?.from ?? '';
      const to = range?.to ?? '';
      const scope = [source, company, collection, from, to] as const;
      const previous = !refresh && existing.get(...scope);
      if (previous) {
        totals.reused++;
        totals.records += Number(previous.record_count);
        return;
      }
      async function split() {
        const midpoint = Math.floor((Date.parse(from) + Date.parse(to)) / (2 * day)) * day;
        await capture({ from, to: iso(midpoint) });
        await capture({ from: iso(midpoint + day), to });
      }
      if (range && from !== to && splitExists.get(...scope)) {
        await split();
        return;
      }
      let data: Awaited<ReturnType<TallyClient['sourceSnapshot']>>;
      try {
        data = await client.sourceSnapshot(company, collection, range);
      } catch (error) {
        if (!range || from === to || !(error instanceof Error) || !/exceeds 16 MiB|timeout/iu.test(error.message)) throw error;
        putSplit.run(...scope);
        await split();
        return;
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const inserted = snapshot.get(...scope, data.sourceType, data.sha256,
          data.extractedAt, data.mappingVersion, data.records.length, data.xml);
        if (inserted) data.records.forEach((row, index) => record.run(inserted.id!, index + 1, JSON.stringify(row)));
        const id = inserted?.id ?? byHash.get(...scope, data.sha256)?.id;
        if (typeof id !== 'number' && typeof id !== 'bigint') throw new Error('Archive snapshot ID missing');
        setHead.run(...scope, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      totals.fetched++;
      totals.records += data.records.length;
    }

    if (!period) await capture();
    else {
      const last = Date.parse(period.to);
      for (let first = Date.parse(period.from); first <= last;) {
        const end = Math.min(last, first + (batchDays - 1) * day);
        await capture({ from: iso(first), to: iso(end) });
        first = end + day;
      }
    }
    return totals;
  } finally {
    db.close();
  }
}
