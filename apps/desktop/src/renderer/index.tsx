import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Connector, ConnectorState, Settings } from '../contract.ts';
import { sourceCollections, type SourceCollection } from '../../../../packages/types/src/index.ts';
import ArchiveBrowser from './ArchiveBrowser.tsx';
import './style.css';

declare global { interface Window { connector: Connector } }
const connector = window.connector;

function App() {
  const [state, setState] = useState<ConnectorState>();
  const [settings, setSettings] = useState<Settings>();
  const [companies, setCompanies] = useState<string[]>([]);
  const [exportCompany, setExportCompany] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [collection, setCollection] = useState<SourceCollection>('ledgers');
  useEffect(() => {
    void connector.state().then((data) => {
      setState(data); setSettings(data.settings); setSelected(data.authorisedCompanies);
    }).catch(() => setMessage('Connector unavailable'));
    const timer = setInterval(() => void connector.state().then(setState).catch(() => undefined), 5000);
    return () => clearInterval(timer);
  }, []);
  async function run(action: () => Promise<unknown>, success = '') {
    setBusy(true); setMessage('');
    try { await action(); setState(await connector.state()); setMessage(success); }
    catch (error) { setMessage(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /u, '') : 'Request failed'); }
    finally { setBusy(false); }
  }
  if (!settings) return <main><p role="status">{message || 'Loading connector...'}</p></main>;
  const syntheticExport = state?.settings.host === '127.0.0.1' && state.settings.port === 19000 &&
    exportCompany === 'Synthetic & Co';
  return <main>
    <header><div className="icon">T</div><div><h1>Tally Connector</h1><p>Windows desktop connection</p></div><span className="badge">{state?.cloud}</span></header>
    <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
      const updated = await connector.settings(settings); setCompanies([]); setExportCompany(''); setSelected(updated.authorisedCompanies);
    }, 'Settings saved'); }}>
      <fieldset disabled={busy}>
        <legend>Connection</legend>
        <label>Cloud API origin<input type="url" placeholder="https://api.example.com" value={settings.api}
          onChange={(e) => setSettings({ ...settings, api: e.target.value })} /></label>
        <div className="row">
          <label>Tally host<input required value={settings.host} onChange={(e) => setSettings({ ...settings, host: e.target.value })} /></label>
          <label>Port<input type="number" min="1" max="65535" value={settings.port} onChange={(e) => setSettings({ ...settings, port: e.target.valueAsNumber })} /></label>
          <label>Poll interval (seconds)<input type="number" min="30" max="600" value={settings.pollSeconds} onChange={(e) => setSettings({ ...settings, pollSeconds: e.target.valueAsNumber })} /></label>
        </div>
        <label className="check"><input type="checkbox" checked={settings.startWithWindows}
          onChange={(e) => setSettings({ ...settings, startWithWindows: e.target.checked })} /> Start with Windows</label>
        <button>Save settings</button>
      </fieldset>
    </form>
    <section><h2>Cloud device</h2>
      {state?.deviceId ? <>
        <p className="muted">Device {state.deviceId}</p>
        <div className="actions"><button disabled={busy} onClick={() => void run(() => connector.sync())}>Synchronise</button>
          <button className="secondary" disabled={busy} onClick={() => void run(() => connector.logout())}>Revoke this device</button></div>
      </> : <form className="actions" onSubmit={(e) => { e.preventDefault(); void run(async () => { await connector.pair(code); setCode(''); }); }}>
        <input aria-label="Activation code" placeholder="Paste activation code" type="password" required value={code} onChange={(e) => setCode(e.target.value)} />
        <button disabled={busy}>Pair device</button>
      </form>}
    </section>
    <section><h2>Tally companies</h2>
      <p className="muted">Working with more than one company? This connector can only see companies that are currently open in Tally.
        In Tally, go to F1 (Help) → Settings → Startup, turn on "Load companies on startup", and select every company you want.
        They will then open together automatically each time Tally starts, so you never have to load them manually.</p>
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => void run(async () => {
        const names = await connector.discover(); setCompanies(names); setSelected((current) => current.filter((name) => names.includes(name)));
        setMessage(names.length ? '' : 'Tally is reachable. Open a company to continue.');
      })}>Test &amp; discover</button>
      {state?.deviceId && <button disabled={busy || !companies.length} onClick={() => void run(() => connector.authorise(selected), 'Authorisation updated')}>Authorise selected</button>}</div>
      {companies.map((company, index) => <label className="check" key={company + index}><input type="checkbox" checked={selected.includes(company)}
        onChange={(e) => setSelected(e.target.checked ? [...selected, company] : selected.filter((name) => name !== company))} /> {company}</label>)}
    </section>
    <section><h2>Local receipt workbook</h2><form onSubmit={(e) => {
      e.preventDefault(); const data = new FormData(e.currentTarget);
      void run(async () => { if (await connector.export({
        company: String(data.get('company')), from: String(data.get('from')), to: String(data.get('to')), voucherType: String(data.get('type')),
      })) setMessage('Workbook saved');
      });
    }}>
      <label>Company<select name="company" required value={exportCompany} onChange={(event) => setExportCompany(event.target.value)}><option value="">Select a discovered company</option>{companies.map((company, index) => <option key={company + index}>{company}</option>)}</select></label>
      {syntheticExport && <p className="muted">The synthetic server accepts April 1 through April 30, 2026.</p>}
      <div className="row" key={syntheticExport ? 'synthetic' : 'live'}>
        <label>From<input required type="date" name="from" defaultValue={syntheticExport ? '2026-04-01' : undefined}
          min={syntheticExport ? '2026-04-01' : undefined} max={syntheticExport ? '2026-04-01' : undefined} /></label>
        <label>To<input required type="date" name="to" defaultValue={syntheticExport ? '2026-04-30' : undefined}
          min={syntheticExport ? '2026-04-30' : undefined} max={syntheticExport ? '2026-04-30' : undefined} /></label>
        <label>Voucher type<input required name="type" defaultValue="Receipt" /></label>
      </div>
      <button disabled={busy || !companies.length}>Save Excel workbook</button>
    </form></section>
    <section><h2>Local source archive</h2>
      <p className="muted">Save raw Tally data to a local SQLite file. Choose the same file to resume.</p>
      <form onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void run(() => connector.archive({ company: String(data.get('company')), collection,
          period: collection === 'vouchers' ? { from: String(data.get('from')), to: String(data.get('to')) } : undefined,
          refresh: data.has('refresh'),
        }));
      }}>
        <fieldset disabled={busy}><legend>Source</legend>
          <label>Company<select name="company" required defaultValue=""><option value="">Select a discovered company</option>
            {companies.map((company, index) => <option key={company + index}>{company}</option>)}</select></label>
          <label>Collection<select value={collection} onChange={(event) => setCollection(event.target.value as SourceCollection)}>
            {Object.keys(sourceCollections).map((key) => <option key={key} value={key}>{key.replaceAll('-', ' ')}</option>)}</select></label>
          {collection === 'vouchers' && <div className="row"><label>From<input type="date" name="from" required /></label>
            <label>To<input type="date" name="to" required /></label></div>}
          <label className="check"><input type="checkbox" name="refresh" /> Fetch again to capture changes</label>
          <button disabled={!companies.length}>Save source archive</button>
        </fieldset>
      </form>
    </section>
    <ArchiveBrowser connector={connector} />
    <p role="status">{busy ? 'Working...' : message}</p>
    <section><h2>Recent activity</h2>{state?.activity.length ? <ul>{state.activity.map((line, index) => <li key={index}>{line}</li>)}</ul> : <p className="muted">No activity yet.</p>}</section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
