import { useState } from 'react';
import type { ArchiveBatch, ArchivePage, ArchiveRecord, Connector } from '../contract.ts';

export default function ArchiveBrowser({ connector }: { connector: Connector }) {
  const [batches, setBatches] = useState<ArchivePage<ArchiveBatch>>();
  const [selected, setSelected] = useState<ArchiveBatch>();
  const [records, setRecords] = useState<ArchivePage<ArchiveRecord>>();
  const [detail, setDetail] = useState<ArchiveRecord>();
  const [search, setSearch] = useState('');
  const [activeSearch, setActiveSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : 'Unable to browse this archive.'); }
    finally { setBusy(false); }
  }

  async function showRecords(batch: ArchiveBatch, after: number, filter: string) {
    const page = await connector.archiveRecords({ snapshot: batch.id, after, search: filter });
    setSelected(batch);
    setRecords(page);
    setActiveSearch(filter);
    setDetail(undefined);
  }

  return <section className="archive-browser">
    <h2>Browse a local archive</h2>
    <p className="muted">Open a saved SQLite archive to inspect source records offline.</p>
    <button className="secondary" disabled={busy} onClick={() => void run(async () => {
      const page = await connector.openArchive();
      if (!page) return;
      setBatches(page);
      setSelected(undefined);
      setRecords(undefined);
      setDetail(undefined);
      setSearch('');
      setActiveSearch('');
    })}>Open archive</button>
    {error && <p role="alert">{error}</p>}
    {batches && <>
      <label>Snapshot<select value={selected && batches.data.some(({ id }) => id === selected.id) ? selected.id : ''}
        disabled={busy || !batches.data.length} onChange={(event) => {
          const batch = batches.data.find(({ id }) => id === Number(event.target.value));
          if (batch) void run(async () => { await showRecords(batch, 0, ''); setSearch(''); });
        }}>
        <option disabled value="">Choose a snapshot</option>
        {batches.data.map((batch) => <option key={batch.id} value={batch.id}>
          {batch.company} · {batch.collection} · {batch.period_from ? `${batch.period_from} to ${batch.period_to} · ` : ''}#{batch.id} · {batch.record_count} records{batch.current ? ' · current' : ''}
        </option>)}
      </select></label>
      {!batches.data.length && <p>No saved snapshots.</p>}
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => void run(async () => setBatches(await connector.archiveBatches(0)))}>First snapshots</button>
        {batches.next !== null && <button className="secondary" disabled={busy} onClick={() => void run(async () => setBatches(await connector.archiveBatches(batches.next!)))}>Next snapshots</button>}</div>
    </>}
    {selected && records && <>
      <form onSubmit={(event) => {
        event.preventDefault();
        void run(() => showRecords(selected, 0, search.trim()));
      }}>
        <label>Search source records<input maxLength={256} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <button className="secondary" disabled={busy}>Search snapshot #{selected.id}</button>
      </form>
      <ul>{records.data.map((record) => <li key={record.ordinal}>
        <button className="secondary" onClick={() => setDetail(record)}>Record {record.ordinal}</button>
        {record.sourceGuid && <span> {record.sourceGuid}</span>}
      </li>)}</ul>
      {!records.data.length && <p>No matching records.</p>}
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => void run(() => showRecords(selected, 0, activeSearch))}>First records</button>
        {records.next !== null && <button className="secondary" disabled={busy}
          onClick={() => void run(() => showRecords(selected, records.next!, activeSearch))}>Next records</button>}</div>
      {detail && <pre aria-label={'Source record ' + detail.ordinal}>{JSON.stringify(detail.record, null, 2)}</pre>}
    </>}
  </section>;
}
