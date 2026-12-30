import { createClient } from '@supabase/supabase-js';
import type { Session } from '@supabase/supabase-js';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowDownToLine, ArrowRight, Bell, Building2, ChevronRight, Database, Eye, EyeOff, FileBarChart, FileSpreadsheet, KeyRound, LayoutDashboard, ListTree, LogOut, Menu, Monitor, Moon, RefreshCw, Search, Send, Settings2, Sun, Users, Wallet, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { additionalNativeReportIds, additionalNativeReports, voucherDetailReportIds, voucherDetailReports } from '../../../packages/types/src/index.ts';
import { isPartsIndex, joinBytes, joinParts, type PartsIndex } from '../../../packages/types/src/parts.ts';
import './styles.css';

const url = import.meta.env.VITE_SUPABASE_URL;
const anon = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const apiOrigin = import.meta.env.VITE_API_ORIGIN;
const configuredConnectorUrl: string | undefined = import.meta.env.VITE_CONNECTOR_DOWNLOAD_URL;
const pilotMode = import.meta.env.VITE_PILOT_MODE === 'true';
const workspaceConnectorDownload = import.meta.env.VITE_WORKSPACE_CONNECTOR_DOWNLOAD === 'true';
const auth = url && anon ? createClient(url, anon).auth : null;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const JobStatusChart = lazy(() => import('./JobStatusChart.tsx'));
const SyncedReceipts = lazy(() => import('./SyncedReceipts.tsx'));
const ReportResult = lazy(() => import('./ReportResult.tsx'));
const AdvancedExport = lazy(() => import('./AdvancedExport.tsx'));
const ReceiptEntry = lazy(() => import('./ReceiptEntry.tsx'));
const CloudSnapshots = lazy(() => import('./CloudSnapshots.tsx'));
const CompanyWhiteboard = lazy(() => import('./CompanyWhiteboard.tsx'));
import CustomerLedgers from './CustomerLedgers.tsx';
const PlatformWorkspaces = lazy(() => import('./PlatformWorkspaces.tsx'));
const PushRecords = lazy(() => import('./PushRecords.tsx'));
import type { DraftRecord } from './PushRecords.tsx';
const nav = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'devices', label: 'Connected devices', icon: Monitor },
  { id: 'companies', label: 'Tally companies', icon: Building2 },
  { id: 'sync', label: 'Tally sync', icon: RefreshCw },
  { id: 'data', label: 'Synced data', icon: Database },
  { id: 'push-records', label: 'Push records', icon: Send },
  { id: 'whiteboard', label: 'Company whiteboard', icon: ListTree },
  { id: 'entry', label: 'Receipt entry', icon: FileSpreadsheet },
  { id: 'reports', label: 'Tally reports', icon: FileBarChart },
  { id: 'inventory', label: 'Stock & orders', icon: ListTree },
  { id: 'exports', label: 'Receipt workbooks', icon: FileSpreadsheet },
  { id: 'advanced-export', label: 'Advanced export', icon: ArrowDownToLine },
  { id: 'history', label: 'Export history', icon: ArrowDownToLine },
  { id: 'schedules', label: 'Scheduled reports', icon: Activity },
  { id: 'keys', label: 'API keys', icon: KeyRound },
  { id: 'team', label: 'Team', icon: Users },
  { id: 'billing', label: 'Subscription', icon: Wallet },
  { id: 'activity', label: 'Activity & support', icon: Bell },
  { id: 'settings', label: 'Settings', icon: Settings2 },
  { id: 'admin', label: 'Platform administration', icon: Settings2 },
] as const;
type Page = typeof nav[number]['id'];
const navigationGroups: { label: string; pages: Page[] }[] = [
  { label: 'Workspace', pages: ['overview'] },
  { label: 'Tally integration', pages: ['devices', 'companies', 'sync'] },
  { label: 'Data', pages: ['data', 'push-records', 'whiteboard', 'entry'] },
  { label: 'Reports & exports', pages: ['reports', 'inventory', 'exports', 'advanced-export', 'history', 'schedules'] },
  { label: 'Management', pages: ['keys', 'team', 'billing', 'activity', 'settings', 'admin'] },
];
const dataOptions = [
  ['ledgers','Ledgers'], ['ledger-groups','Ledger groups'], ['vouchers','Day Book'], ['sales','Sales'],
  ['purchases','Purchases'], ['receipts','Receipts'], ['payments','Payments'], ['contra','Contra'],
  ['journals','Journals'], ['debit-notes','Debit notes'], ['credit-notes','Credit notes'], ['inventory','Stock items'],
  ['stock-groups','Stock groups'], ['cost-centres','Cost centres'], ['receivables','Outstanding receivables'],
  ['payables','Outstanding payables'], ['trial-balance','Trial balance'], ['profit-loss','Profit and loss'], ['balance-sheet','Balance sheet'],
  ['inventory-movements','Inventory movements'], ['bill-allocations','Bill-wise vouchers'],
  ['bank-transactions','Bank ledger vouchers'], ['gst-transactions','GST ledger vouchers'],
] as const;
const inventoryReports = [
  ['stock-summary', 'Stock Summary'], ['stock-movement-detail', 'Stock movements'],
  ['sales-orders-report', 'Sales orders'], ['purchase-orders-report', 'Purchase orders'],
  ['stock-journal-register', 'Stock Journal Register'], ['physical-stock-register', 'Physical Stock Register'],
  ['delivery-note-register', 'Delivery Note Register'], ['receipt-note-register', 'Receipt Note Register'],
] as const;
type Organisation = { role: string; organisations: { id: string; name: string } };
type Company = { id: string; name: string; device_id: string; write_enabled?: boolean };
type Job = { id: string; company_id: string; status: string; created_at: string; attempts: number; output_format?: string; dataset?: string;
  collection?: import('../../../packages/types/src/index.ts').SourceCollection; period?: { from: string; to: string } | null;
  message?: string | null };
const maxSnapshotDays = 31;
const tallySourceStatus = {
  reachable: 'Tally XML reachable', 'no-company': 'Tally reachable, no company open',
  unreachable: 'Tally unreachable', 'invalid-response': 'Tally XML response invalid',
};
type Device = { id: string; name: string; last_seen_at: string | null; revoked_at: string | null;
  tally_status?: keyof typeof tallySourceStatus | null; tally_checked_at?: string | null; connector_version?: string | null };
type ApiKey = { id: string; label: string; scopes: string[]; expires_at: string; revoked_at: string | null };
type Plan = { id: string; company_limit: number; device_limit: number; monthly_exports: number; api_access: boolean; monthly_price_minor: number; currency: string };
type Member = { user_id: string; role: string };
type Ticket = { id: string; subject: string; status: string; description?: string; created_at: string };
type List<T> = { data: T[] };
const reportFields = ['date', 'voucherNumber', 'voucherType', 'ledger', 'signed', 'debit', 'credit'] as const;
type Column = { field: typeof reportFields[number]; title: string };
const defaultColumns: Column[] = [
  { field: 'date', title: 'Date' }, { field: 'voucherNumber', title: 'Voucher number' },
  { field: 'ledger', title: 'Ledger' }, { field: 'signed', title: 'Amount' },
];
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Request failed';
const formatDate = (date: string) => new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function formatPrice(plan: Plan) {
  const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency: plan.currency });
  return formatter.format(plan.monthly_price_minor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2));
}

async function api<T>(session: Session, path: string, options: RequestInit = {}): Promise<T> {
  if (!apiOrigin) throw new Error('Configure VITE_API_ORIGIN to connect the workspace.');
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + session.access_token);
  if (options.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(new URL('/api/v1' + path, apiOrigin), { ...options, headers, redirect: 'error' });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const issue = Array.isArray(result.issues) ? result.issues[0] as { path?: unknown[]; message?: string } : undefined;
    const detail = issue ? `: ${[...(issue.path ?? [])].join('.')} ${issue.message ?? ''}`.trim() : '';
    throw new Error((result.error ?? `Request failed (${response.status})`) + detail);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="panel"><h2>{title}</h2>{children}</section>;
}

function Status({ status, message }: { status: string; message?: string | null }) {
  return <span className={`status status-${status}`} title={message ?? undefined}>{status}</span>;
}

function useConnectorRelease() {
  const release = useQuery({
    queryKey: ['connector-release'], enabled: !!apiOrigin && !workspaceConnectorDownload,
    queryFn: async () => {
      const response = await fetch(new URL('/connector-release', apiOrigin));
      if (!response.ok) throw new Error('Release information unavailable');
      return response.json() as Promise<{ data: { url: string; version: string } | null }>;
    },
  });
  return release.data?.data?.url ?? configuredConnectorUrl;
}

function Landing() {
  const connectorUrl = useConnectorRelease();
  const pricing = useQuery({ queryKey: ['pricing'], enabled: !!apiOrigin, queryFn: async () => {
    const response = await fetch(new URL('/pricing', apiOrigin));
    if (!response.ok) throw new Error('Pricing unavailable');
    return response.json() as Promise<List<Plan>>;
  } });
  const [register, setRegister] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!auth || !apiOrigin) { setMessage('This deployment needs Supabase and API configuration.'); return; }
    setBusy(true); setMessage('');
    const credentials = { email: String(data.get('email')), password: String(data.get('password')) };
    try {
      const { data: result, error } = register
        ? await auth.signUp({ ...credentials, options: { emailRedirectTo: window.location.origin + '/' } })
        : await auth.signInWithPassword(credentials);
      if (error) throw error;
      if (!result.session) setMessage('Check your email to finish creating your account.');
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <div className="public">
    <header className="public-nav"><div className="brand"><FileSpreadsheet size={20} /> Tally Workspace</div>
      <nav><a href="#how">How it works</a><a href="#pricing">Pricing</a><a href="#download">Download</a><a href="#sign-in">Sign in</a></nav></header>
    <main>
      <section className="hero"><div><div className="eyebrow">TALLYPRIME INTEGRATION</div>
        <h1>Get your Tally data into Excel.</h1>
        <p>Pair a Windows connector, choose the companies you want to authorise, and request receipt workbooks from your workspace.</p>
        <a className="primary button-link" href="#sign-in" onClick={() => setRegister(!pilotMode)}>{pilotMode ? 'Sign in to the pilot' : 'Create your workspace'} <ChevronRight size={16} /></a>
      </div>
      <form className="panel auth" id="sign-in" onSubmit={(event) => void submit(event)}>
        <h2>{register ? 'Create an account' : 'Sign in'}</h2>
        <label>Email<input name="email" type="email" autoComplete="email" required /></label>
        <label htmlFor="auth-password">Password</label>
        <div className="password-field">
          <input id="auth-password" name="password" type={showPassword ? 'text' : 'password'}
            autoComplete={register ? 'new-password' : 'current-password'} minLength={8} required />
          <button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}
            onClick={() => setShowPassword((current) => !current)}>{showPassword ? <EyeOff size={18} /> : <Eye size={18} />}</button>
        </div>
        <button className="primary" disabled={busy}>{register ? 'Create account' : 'Sign in'}</button>
        {!pilotMode && <button type="button" className="text-button" onClick={() => { setRegister(!register); setShowPassword(false); setMessage(''); }}>{register ? 'Already registered? Sign in' : 'New to Tally Workspace? Create an account'}</button>}
        {message && <p role="status">{message}</p>}
      </form></section>
      <section id="how" className="landing-section"><h2>How it works</h2><div className="cards">
        <Panel title="Pair a connector"><p>Generate a one-time activation code and enter it in the Windows app.</p></Panel>
        <Panel title="Authorise companies"><p>Discover the companies open in TallyPrime and choose which ones to connect.</p></Panel>
        <Panel title="Request a workbook"><p>Pick a company and date range. Download the workbook when the connector finishes the job.</p></Panel>
      </div></section>
      <section id="download" className="landing-section"><h2>Windows connector</h2>
        {workspaceConnectorDownload ? <a className="button-link secondary" href="#sign-in">Sign in to download for Windows x64</a> :
          connectorUrl ? <a className="button-link secondary" href={connectorUrl}><ArrowDownToLine size={16} /> Download for Windows x64</a> :
          <p>The installer download will appear when a release URL is configured.</p>}
      </section>
      <section id="pricing" className="landing-section"><h2>Plans and limits</h2>
        {pricing.isLoading ? <p>Loading plans...</p> : pricing.data ? <div className="cards">
          {pricing.data.data.map((plan) => <Panel key={plan.id} title={plan.id.slice(0, 1).toUpperCase() + plan.id.slice(1)}>
            <p>{plan.id === 'free' ? 'Free' : plan.monthly_price_minor ? formatPrice(plan) + ' per month' : 'Contact the workspace operator for pricing'}</p>
            <p>{plan.company_limit} companies · {plan.device_limit} devices · {plan.monthly_exports} monthly exports</p>
          </Panel>)}</div> : <p>Plan information is unavailable.</p>}
      </section>
      <section className="landing-section"><h2>Frequently asked questions</h2>
        <details><summary>Does TallyPrime need to stay open?</summary><p>Yes. The Windows connector and selected Tally company must be available when a job is processed.</p></details>
        <details><summary>How long are cloud downloads available?</summary><p>Cloud exports expire after 24 hours by default. A download link is issued on demand and lasts up to two minutes.</p></details>
        <details><summary>Which systems can connect?</summary><p>The connector runs on Windows x64 and connects to an authorised TallyPrime installation over its local HTTP service.</p></details>
        {apiOrigin && <a className="button-link secondary" href={new URL('/docs', apiOrigin).href}>API documentation</a>}
      </section>
      <footer className="landing-footer">
        <a href="#sign-in">Sign in to contact support</a>
        {import.meta.env.VITE_PRIVACY_URL && <a href={import.meta.env.VITE_PRIVACY_URL}>Privacy policy</a>}
        {import.meta.env.VITE_TERMS_URL && <a href={import.meta.env.VITE_TERMS_URL}>Terms and conditions</a>}
      </footer>
    </main>
  </div>;
}

function Dashboard({ session }: { session: Session }) {
  const connectorUrl = useConnectorRelease();
  const cache = useQueryClient();
  const [page, setPage] = useState<Page>('overview');
  const [org, setOrg] = useState('');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState('');
  const [issued, setIssued] = useState('');
  const [busy, setBusy] = useState(false);
  function downloadConnector() {
    const form = document.createElement('form');
    form.hidden = true;
    form.method = 'POST';
    form.action = '/connector-download';
    form.target = 'connector-installer-download';
    const token = document.createElement('input');
    token.type = 'hidden';
    token.name = 'access_token';
    token.value = session.access_token;
    form.append(token);
    document.body.append(form);
    form.submit();
    form.remove();
    setNotice('Download requested. Track the installer in your browser downloads.');
  }
  const [menu, setMenu] = useState(false);
  useEffect(() => {
    if (!menu) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(false); };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [menu]);
  const [custom, setCustom] = useState(false);
  const [columns, setColumns] = useState<Column[]>(defaultColumns);
  const [dragging, setDragging] = useState<number>();
  const [templateName, setTemplateName] = useState('');
  const [calculated, setCalculated] = useState(false);
  const [dataset, setDataset] = useState('ledgers');
  const [previewJob, setPreviewJob] = useState<string>();
  const [viewedWorkbook, setViewedWorkbook] = useState<Job>();
  const [viewedReport, setViewedReport] = useState<Job>();
  const datasetNeedsPeriod = !['ledgers','ledger-groups','inventory','stock-groups','cost-centres'].includes(dataset);
  const datasetNeedsLedger = ['bank-transactions','gst-transactions'].includes(dataset);
  const [dark, setDark] = useState(() => localStorage.getItem('tally-theme') === 'dark');
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('tally-theme', dark ? 'dark' : 'light');
    return () => document.documentElement.classList.remove('dark');
  }, [dark]);
  const options = useQuery({ queryKey: ['organisations', session.user.id], queryFn: () => api<List<Organisation>>(session, '/organisations') });
  const selected = options.data?.data.find(({ organisations }) => organisations.id === org) ?? options.data?.data[0];
  const orgId = selected?.organisations.id;
  const isOwner = selected?.role === 'owner';
  const orgQuery = '?organisation_id=' + encodeURIComponent(orgId ?? '');
  const companies = useQuery({ queryKey: ['companies', session.user.id, orgId], enabled: !!orgId, refetchInterval: 30_000,
    queryFn: () => api<List<Company>>(session, '/companies' + orgQuery) });
  const jobs = useQuery({ queryKey: ['jobs', session.user.id, orgId], enabled: !!orgId, refetchInterval: 8000,
    queryFn: () => api<List<Job>>(session, '/jobs' + orgQuery) });
  const devices = useQuery({ queryKey: ['devices', session.user.id, orgId], enabled: !!orgId && isOwner, refetchInterval: 30_000,
    queryFn: () => api<List<Device>>(session, `/organisations/${orgId}/devices`) });
  const keys = useQuery({ queryKey: ['keys', session.user.id, orgId], enabled: !!orgId && isOwner && page === 'keys',
    queryFn: () => api<List<ApiKey>>(session, '/api-keys' + orgQuery) });
  const profile = useQuery({ queryKey: ['profile', session.user.id], queryFn: () => api<{ platform_admin: boolean; display_name: string | null }>(session, '/profile') });
  const members = useQuery({ queryKey: ['members', session.user.id, orgId], enabled: !!orgId && isOwner && page === 'team',
    queryFn: () => api<List<Member>>(session, `/organisations/${orgId}/members`) });
  const usage = useQuery({ queryKey: ['usage', session.user.id, orgId], enabled: !!orgId && page === 'billing',
    queryFn: () => api<{ data: { plan: { plan_id: string; complimentary: boolean; device_limit_override: number | null;
      subscription_plans: Plan }; exports_this_month: number; active_devices: number } }>(session, '/usage' + orgQuery) });
  const adminPlans = useQuery({ queryKey: ['admin-plans', session.user.id], enabled: !!profile.data?.platform_admin && page === 'admin',
    queryFn: () => api<List<Plan>>(session, '/admin/plans') });
  const templates = useQuery({ queryKey: ['templates', session.user.id, orgId], enabled: !!orgId && ['exports', 'schedules'].includes(page),
    queryFn: () => api<List<{ id: string; name: string; specification: { columns: Column[]; filter?: { contains: string }[]; sort?: { field: string; direction: string }; groupBy?: string; aggregate?: { method: string }[]; decimalPlaces?: number } }>>(session, `/organisations/${orgId}/templates`) });
  const schedules = useQuery({ queryKey: ['schedules', session.user.id, orgId], enabled: !!orgId && isOwner && page === 'schedules',
    queryFn: () => api<List<{ id: string; name: string; company_id: string; next_run_at: string; last_outcome: string | null }>>(session, `/organisations/${orgId}/schedules`) });
  const announcements = useQuery({ queryKey: ['announcements', session.user.id], enabled: page === 'activity',
    queryFn: () => api<List<{ id: string; title: string; message: string; starts_at: string }>>(session, '/announcements') });
  const activity = useQuery({ queryKey: ['activity', session.user.id, orgId], enabled: !!orgId && isOwner && page === 'activity',
    queryFn: () => api<List<{ id: string; action: string; created_at: string }>>(session, `/organisations/${orgId}/activity`) });
  const tickets = useQuery({ queryKey: ['support', session.user.id, orgId], enabled: !!orgId && isOwner && page === 'activity',
    queryFn: () => api<List<Ticket>>(session, `/organisations/${orgId}/support`) });
  const adminSupport = useQuery({ queryKey: ['admin-support', session.user.id], enabled: !!profile.data?.platform_admin && page === 'admin',
    queryFn: () => api<List<Ticket>>(session, '/admin/support') });
  const adminOps = useQuery({ queryKey: ['admin-operations', session.user.id], enabled: !!profile.data?.platform_admin && page === 'admin',
    queryFn: () => api<{ data: { jobs: Job[]; active_devices: number; retained_exports: number; settings: { export_retention_hours: number } } }>(session, '/admin/operations') });
  const adminRelease = useQuery({ queryKey: ['connector-release', 'admin'], enabled: !!profile.data?.platform_admin && page === 'admin',
    queryFn: () => api<{ data: { version: string; url: string; published_at: string } | null }>(session, '/connector-release') });
  const previewStatus = jobs.data?.data.find((job) => job.id === previewJob)?.status;
  const previewResult = useQuery({
    queryKey: ['preview', session.user.id, orgId, previewJob], enabled: !!previewJob && previewStatus === 'completed' && page === 'exports',
    queryFn: async () => {
      const { url } = await api<{ url: string }>(session, '/exports/' + previewJob + orgQuery);
      const response = await fetch(url);
      if (!response.ok) throw new Error('Preview download failed');
      return response.json() as Promise<{ columns: string[]; rows: (string | null)[][]; total_rows: number }>;
    },
  });
  // A JSON result too large for one upload is stored as an index and parts (packages/types/src/parts.ts). These join the
  // parts back into one result, so every view reads it as if it had been a single file.
  async function exportParts(id: string, index: PartsIndex, signal?: AbortSignal) {
    const { urls } = await api<{ urls: string[] }>(session, '/exports/' + id + '/parts' + orgQuery, { signal });
    if (urls.length !== index.parts) throw new Error('Some parts of this export are missing. Request it again.');
    const buffers = await Promise.all(urls.map(async (partUrl, offset) => {
      const response = await fetch(partUrl, { signal, credentials: 'omit' });
      const bytes = response.ok ? await response.arrayBuffer() : undefined;
      if (!bytes || bytes.byteLength !== index.bytes[offset]) {
        throw new Error(`Part ${offset + 1} of this export is unavailable or incomplete. Request it again.`);
      }
      return new Uint8Array(bytes);
    }));
    // A snapshot too large for one upload (a master collection, or a big single day) has no shape of its own per
    // part: the parts are only valid once put back together in order, then parsed as the one result they came from.
    if (index.key === 'snapshot') return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joinBytes(buffers)));
    return joinParts(index, buffers.map((bytes) => JSON.parse(new TextDecoder().decode(bytes)) as unknown));
  }
  async function exportJson(id: string, signal?: AbortSignal): Promise<unknown> {
    const { url } = await api<{ url: string }>(session, '/exports/' + id + orgQuery, { signal });
    const response = await fetch(url, { signal, credentials: 'omit' });
    if (!response.ok) throw new Error('This export is unavailable or has expired. Request it again.');
    const payload: unknown = await response.json();
    return isPartsIndex(payload) ? exportParts(id, payload, signal) : payload;
  }
  async function downloadExport(job: Job) {
    const { url } = await api<{ url: string }>(session, '/exports/' + job.id + orgQuery);
    if (job.output_format !== 'json') {
      window.location.assign(url);
      return;
    }
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) throw new Error('This export is unavailable or has expired. Request it again.');
    let blob = await response.blob();
    // Only an index is this small and divided, so a large single file downloads without being parsed.
    if (blob.size <= 256 * 1024) {
      const payload: unknown = JSON.parse(await blob.text());
      if (isPartsIndex(payload)) blob = new Blob([JSON.stringify(await exportParts(job.id, payload))], { type: 'application/json' });
    }
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = `tally-export-${job.id}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 60_000);
  }
  const searchMatch = (text: string) => text.toLowerCase().includes(search.trim().toLowerCase());
  const companyLabel = (id: string) => companies.data?.data.find((company) => company.id === id)?.name ?? id;

  function navigate(next: Page) {
    if (next === 'inventory' && !inventoryReports.some(([id]) => id === dataset)) setDataset('stock-summary');
    setPage(next); setMenu(false); setNotice(''); setIssued(''); setSearch(''); setPreviewJob(undefined); setViewedWorkbook(undefined); setViewedReport(undefined);
    window.scrollTo(0, 0);
  }
  const latestReceiptWorkbook = jobs.data?.data.find((job) => job.status === 'completed' && job.output_format === 'xlsx');
  function viewWorkbook(job: Job) {
    navigate('data');
    setViewedWorkbook(job);
  }
  async function run(action: () => Promise<void>) {
    setBusy(true); setNotice(''); setIssued('');
    try { await action(); }
    catch (error) { setNotice(errorText(error)); }
    finally { setBusy(false); }
  }
  function onSubmit(action: (data: FormData) => Promise<void>) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget, (event.nativeEvent as SubmitEvent).submitter);
      void run(() => action(data));
    };
  }
  const queryError = options.error ?? companies.error ?? jobs.error ?? devices.error ?? keys.error ?? profile.error ?? members.error ?? usage.error ?? adminPlans.error ?? templates.error ?? schedules.error ?? announcements.error ?? activity.error ?? tickets.error ?? adminSupport.error ?? adminOps.error ?? previewResult.error;
  const jobLabel = (job: Job) => job.dataset
    ? (inventoryReports.find(([id]) => id === job.dataset)?.[1] ?? dataOptions.find(([id]) => id === job.dataset)?.[1] ??
      (Object.hasOwn(voucherDetailReports, job.dataset) ? voucherDetailReports[job.dataset as keyof typeof voucherDetailReports] : job.dataset.replaceAll('-', ' ')))
    : 'Receipt workbook';
  const isReport = (job: Job) => !!job.dataset && job.dataset !== 'source-snapshot';
  const visibleJobs = jobs.data?.data.filter((job) =>
    (page !== 'reports' || isReport(job)) && (page !== 'inventory' || inventoryReports.some(([id]) => id === job.dataset)) &&
    searchMatch([companyLabel(job.company_id), jobLabel(job), job.status].join(' ')));
  const syncJobs = jobs.data?.data.filter((job) => job.dataset === 'source-snapshot' || job.dataset === 'customer-ledgers') ?? [];
  const pendingSync = syncJobs.filter((job) => ['pending', 'claimed', 'processing', 'uploading'].includes(job.status)).length;
  const filterable = ['devices', 'companies', 'history', 'keys', 'team'].includes(page);
  const workflow = [
    { page: 'devices', label: 'Connect TallyPrime', description: 'Pair a Windows connector and check its Tally connection.', icon: Monitor },
    { page: 'companies', label: 'Authorise companies', description: 'Choose which Tally companies the workspace can sync.', icon: Building2 },
    { page: 'sync', label: 'Sync from Tally', description: 'Capture company collections and track sync progress.', icon: RefreshCw },
    { page: 'reports', label: 'Fetch Tally reports', description: 'Request a report for a company and date range.', icon: FileBarChart },
  ] as const;
  const metrics = [
    { label: 'Authorised companies', value: companies.data?.data.length, icon: Building2 },
    { label: 'Active devices', value: devices.data?.data.filter((device) => !device.revoked_at).length, icon: Monitor },
    { label: 'Completed recent exports', value: jobs.data?.data.filter((job) => job.status === 'completed').length, icon: FileSpreadsheet },
  ];
  const jobStatusCounts = Array.from((jobs.data?.data ?? []).reduce((counts, job) =>
    counts.set(job.status, (counts.get(job.status) ?? 0) + 1), new Map<string, number>()),
  ([status, count]) => ({ status, count }));
  const history = <Panel title={page === 'inventory' ? 'Stock and order requests' : page === 'reports' ? 'Report requests' : 'Export history'}>
    {jobs.isLoading ? <p>Loading exports...</p> : visibleJobs?.length ? <div className="table-scroll"><table><thead><tr><th>Company</th><th>Report or dataset</th><th>Dates</th><th>Requested</th><th>Status</th><th>Action</th></tr></thead>
      <tbody>{visibleJobs.map((job) => <tr key={job.id}><td>{companyLabel(job.company_id)}</td>
      <td>{jobLabel(job)}</td>
      <td>{job.period ? `${job.period.from} to ${job.period.to}` : '—'}</td>
      <td>{formatDate(job.created_at)}</td><td><Status status={job.status} message={job.message} />
        {job.status === 'failed' && job.message && <div className="hint">{job.message}</div>}</td>
      <td>{job.status === 'completed' ? <div className="inline">
        {job.output_format === 'xlsx' && <button className="text-button" onClick={() => viewWorkbook(job)}>View synced data</button>}
        {isReport(job) && <button className="text-button" onClick={() => {
          setViewedReport(job);
          window.scrollTo(0, 0);
        }}>View report</button>}
        <button className="text-button" disabled={busy} onClick={() => void run(() => downloadExport(job))}>
          {isReport(job) ? 'Download JSON' : 'Download'}</button></div> : ['pending','claimed','processing','uploading'].includes(job.status) ? <button className="text-button" disabled={busy}
        onClick={() => void run(async () => { await api(session, '/jobs/' + job.id + '/cancel' + orgQuery, { method: 'POST' }); await jobs.refetch(); })}>Cancel</button> : null}</td>
      </tr>)}</tbody></table></div> : <p>No matching exports.</p>}
  </Panel>;
  const reportResult = viewedReport && <Panel title={`${jobLabel(viewedReport)} · ${companyLabel(viewedReport.company_id)}`}>
    <Suspense fallback={<p role="status">Opening report…</p>}>
      <ReportResult key={viewedReport.id} id={viewedReport.id} scope={`${session.user.id}:${orgId}`} label={jobLabel(viewedReport)}
        company={companyLabel(viewedReport.company_id)} load={(signal) => exportJson(viewedReport.id, signal)}
        savePushDraft={async (collection, externalId, fields) => (await api<{ data: DraftRecord }>(session,
          '/records' + orgQuery, { method: 'PUT', body: JSON.stringify({
            organisation_id: orgId, company_id: viewedReport.company_id, collection, external_id: externalId, fields }) })).data}
        goToPushRecords={() => navigate('push-records')} />
    </Suspense>
  </Panel>;
  return <div className={`workspace ${menu ? 'menu-open' : ''}`}>
    <iframe hidden title="Connector installer download" name="connector-installer-download" onLoad={(event) => {
      const response = event.currentTarget.contentDocument?.body?.textContent;
      if (!response) return;
      try {
        const result = JSON.parse(response) as { error?: unknown };
        if (typeof result.error === 'string') setNotice(result.error);
      } catch { /* The browser handles the installer attachment. */ }
    }} />
    {menu && <button type="button" className="navigation-backdrop" aria-label="Close navigation" onClick={() => setMenu(false)} />}
    <aside id="workspace-navigation" className="workspace-sidebar">
      <div className="sidebar-header"><div className="brand"><FileSpreadsheet size={20} /> Tally Workspace</div>
        <button type="button" className="sidebar-close" aria-label="Close sidebar" onClick={() => setMenu(false)}><X size={19} /></button>
      </div>
      <nav aria-label="Workspace">{navigationGroups.map(({ label, pages }) => {
        const items = nav.filter(({ id }) => pages.includes(id) &&
          (id === 'admin' ? profile.data?.platform_admin : isOwner || !['devices', 'sync', 'keys', 'team', 'schedules', 'whiteboard'].includes(id)));
        return items.length > 0 && <div key={label} className="navigation-group">
          <p className="navigation-label">{label}</p>
          {items.map(({ id, label, icon: Icon }) => <button key={id} className={id === page ? 'nav-active' : ''}
            aria-current={id === page ? 'page' : undefined} onClick={() => navigate(id)}><Icon size={17} aria-hidden="true" />{label}</button>)}
        </div>;
      })}</nav>
      <div className="sidebar-bottom">{workspaceConnectorDownload ?
        <button type="button" onClick={downloadConnector}><ArrowDownToLine size={17} /> Download connector</button> :
        connectorUrl && <a href={connectorUrl}><ArrowDownToLine size={17} /> Download connector</a>}
        <button onClick={() => { void auth?.signOut(); queryClient.clear(); }}><LogOut size={17} aria-hidden="true" /> Sign out</button></div>
    </aside>
    <div className="body"><header className="topbar"><button className="icon-button menu-button" aria-label="Toggle sidebar" aria-expanded={menu}
      aria-controls="workspace-navigation" onClick={() => setMenu(!menu)}><Menu size={20} /></button>
      <div className="topbar-context">{selected?.organisations.name ?? 'Tally Workspace'}</div>
      {filterable && <form className="search" role="search" onSubmit={(event) => event.preventDefault()}><Search size={17} /><input aria-label="Filter current page" placeholder="Filter current page" value={search} onChange={(event) => setSearch(event.target.value)} /></form>}
      <button className="icon-button" aria-label="Toggle theme" onClick={() => setDark(!dark)}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button>
      <span className="avatar" title={session.user.email}>{session.user.email?.slice(0, 1).toUpperCase() ?? 'U'}</span>
    </header>
    <main className="content">
      <div className="page-head"><div><p className="breadcrumb">Workspace <ChevronRight size={13} /> {nav.find((item) => item.id === page)?.label}</p>
        <h1>{nav.find((item) => item.id === page)?.label}</h1></div>
        {selected && <label className="org-label"><span>Organisation</span><select value={orgId} onChange={(e) => { setOrg(e.target.value); navigate('overview'); }}>
          {options.data?.data.map(({ organisations }) => <option value={organisations.id} key={organisations.id}>{organisations.name}</option>)}</select></label>}
      </div>
      {queryError && <p role="alert" className="notice">{errorText(queryError)}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {issued && <div className="notice" role="status"><code>{issued}</code><button className="secondary" onClick={() => void navigator.clipboard.writeText(issued).then(() => setNotice('Copied')).catch(() => setNotice('Copy manually from the displayed value'))}>Copy</button></div>}
      {options.isLoading && <p role="status">Loading workspace...</p>}
      {options.isSuccess && (!selected || page === 'settings') && <Panel title={selected ? 'Add an organisation' : 'Create your first organisation'}>
        <form className="inline" onSubmit={onSubmit(async (data) => {
          const result = await api<{ id: string }>(session, '/organisations', { method: 'POST', body: JSON.stringify({ name: data.get('name') }) });
          await cache.invalidateQueries({ queryKey: ['organisations'] }); setOrg(result.id);
        })}><input name="name" aria-label="Organisation name" required maxLength={120} placeholder="Organisation name" /><button className="primary" disabled={busy}>Create organisation</button></form>
      </Panel>}
      {selected && page === 'overview' && <>
        <div className="cards">{metrics.map(({ label, value, icon: Icon }) => <div className="panel metric" key={label}><Icon size={20} /><p>{label}</p><strong>{value ?? '—'}</strong></div>)}</div>
        <Panel title="Tally workflow">
          <div className="workflow-grid">{workflow.filter((step) => isOwner || (step.page !== 'devices' && step.page !== 'sync')).map(({ page: target, label, description, icon: Icon }) =>
            <button className="workflow-link" type="button" key={target} onClick={() => navigate(target)}>
              <span className="workflow-icon"><Icon size={19} aria-hidden="true" /></span>
              <span><strong>{label}</strong><small>{description}</small></span>
              <ArrowRight size={16} aria-hidden="true" />
            </button>)}</div>
        </Panel>
        {jobStatusCounts.length > 0 && <Panel title="Recent jobs by status">
          <Suspense fallback={<p>Loading job chart...</p>}><JobStatusChart counts={jobStatusCounts} /></Suspense>
        </Panel>}
        <button className="secondary" onClick={() => navigate('history')}>Open export history</button>
      </>}
      {selected && page === 'devices' && isOwner && <Panel title="Paired devices">
        <p className="section-intro">Open TallyPrime on the connector PC. In the connector, paste an activation code to pair, then run Test &amp; discover.</p>
        <button className="primary" disabled={busy} onClick={() => void run(async () => {
          const result = await api<{ code: string }>(session, `/organisations/${orgId}/activation-codes`, { method: 'POST' });
          setIssued(result.code); setNotice('The activation code expires in 10 minutes and can be used once.');
        })}>Generate activation code</button>
        {devices.isLoading ? <p>Loading devices...</p> : devices.data?.data.length ? <ul className="records">
          {devices.data.data.filter((device) => searchMatch(device.name)).map((device) => <li key={device.id}>
            <Monitor size={18} /><div><strong>{device.name}</strong>
              <p>{device.last_seen_at ? 'Last cloud heartbeat ' + formatDate(device.last_seen_at) : 'Awaiting first heartbeat'}</p>
              <p>{device.tally_status && device.tally_checked_at
                ? tallySourceStatus[device.tally_status] + ' · ' + formatDate(device.tally_checked_at)
                : 'No Tally source test reported'}</p>
              {device.connector_version && <p>Connector {device.connector_version}</p>}
            </div>
            {device.revoked_at ? <Status status="revoked" /> : <button className="secondary" disabled={busy} onClick={() => void run(async () => {
              await api(session, `/organisations/${orgId}/devices/${device.id}`, { method: 'DELETE' }); await devices.refetch();
            })}>Revoke</button>}</li>)}</ul> : <p>No devices paired.</p>}
      </Panel>}
      {selected && page === 'companies' && <Panel title="Authorised companies">
        {isOwner && <p className="section-intro">Pushed changes from a third-party integration are applied only to a company you mark below. Leave this off unless you have an integration ready to use it.</p>}
        {companies.isLoading ? <p>Loading companies...</p> : companies.data?.data.length ? <div className="table-scroll">
          <table><thead><tr><th scope="col">Company</th><th scope="col">Company ID</th><th scope="col">Connector ID</th>{isOwner && <th scope="col">Pushed changes</th>}</tr></thead>
            <tbody>{companies.data.data.filter((company) => searchMatch(company.name))
              .sort((first, second) => first.name.localeCompare(second.name))
              .map((company) => <tr key={company.id}><td>{company.name}</td><td>{company.id}</td><td>{company.device_id}</td>
                {isOwner && <td><button className="secondary" disabled={busy} onClick={() => void run(async () => {
                  await api(session, `/companies/${company.id}/write-access${orgQuery}`, {
                    method: 'POST', body: JSON.stringify({ enabled: !company.write_enabled }),
                  });
                  await companies.refetch();
                })}>{company.write_enabled ? 'Allowed — turn off' : 'Not allowed — turn on'}</button></td>}
              </tr>)}</tbody>
          </table>
        </div> :
          <p>Open a company in TallyPrime and authorise it in the paired connector.</p>}
      </Panel>}
      {selected && isOwner && page === 'whiteboard' && <Suspense fallback={<p role="status">Loading company whiteboard...</p>}>
        <CompanyWhiteboard key={orgId} scope={orgId!} companies={companies.data?.data ?? []} busy={busy}
          list={async (company, offset) => (await api<List<Job>>(session,
            '/jobs' + orgQuery + '&dataset=source-snapshot&company_id=' + encodeURIComponent(company) + '&limit=100&offset=' + offset)).data}
          load={exportJson}
          capture={onSubmit(async (data) => {
            await api(session, '/source-snapshots', { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
              body: JSON.stringify({ organisation_id: orgId, company_id: data.get('company'), collection: data.get('collection'),
                ...(data.get('collection') === 'vouchers' && { period: { from: data.get('from'), to: data.get('from') } }),
              }),
            });
            await cache.invalidateQueries({ queryKey: ['whiteboard-snapshots', orgId] });
          })} />
      </Suspense>}
      {selected && isOwner && page === 'sync' && <>
        <div className="sync-summary">
          <div><strong>{pendingSync ? `${pendingSync} sync request${pendingSync === 1 ? '' : 's'} in progress` : 'No sync requests in progress'}</strong>
            <p>Keep TallyPrime and the paired connector running while requests complete.</p></div>
          <button className="secondary" onClick={() => navigate('devices')}>Check connector</button>
          <button className="secondary" onClick={() => navigate('data')}>Open synced data</button>
        </div>
        <Panel title="Cloud source snapshots"><Suspense fallback={<p role="status">Loading snapshots...</p>}>
          <CloudSnapshots key={orgId} companies={companies.data?.data ?? []}
            jobs={jobs.data?.data.filter((job) => job.dataset === 'source-snapshot') ?? []} busy={busy}
            load={exportJson} maxDays={maxSnapshotDays}
            savePushDraft={async (companyId, externalId, fields, knownGuid) => (await api<{ data: DraftRecord }>(session,
              '/records' + orgQuery, { method: 'PUT', body: JSON.stringify({
                organisation_id: orgId, company_id: companyId, collection: 'vouchers', external_id: externalId,
                fields, known_guid: knownGuid }) })).data}
            goToPushRecords={() => navigate('push-records')}
            submit={onSubmit(async (data) => {
              const days = (Date.parse(String(data.get('to'))) - Date.parse(String(data.get('from')))) / 86_400_000 + 1;
              if (data.get('collection') === 'vouchers' && !(days >= 1 && days <= maxSnapshotDays)) {
                throw new Error(`Choose a voucher range of 1 to ${maxSnapshotDays} days, ending on or after its first day.`);
              }
              await api(session, '/source-snapshots', { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
                body: JSON.stringify({ organisation_id: orgId, company_id: data.get('company'), collection: data.get('collection'),
                  ...(data.get('collection') === 'vouchers' && { period: { from: data.get('from'), to: data.get('to') } }),
                }),
              });
              await jobs.refetch();
            })} />
        </Suspense></Panel>
      </>}
      {selected && page === 'data' && <>
        <Panel title="Customer ledgers">
          <CustomerLedgers key={orgId} companies={companies.data?.data ?? []} jobs={jobs.data?.data ?? []} load={exportJson}
            sync={onSubmit(async (data) => {
              const query = new URLSearchParams({ organisation_id: orgId!, company_id: String(data.get('company')) });
              await api(session, '/customer-ledgers?' + query, { headers: { 'Idempotency-Key': crypto.randomUUID() } });
              await jobs.refetch();
            })} busy={busy} />
        </Panel>
        <Panel title="Synced receipts">
          {viewedWorkbook ? <>
            <p>{companyLabel(viewedWorkbook.company_id)} · Export requested {formatDate(viewedWorkbook.created_at)}</p>
            <Suspense fallback={<p role="status">Loading workbook viewer...</p>}>
              <SyncedReceipts key={viewedWorkbook.id} cacheKey={[session.user.id, orgId!, viewedWorkbook.id]} companyId={viewedWorkbook.company_id}
                getUrl={async () => (await api<{ url: string }>(session, '/exports/' + viewedWorkbook.id + orgQuery)).url} />
            </Suspense>
          </> : latestReceiptWorkbook ? <button className="primary" onClick={() => viewWorkbook(latestReceiptWorkbook)}>View latest receipt export</button> :
            <button className="secondary" onClick={() => navigate('exports')}>Request a receipt workbook</button>}
        </Panel>
      </>}
      {selected && page === 'push-records' && <Panel title="Push records into Tally">
        <Suspense fallback={<p role="status">Loading push records...</p>}>
          <PushRecords key={orgId} companies={companies.data?.data ?? []} busy={busy} run={run}
            list={async (companyId, collection) => (await api<List<DraftRecord>>(session,
              '/records?' + new URLSearchParams({ organisation_id: orgId!, company_id: companyId, collection }))).data}
            save={async (companyId, collection, externalId, fields) => (await api<{ data: DraftRecord }>(session,
              '/records' + orgQuery, { method: 'PUT', body: JSON.stringify({
                organisation_id: orgId, company_id: companyId, collection, external_id: externalId, fields }) })).data}
            push={(id) => api<{ job_id: string }>(session, `/records/${id}/push${orgQuery}`,
              { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() } })}
            poll={async (id) => (await api<{ data: DraftRecord & { status: string } }>(session, `/records/${id}${orgQuery}`)).data} />
        </Suspense>
      </Panel>}
      {selected && page === 'entry' && <Panel title="Visual receipt entry">
        <Suspense fallback={<p role="status">Loading receipt entry...</p>}>
          <ReceiptEntry key={orgId} companies={companies.data?.data ?? []} />
        </Suspense>
      </Panel>}
      {selected && (page === 'reports' || page === 'inventory') && <>
        <Panel title={page === 'inventory' ? 'Fetch a stock or order report' : 'Fetch Tally reports and datasets'}>
          {page === 'inventory' && <p className="section-intro">Select a company and period to fetch stock balances, movement lines or order vouchers from TallyPrime.</p>}
          <form className="export-form" onSubmit={onSubmit(async (data) => {
          const query = new URLSearchParams({ organisation_id: orgId!, company_id: String(data.get('company')) });
          if (datasetNeedsPeriod) {
            query.set('from', String(data.get('from')));
            query.set('to', String(data.get('to')));
          }
          if (datasetNeedsLedger) query.set('ledger', String(data.get('ledger')));
          await api(session, '/' + dataset + '?' + query, { headers: { 'Idempotency-Key': crypto.randomUUID() } });
          await jobs.refetch(); setNotice('Request queued. Open the result below when it completes.');
        })}>
          <label>Company<select name="company" required><option value="">Select a company</option>
            {companies.data?.data.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}</select></label>
          <label>Report or dataset<select value={dataset} onChange={(event) => setDataset(event.target.value)}>
            {page === 'inventory' ? inventoryReports.map(([value, name]) => <option key={value} value={value}>{name}</option>) : <>
            <optgroup label="Reports and datasets">{dataOptions.map(([value, name]) => <option key={value} value={value}>{name}</option>)}</optgroup>
            <optgroup label="Additional native reports">{additionalNativeReportIds.map((value) =>
              <option key={value} value={value}>{value === 'receipt-register' ? 'Receipt register' : additionalNativeReports[value]}</option>)}</optgroup>
            <optgroup label="Voucher detail reports">{voucherDetailReportIds.map((value) =>
              <option key={value} value={value}>{voucherDetailReports[value]}</option>)}</optgroup>
            </>}
          </select></label>
          {datasetNeedsPeriod && <><label>From<input required type="date" name="from" /></label><label>To<input required type="date" name="to" /></label></>}
          {datasetNeedsLedger && <label>Exact ledger name<input required name="ledger" maxLength={256} /></label>}
          <button className="primary" disabled={busy || !companies.data?.data.length}>Queue request</button>
        </form>
        {page === 'inventory' && <div className="inline">
          {isOwner && <button className="secondary" onClick={() => navigate('sync')}>Capture vouchers for order trace</button>}
          <button className="secondary" onClick={() => navigate('advanced-export')}>Choose custom export fields</button>
        </div>}
        </Panel>{reportResult}{history}
      </>}
      {selected && page === 'history' && <>{reportResult}{history}</>}
      {selected && page === 'advanced-export' && <Suspense fallback={<p role="status">Loading advanced export…</p>}>
        <AdvancedExport key={orgId} scope={`${session.user.id}:${orgId}`}
          list={async (offset, limit) => {
            const { data } = await api<List<Job>>(session, `/jobs${orgQuery}&offset=${offset}&limit=${limit}`);
            return {
              more: data.length === limit,
              sources: data.filter((job) => job.status === 'completed' && job.dataset && job.output_format === 'json')
                .map((job) => ({
                  id: job.id, companyId: job.company_id, company: companyLabel(job.company_id),
                  label: job.collection ? job.collection.replaceAll('-', ' ') : jobLabel(job),
                  companyMaster: job.dataset === 'source-snapshot' && job.collection === 'company', createdAt: job.created_at,
                })),
            };
          }}
          load={exportJson} />
      </Suspense>}
      {selected && page === 'exports' && <>
        <Panel title="Request a receipt workbook"><form className="export-form" onSubmit={onSubmit(async (data) => {
          const contains = String(data.get('ledger_filter') ?? '').trim();
          const groupBy = data.get('group');
          const saved = templates.data?.data.find((item) => item.id === data.get('saved_template'));
          const report = custom ? {
            columns,
            filter: contains ? [{ field: 'ledger', contains }] : [],
            sort: { field: String(data.get('sort')), direction: String(data.get('direction')) },
            ...(groupBy ? { groupBy } : {}),
            aggregate: data.getAll('aggregate').map((value) => ({ field: 'signed', method: value })),
            decimalPlaces: Number(data.get('precision')),
            dateFormat: data.get('date_format'),
            ...(data.get('currency') ? { currency: data.get('currency') } : {}),
            ...(calculated ? { calculated: [{ title: data.get('calc_title'), left: data.get('calc_left'),
              operator: data.get('calc_operator'), right: data.get('calc_right') }] } : {}),
          } : saved?.specification;
          if (data.get('action') === 'save') {
            await api(session, `/organisations/${orgId}/templates`, { method: 'POST',
              body: JSON.stringify({ name: templateName, specification: report }) });
            await templates.refetch(); setTemplateName(''); setNotice('Template saved');
            return;
          }
          const preview = data.get('action') === 'preview';
          const result = await api<{ job_id: string }>(session, preview ? '/reports/custom/preview' : report ? '/reports/custom' : '/exports', { method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
            body: JSON.stringify({ organisation_id: orgId, company_id: data.get('company'),
              period: { from: data.get('from'), to: data.get('to') }, voucher_type: data.get('type'),
              format: report ? 'xlsx' : data.get('format') || 'xlsx', ...(report ? { report } : {}) }) });
          if (preview) setPreviewJob(result.job_id);
          await jobs.refetch(); setNotice(preview ? 'Preview queued. It will appear here when the connector finishes.' : 'Export queued for the Windows connector.');
        })}>
          <label>Company<select name="company" required><option value="">Select a company</option>{companies.data?.data.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}</select></label>
          <label>From<input required name="from" type="date" /></label><label>To<input required name="to" type="date" /></label>
          <label>Voucher type<input required name="type" defaultValue="Receipt" /></label>
          {!custom && <label>Format<select name="format"><option value="xlsx">Excel (.xlsx)</option><option value="csv">CSV</option><option value="json">JSON</option></select></label>}
          {!custom && !!templates.data?.data.length && <label>Saved template<select name="saved_template"><option value="">Standard workbook</option>
            {templates.data.data.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
          <label className="report-toggle"><input type="checkbox" checked={custom} onChange={(event) => setCustom(event.target.checked)} /> Add custom report sheets</label>
          {custom && <fieldset className="report-settings">
            <legend>Custom receipt posting report</legend>
            <div className="inline"><label>Add a column<select value="" onChange={(event) => {
              const field = reportFields.find((name) => name === event.target.value);
              if (field) setColumns([...columns, { field, title: field }]);
            }}><option value="">Choose a field</option>{reportFields.filter((field) => !columns.some((column) => column.field === field)).map((field) => <option key={field}>{field}</option>)}</select></label></div>
            <ul className="columns">{columns.map(({ field, title }, index) => <li key={field} draggable
              onDragStart={() => setDragging(index)} onDragOver={(event) => event.preventDefault()} onDrop={() => {
                if (dragging === undefined || dragging === index) return;
                const updated = [...columns]; const [picked] = updated.splice(dragging, 1);
                if (picked) { updated.splice(index, 0, picked); setColumns(updated); }
                setDragging(undefined);
              }}><span>{field}</span><input aria-label={field + ' heading'} value={title} maxLength={80} required
                onChange={(event) => setColumns(columns.map((column) => column.field === field ? { ...column, title: event.target.value } : column))} />
              <button type="button" className="secondary" disabled={index === 0} onClick={() => {
                const updated = [...columns]; const previous = updated[index - 1]; const current = updated[index];
                if (previous && current) { updated[index - 1] = current; updated[index] = previous; setColumns(updated); }
              }}>Move up</button>
              <button type="button" className="secondary" disabled={columns.length === 1} onClick={() => setColumns(columns.filter((column) => column.field !== field))}>Remove</button>
            </li>)}</ul>
            <div className="inline">
              <label>Ledger contains<input name="ledger_filter" maxLength={120} /></label>
              <label>Sort by<select name="sort">{reportFields.map((field) => <option key={field}>{field}</option>)}</select></label>
              <label>Direction<select name="direction"><option value="asc">Ascending</option><option value="desc">Descending</option></select></label>
              <label>Group totals by<select name="group"><option value="">Grand total only</option><option value="ledger">Ledger</option><option value="date">Date</option></select></label>
              <label>Decimal places<input name="precision" type="number" min="0" max="12" defaultValue={2} required /></label>
              <label>Date format<select name="date_format"><option value="yyyy-mm-dd">YYYY-MM-DD</option>
                <option value="dd/mm/yyyy">DD/MM/YYYY</option><option value="dd-mmm-yyyy">DD-MMM-YYYY</option></select></label>
              <label>Currency display<select name="currency"><option value="">Plain number</option>
                {['INR','USD','EUR','GBP'].map((currency) => <option key={currency}>{currency}</option>)}</select></label>
            </div>
            <div className="scopes">{['sum','count','average','min','max'].map((method) =>
              <label key={method}><input type="checkbox" name="aggregate" value={method} />{method} signed amount</label>)}</div>
            <label className="report-toggle"><input type="checkbox" checked={calculated} onChange={(event) => setCalculated(event.target.checked)} /> Add calculated column</label>
            {calculated && <div className="inline">
              <label>Column heading<input name="calc_title" required maxLength={80} /></label>
              <label>First amount<select name="calc_left">{['signed','debit','credit'].map((field) => <option key={field}>{field}</option>)}</select></label>
              <label>Operation<select name="calc_operator"><option value="add">Add</option><option value="subtract">Subtract</option>
                <option value="multiply">Multiply</option><option value="divide">Divide</option></select></label>
              <label>Second amount<select name="calc_right">{['signed','debit','credit'].map((field) => <option key={field}>{field}</option>)}</select></label>
            </div>}
            <p>Column preview · {columns.map((column) => column.title).join(' | ')}</p>
            {isOwner && <div className="inline"><input aria-label="Template name" value={templateName} maxLength={120} placeholder="Template name"
              onChange={(event) => setTemplateName(event.target.value)} />
              <button className="secondary" type="submit" name="action" value="save" formNoValidate disabled={busy || !templateName.trim()}>Save template</button></div>}
          </fieldset>}
          <button className="primary" disabled={busy || !companies.data?.data.length}>Request export</button>
          {custom && <button className="secondary" name="action" value="preview" disabled={busy || !companies.data?.data.length}>Preview report</button>}
        </form></Panel>
        {previewJob && <Panel title="Report preview">
          {previewResult.data ? <>
            <p>Showing {previewResult.data.rows.length} of {previewResult.data.total_rows} matching rows from the last preview request.</p>
            <div className="table-scroll"><table><thead><tr>{previewResult.data.columns.map((column, index) => <th key={index}>{column}</th>)}</tr></thead>
              <tbody>{previewResult.data.rows.map((row, index) => <tr key={index}>{row.map((value, cell) => <td key={cell}>{value}</td>)}</tr>)}</tbody>
            </table></div>
          </> : <p>{previewResult.isLoading ? 'Loading preview...' : 'Preview status: ' + (previewStatus ?? 'pending')}</p>}
        </Panel>}
        {!!templates.data?.data.length && <Panel title="Saved templates"><ul className="records">
          {templates.data.data.map((item) => <li key={item.id}><FileSpreadsheet size={18} /><div><strong>{item.name}</strong>
            <p>{item.specification.columns.map((column) => column.title).join(', ')}</p></div>
            {isOwner && <button className="secondary" disabled={busy} onClick={() => void run(async () => {
              await api(session, `/organisations/${orgId}/templates/${item.id}`, { method: 'DELETE' }); await templates.refetch();
            })}>Delete</button>}</li>)}
        </ul></Panel>}<button className="secondary" onClick={() => navigate('history')}>Open export history</button>
      </>}
      {selected && isOwner && page === 'schedules' && <Panel title="Recurring receipt workbooks">
        <p>Jobs are queued in UTC for the selected lookback period. Professional and Enterprise plans include scheduling.</p>
        <form className="export-form" onSubmit={onSubmit(async (data) => {
          const template = data.get('template');
          await api(session, `/organisations/${orgId}/schedules`, { method: 'POST', body: JSON.stringify({
            name: data.get('name'), company_id: data.get('company'), run_every_days: Number(data.get('interval')),
            lookback_days: Number(data.get('days')), voucher_type: data.get('type'), ...(template ? { template_id: template } : {}),
          }) });
          await schedules.refetch(); setNotice('Scheduled report created.');
        })}>
          <label>Name<input name="name" maxLength={120} required /></label>
          <label>Company<select name="company" required><option value="">Select</option>{companies.data?.data.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}</select></label>
          <label>Repeat every (days)<input name="interval" type="number" min="1" max="31" defaultValue={7} required /></label>
          <label>Lookback (days)<input name="days" type="number" min="1" max="31" defaultValue={7} required /></label>
          <label>Voucher type<input name="type" defaultValue="Receipt" required /></label>
          <label>Template<select name="template"><option value="">Standard workbook</option>{templates.data?.data.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <button className="primary" disabled={busy || !companies.data?.data.length}>Create schedule</button>
        </form>
        <ul className="records">{schedules.data?.data.map((item) => <li key={item.id}><Activity size={18} /><div><strong>{item.name}</strong>
          <p>{companyLabel(item.company_id)} · Next {formatDate(item.next_run_at)}{item.last_outcome ? ' · ' + item.last_outcome : ''}</p></div>
          <button className="secondary" disabled={busy} onClick={() => void run(async () => {
            await api(session, `/organisations/${orgId}/schedules/${item.id}`, { method: 'DELETE' }); await schedules.refetch();
          })}>Cancel schedule</button>
        </li>)}</ul>
      </Panel>}
      {selected && page === 'keys' && isOwner && <Panel title="API access">
        <p>Professional and Enterprise plans include API access. New keys expire after 90 days.</p>
        <form onSubmit={onSubmit(async (data) => {
          const result = await api<{ key: string }>(session, '/api-keys', { method: 'POST', body: JSON.stringify({
            organisation_id: orgId, label: data.get('label'), scopes: data.getAll('scope'),
          }) });
          setIssued(result.key); setNotice('Copy this key now. It is displayed once.'); await keys.refetch();
        })}><div className="inline"><input name="label" required maxLength={120} placeholder="Key label" aria-label="Key label" /><button className="primary" disabled={busy}>Create key</button></div>
          <div className="scopes">{['companies:read','exports:read','exports:write','push:write'].map((scope, index) => <label key={scope}><input type="checkbox" value={scope} name="scope" defaultChecked={index === 0} />{scope}</label>)}</div>
        </form>
        {keys.data?.data.length ? <ul className="records">{keys.data.data.filter((key) => searchMatch(key.label)).map((key) => <li key={key.id}><KeyRound size={18} />
          <div><strong>{key.label}</strong><p>{key.scopes.join(', ')} · {formatDate(key.expires_at)}</p></div>
          {key.revoked_at ? <Status status="revoked" /> : <>
            <button className="secondary" disabled={busy} onClick={() => void run(async () => {
              const result = await api<{ key: string }>(session, '/api-keys/' + key.id + '/rotate' + orgQuery, { method: 'POST' });
              setIssued(result.key); setNotice('Copy the replacement key now.'); await keys.refetch();
            })}>Rotate</button>
            <button className="secondary" disabled={busy} onClick={() => void run(async () => {
              await api(session, '/api-keys/' + key.id + orgQuery, { method: 'DELETE' }); await keys.refetch();
            })}>Revoke</button></>}</li>)}</ul> : <p>No API keys.</p>}
      </Panel>}
      {page === 'overview' && <Panel title="Join an organisation">
        <form className="inline" onSubmit={onSubmit(async (data) => {
          const result = await api<{ id: string }>(session, '/invitations/accept', { method: 'POST', body: JSON.stringify({ code: data.get('code') }) });
          await options.refetch(); setOrg(result.id);
        })}><input aria-label="Invitation code" name="code" placeholder="Invitation code" type="password" required /><button className="secondary" disabled={busy}>Accept invitation</button></form>
      </Panel>}
      {selected && isOwner && page === 'team' && <Panel title="Team management">
        <form onSubmit={onSubmit(async (data) => {
          const result = await api<{ code: string }>(session, `/organisations/${orgId}/invitations`, {
            method: 'POST', body: JSON.stringify({ companies: data.getAll('company') }),
          });
          setIssued(result.code); setNotice('Share the one-time code privately. It expires in 24 hours.');
        })}><p>Select the companies the invited member can access.</p>
          <div className="scopes">{companies.data?.data.map((company) => <label key={company.id}><input type="checkbox" name="company" value={company.id} />{company.name}</label>)}</div>
          <button className="primary" disabled={busy}>Create invitation</button>
        </form>
        <ul className="records">{members.data?.data.filter((member) => searchMatch(member.user_id + ' ' + member.role)).map((member) => <li key={member.user_id}>
          <Users size={18} /><div><strong>{member.user_id === session.user.id ? session.user.email : member.user_id}</strong><p>{member.role}</p></div>
          {member.role === 'member' && <button className="secondary" disabled={busy} onClick={() => void run(async () => {
            await api(session, `/organisations/${orgId}/members/${member.user_id}`, { method: 'DELETE' }); await members.refetch();
          })}>Remove member</button>}
        </li>)}</ul>
      </Panel>}
      {selected && page === 'billing' && <Panel title="Current subscription">
        {usage.isLoading && <p>Loading subscription...</p>}
        {usage.data && <dl className="plan"><dt>Plan</dt><dd>{usage.data.data.plan.plan_id}</dd>
          <dt>Exports this month</dt><dd>{usage.data.data.exports_this_month} / {usage.data.data.plan.subscription_plans.monthly_exports}</dd>
          <dt>Active devices</dt><dd>{usage.data.data.active_devices} / {usage.data.data.plan.device_limit_override ?? usage.data.data.plan.subscription_plans.device_limit}</dd>
          {usage.data.data.plan.complimentary && <><dt>Billing</dt><dd>Complimentary access</dd></>}
          <dt>Company limit</dt><dd>{usage.data.data.plan.subscription_plans.company_limit}</dd>
          <dt>Public API access</dt><dd>{usage.data.data.plan.subscription_plans.api_access ? 'Included' : 'Unavailable on this plan'}</dd>
        </dl>}
      </Panel>}
      {page === 'activity' && <>
        <Panel title="Announcements">
          {announcements.isLoading ? <p>Loading announcements...</p> : announcements.data?.data.length ? <ul className="records">{announcements.data.data.map((item) => <li key={item.id}>
            <Bell size={18} /><div><strong>{item.title}</strong><p>{item.message}</p></div>
          </li>)}</ul> : <p>No current announcements.</p>}
        </Panel>
        {selected && isOwner && <>
          <Panel title="Organisation activity">
            {activity.data?.data.length ? <ul className="records">{activity.data.data.map((item) => <li key={item.id}>
              <Activity size={18} /><div><strong>{item.action.replaceAll('.', ' ')}</strong><p>{formatDate(item.created_at)}</p></div>
            </li>)}</ul> : <p>No recorded activity.</p>}
          </Panel>
          <Panel title="Support tickets">
            <form className="support-form" onSubmit={onSubmit(async (data) => {
              await api(session, `/organisations/${orgId}/support`, { method: 'POST', body: JSON.stringify({ subject: data.get('subject'), description: data.get('description') }) });
              await tickets.refetch(); setNotice('Support ticket submitted');
            })}><label>Subject<input name="subject" required maxLength={120} /></label>
              <label>Description<textarea name="description" required maxLength={4000} rows={3} /></label>
              <button className="primary" disabled={busy}>Create ticket</button></form>
            <ul className="records">{tickets.data?.data.map((item) => <li key={item.id}><div><strong>{item.subject}</strong><p>{formatDate(item.created_at)}</p></div><Status status={item.status} /></li>)}</ul>
          </Panel>
        </>}
      </>}
      {page === 'settings' && <>
        <Panel title="Profile">
          <p>{session.user.email}</p>
          <form className="inline" key={profile.data?.display_name ?? ''} onSubmit={onSubmit(async (data) => {
            await api(session, '/profile', { method: 'POST', body: JSON.stringify({ display_name: data.get('name') }) });
            await profile.refetch(); setNotice('Profile saved');
          })}><label>Display name<input name="name" required maxLength={120} defaultValue={profile.data?.display_name ?? ''} /></label>
            <button className="secondary" disabled={busy}>Save profile</button></form>
        </Panel>
        <Panel title="Data deletion">
          {selected && isOwner && <form className="support-form" onSubmit={onSubmit(async (data) => {
            await api(session, `/organisations/${orgId}`, { method: 'DELETE', body: JSON.stringify({ name: data.get('name') }) });
            await options.refetch(); navigate('overview'); setNotice('Organisation deleted');
          })}><p>Type {selected.organisations.name} to permanently delete the organisation and revoke its devices.</p>
            <label>Organisation name<input name="name" required autoComplete="off" /></label><button className="danger" disabled={busy}>Delete organisation</button></form>}
          <form className="support-form" onSubmit={onSubmit(async (data) => {
            if (data.get('confirm') !== 'DELETE') throw new Error('Type DELETE to confirm.');
            await api(session, '/profile?confirm=delete-account', { method: 'DELETE' });
            await auth?.signOut({ scope: 'local' }); cache.clear();
          })}><p>Type DELETE to permanently delete your account. Delete organisations you own first.</p>
            <label>Confirmation<input name="confirm" required autoComplete="off" /></label><button className="danger" disabled={busy}>Delete account</button></form>
        </Panel>
      </>}
      {page === 'admin' && profile.data?.platform_admin && <>
        <Suspense fallback={<p role="status">Loading platform administration…</p>}>
          <PlatformWorkspaces userId={session.user.id} plans={adminPlans.data?.data ?? []}
            request={(path, options) => api(session, path, options)} />
        </Suspense>
        <Panel title="Platform operations">
          {adminOps.data && <><p>{adminOps.data.data.active_devices} active devices · {adminOps.data.data.retained_exports} retained exports</p>
            <div className="table-scroll"><table><thead><tr><th>Job</th><th>Requested</th><th>Attempts</th><th>Status</th></tr></thead>
              <tbody>{adminOps.data.data.jobs.map((job) => <tr key={job.id}><td>{job.id}</td><td>{formatDate(job.created_at)}</td><td>{job.attempts}</td><td><Status status={job.status} /></td></tr>)}</tbody>
            </table></div>
            <form className="inline" key={adminOps.data.data.settings.export_retention_hours} onSubmit={onSubmit(async (data) => {
              await api(session, '/admin/settings', { method: 'POST', body: JSON.stringify({ export_retention_hours: Number(data.get('hours')) }) });
              await adminOps.refetch(); setNotice('Retention updated for new exports');
            })}><label>Export retention (hours)<input name="hours" type="number" min="1" max="168" required defaultValue={adminOps.data.data.settings.export_retention_hours} /></label>
              <button className="secondary" disabled={busy}>Save retention</button></form></>}
        </Panel>
        <Panel title="Support inbox">
          <ul className="records">{adminSupport.data?.data.map((item) => <li key={item.id}><div><strong>{item.subject}</strong><p>{item.description}</p></div>
            <form className="inline" key={item.status} onSubmit={onSubmit(async (data) => {
              await api(session, '/admin/support/' + item.id, { method: 'POST', body: JSON.stringify({ status: data.get('status') }) });
              await adminSupport.refetch();
            })}><select aria-label={'Status for ' + item.subject} name="status" defaultValue={item.status}>
              <option value="open">Open</option><option value="in_progress">In progress</option><option value="resolved">Resolved</option>
            </select><button className="secondary" disabled={busy}>Update</button></form>
          </li>)}</ul>
          {adminSupport.data?.data.length === 0 && <p>No support tickets.</p>}
        </Panel>
        <Panel title="Publish an announcement">
          <form className="support-form" onSubmit={onSubmit(async (data) => {
            await api(session, '/admin/announcements', { method: 'POST', body: JSON.stringify({ title: data.get('title'), message: data.get('message') }) });
            setNotice('Announcement published');
          })}><label>Title<input name="title" required maxLength={120} /></label><label>Message<textarea name="message" rows={3} required maxLength={2000} /></label>
            <button className="primary" disabled={busy}>Publish</button></form>
        </Panel>
        <Panel title="Publish connector download">
          {adminRelease.data?.data
            ? <p>Customers currently download <strong>v{adminRelease.data.data.version}</strong>, published {formatDate(adminRelease.data.data.published_at)}.</p>
            : <p>No connector version has been published yet — customers can't download one.</p>}
          <form className="inline" key={adminRelease.data?.data?.version ?? 'none'} onSubmit={onSubmit(async (data) => {
            await api(session, '/admin/software-versions', { method: 'POST', body: JSON.stringify({ version: data.get('version'), url: data.get('url') }) });
            await Promise.all([cache.invalidateQueries({ queryKey: ['connector-release'] }), adminRelease.refetch()]);
            setNotice('Connector download updated — customers will now get this version');
          })}><label>New version<input name="version" placeholder="1.0.0" required /></label>
            <label>Installer URL<input name="url" type="url" required defaultValue={adminRelease.data?.data?.url} /></label>
            <button className="primary" disabled={busy}>Make this the live download</button></form>
        </Panel>

        <Panel title="Plan limits and pricing">
          {adminPlans.data?.data.map((plan) => <form key={plan.id} className="plan-form export-form" onSubmit={onSubmit(async (data) => {
            await api(session, '/admin/plans/' + plan.id, { method: 'POST', body: JSON.stringify({
              company_limit: Number(data.get('companies')), device_limit: Number(data.get('devices')),
              monthly_exports: Number(data.get('exports')), monthly_price_minor: Number(data.get('price')),
              currency: String(data.get('currency')), api_access: data.has('access'),
            }) }); await adminPlans.refetch(); setNotice('Plan updated');
          })}><strong>{plan.id}</strong><label>Companies<input type="number" min="1" max="100" name="companies" required defaultValue={plan.company_limit} /></label>
            <label>Devices<input type="number" min="1" max="100" name="devices" required defaultValue={plan.device_limit} /></label>
            <label>Monthly exports<input type="number" min="1" max="100000" name="exports" required defaultValue={plan.monthly_exports} /></label>
            <label>Price in minor units<input type="number" min="0" max="100000000" name="price" required defaultValue={plan.monthly_price_minor} /></label>
            <label>Currency<input name="currency" pattern="[A-Z]{3}" maxLength={3} required defaultValue={plan.currency} /></label>
            <label className="report-toggle"><input type="checkbox" name="access" defaultChecked={plan.api_access} /> API access</label>
            <button className="secondary" disabled={busy}>Save plan</button>
          </form>)}
        </Panel>
      </>}
      {selected && <footer><Activity size={15} /> Export status updates automatically</footer>}
    </main></div>
  </div>;
}

function App() {
  const [session, setSession] = useState<Session | null | undefined>(auth ? undefined : null);
  useEffect(() => {
    if (!auth) return;
    const { data } = auth.onAuthStateChange((_event, next) => setSession(next));
    return () => data.subscription.unsubscribe();
  }, []);
  if (session === undefined) return <main className="content" role="status">Loading workspace...</main>;
  return session ? <Dashboard key={session.user.id} session={session} /> : <Landing />;
}

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>);
