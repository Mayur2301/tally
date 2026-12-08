import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { createHash } from 'node:crypto';

function positive(value: number, label: string, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${label} must be an integer of at least ${minimum}`);
  return value;
}

function pageSize(limit: number) {
  if (positive(limit, 'Page size') > 200) throw new Error('Page size must be at most 200');
  return limit;
}

function read<T>(file: string, callback: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    return callback(db);
  } finally {
    db.close();
  }
}

function snapshot(db: DatabaseSync, id: number) {
  const item = db.prepare(`SELECT id, connection, company, collection, period_from, period_to, source_type,
    sha256, extracted_at, mapping_version, record_count FROM source_snapshots WHERE id=?`).get(positive(id, 'Snapshot ID'));
  if (!item) throw new Error('Snapshot ID is absent from this archive');
  return item;
}

export function archiveBatches(file: string, options: { after?: number; limit?: number; company?: string; collection?: string } = {}) {
  const { after = 0, limit = 50, company, collection } = options;
  return read(file, (db) => {
    const rows = db.prepare(`SELECT s.id, s.connection, s.company, s.collection, s.period_from, s.period_to, s.extracted_at,
      s.record_count, s.sha256, EXISTS(SELECT 1 FROM source_heads h WHERE h.snapshot_id=s.id
        AND h.connection=s.connection AND h.company=s.company AND h.collection=s.collection
        AND h.period_from=s.period_from AND h.period_to=s.period_to) AS current
      FROM source_snapshots s WHERE s.id>? AND (? IS NULL OR s.company=?) AND (? IS NULL OR s.collection=?)
      ORDER BY s.id LIMIT ?`).all(positive(after, 'Cursor', 0), company ?? null, company ?? null,
      collection ?? null, collection ?? null, pageSize(limit) + 1);
    const data = rows.slice(0, limit);
    return { data, next: rows.length > limit ? Number(data.at(-1)?.id) : null };
  });
}

const guid = `CASE json_type(source_json,'$.GUID')
    WHEN 'text' THEN nullif(trim(json_extract(source_json,'$.GUID')), '')
    WHEN 'object' THEN CASE json_type(source_json,'$.GUID."#text"')
      WHEN 'text' THEN nullif(trim(json_extract(source_json,'$.GUID."#text"')), '') END
  END`;

export function archiveRecords(file: string, id: number, options: { after?: number; limit?: number; search?: string } = {}) {
  const { after = 0, limit = 50, search = '' } = options;
  if (search.length > 256) throw new Error('Search text must be at most 256 characters');
  return read(file, (db) => {
    const batch = snapshot(db, id);
    const rows = db.prepare(`SELECT ordinal, ${guid} AS source_guid, source_json
      FROM source_records WHERE snapshot_id=? AND ordinal>? AND (?='' OR instr(lower(source_json),lower(?))>0)
      ORDER BY ordinal LIMIT ?`).all(id, positive(after, 'Cursor', 0), search, search, pageSize(limit) + 1);
    const data = rows.slice(0, limit).map(({ ordinal, source_guid, source_json }) => ({
      ordinal: Number(ordinal), sourceGuid: source_guid, record: JSON.parse(String(source_json)) as unknown,
    }));
    return { snapshot: batch, data, next: rows.length > limit ? data.at(-1)!.ordinal : null };
  });
}

type Identity = { count: number; hash: string };
export function compareArchiveBatches(file: string, before: number, after: number) {
  return read(file, (db) => {
    const left = snapshot(db, before);
    const right = snapshot(db, after);
    const scope = ['connection', 'company', 'collection', 'period_from', 'period_to', 'source_type', 'mapping_version'];
    if (scope.some((key) => left[key] !== right[key])) throw new Error('Compare snapshots from the same connection, company, collection, period and mapping version');
    const statement = db.prepare(`SELECT ${guid} AS identity, source_json FROM source_records WHERE snapshot_id=?`);
    function identities(id: number) {
      const found = new Map<string, Identity>();
      let withoutIdentity = 0;
      for (const row of statement.iterate(id) as Iterable<Record<string, SQLOutputValue>>) {
        if (typeof row.identity !== 'string') {
          withoutIdentity++;
          continue;
        }
        const previous = found.get(row.identity);
        if (previous) previous.count++;
        else found.set(row.identity, { count: 1, hash: createHash('sha256').update(String(row.source_json)).digest('hex') });
      }
      return { found, withoutIdentity };
    }
    const earlier = identities(before);
    const later = identities(after);
    const changes = { added: 0, changed: 0, unchanged: 0, missingFromLaterSnapshot: 0, ambiguous: 0 };
    for (const identity of new Set([...earlier.found.keys(), ...later.found.keys()])) {
      const oldRecord = earlier.found.get(identity);
      const newRecord = later.found.get(identity);
      if ((oldRecord?.count ?? 0) > 1 || (newRecord?.count ?? 0) > 1) changes.ambiguous++;
      else if (!oldRecord) changes.added++;
      else if (!newRecord) changes.missingFromLaterSnapshot++;
      else if (oldRecord.hash === newRecord.hash) changes.unchanged++;
      else changes.changed++;
    }
    return { before, after, ...changes, unidentifiedBefore: earlier.withoutIdentity, unidentifiedAfter: later.withoutIdentity };
  });
}
