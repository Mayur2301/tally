import { lazy, Suspense, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, Building2, Monitor, Users } from 'lucide-react';

const Workbook = lazy(() => import('./SyncedReceipts.tsx'));
type Subscription = { plan_id: string; complimentary: boolean; device_limit_override: number | null };
type Workspace = { id: string; name: string; subscriptions: Subscription | null };
type User = { id: string; email: string | null; confirmed: boolean; last_sign_in_at: string | null;
  pilot_access: boolean; pilot_access_managed: boolean;
  memberships: { role: string; organisation: Workspace | null }[] };
type Export = { id: string; company_id: string; created_at: string; expires_at: string;
  format?: string; tally_companies?: { name: string } | null };
type Detail = { workspace: Workspace & { subscriptions: Subscription & { subscription_plans: { device_limit: number; monthly_exports: number } } };
  devices: { id: string; name: string; last_seen_at: string | null; revoked_at: string | null }[];
  exports_this_month: number; exports: Export[] };
type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const formatDate = (date: string) => new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const pageSize = 25;

export default function PlatformWorkspaces({ request, userId, plans }: {
  request: Request; userId: string; plans: { id: string }[];
}) {
  const cache = useQueryClient();
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState('');
  const [workspace, setWorkspace] = useState<Workspace>();
  const [exportPage, setExportPage] = useState(0);
  const [view, setView] = useState<Export>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const users = useQuery({ queryKey: ['platform-users', userId, page],
    queryFn: () => request<{ data: User[]; next_page: number | null }>('/admin/users?page=' + page) });
  const workspaces = useQuery({ queryKey: ['platform-workspaces', userId],
    queryFn: () => request<{ data: Workspace[] }>('/admin/organisations') });
  const detailsPath = workspace && '/admin/organisations/' + workspace.id;
  const details = useQuery({ queryKey: ['platform-workspace-data', userId, workspace?.id, exportPage], enabled: !!detailsPath,
    queryFn: () => request<{ data: Detail }>(detailsPath + '/data?limit=' + pageSize + '&offset=' + exportPage * pageSize), gcTime: 0 });
  const rawPreview = useQuery({
    queryKey: ['platform-raw-export', userId, workspace?.id, view?.id], enabled: !!view && view.format !== 'xlsx',
    gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!view) throw new Error('Choose an export first');
      const response = await fetch(await exportUrl(view, 'view'), { signal });
      if (!response.ok || !response.body) throw new Error('Could not load this export');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const limit = 128 * 1024;
      let used = 0;
      let text = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) return { text: text + decoder.decode(), truncated: false };
          const remaining = limit - used;
          if (value.length > remaining) {
            text += decoder.decode(value.subarray(0, remaining), { stream: true });
            return { text, truncated: true };
          }
          text += decoder.decode(value, { stream: true });
          used += value.length;
        }
      } finally { await reader.cancel(); }
    },
  });
  const select = (item?: Workspace) => {
    setWorkspace(item); setExportPage(0); setView(undefined); setNotice(''); setError('');
  };
  const rows = users.data?.data.filter((user) => (user.email ?? user.id).toLowerCase().includes(filter.trim().toLowerCase()));
  const plan = details.data?.data.workspace.subscriptions;
  const choices = workspaces.data?.data ?? [];
  const allChoices = workspace && !choices.some(({ id }) => id === workspace.id) ? [...choices, workspace] : choices;
  const problem = error || users.error?.message || workspaces.error?.message || details.error?.message;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const override = String(data.get('device_limit') ?? '').trim();
    setBusy(true); setError(''); setNotice('');
    try {
      await request(detailsPath + '/plan', { method: 'POST', body: JSON.stringify({
        plan_id: data.get('plan'), complimentary: data.has('complimentary'), device_limit_override: override ? Number(override) : null,
      }) });
      await Promise.all([details.refetch(), users.refetch(), workspaces.refetch(), cache.invalidateQueries({ queryKey: ['usage'] })]);
      setNotice('Workspace subscription updated.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update subscription'); }
    finally { setBusy(false); }
  }

  async function exportUrl(item: Export, purpose: 'view' | 'download') {
    const { url } = await request<{ url: string }>(detailsPath + '/exports/' + item.id, {
      method: 'POST', body: JSON.stringify({ purpose }),
    });
    return url;
  }

  async function download(item: Export) {
    setBusy(true); setError('');
    try { window.location.assign(await exportUrl(item, 'download')); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not download export'); }
    finally { setBusy(false); }
  }
  async function setAccess(user: User) {
    setBusy(true); setError(''); setNotice('');
    try {
      await request('/admin/users/' + user.id + '/pilot-access', { method: 'POST', body: JSON.stringify({ allowed: !user.pilot_access }) });
      await users.refetch();
      setNotice(user.pilot_access ? 'Pilot dashboard access removed.' : 'Pilot dashboard access granted.');
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not update pilot access'); }
    finally { setBusy(false); }
  }

  return <>
    {problem && <p className="notice" role="alert">{problem}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    <section className="panel">
      <div className="admin-heading"><Users size={19} /><h2>Users and workspaces</h2></div>
      <label className="admin-filter">Filter this page by email<input value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      {users.isLoading ? <p role="status">Loading users…</p> : rows?.length ? <ul className="records admin-user-list">
        {rows.map((user) => <li key={user.id}><div><strong>{user.email ?? user.id}</strong>
          <p>{user.confirmed ? 'Confirmed' : 'Confirmation pending'} · {user.last_sign_in_at ? 'Last sign-in ' + formatDate(user.last_sign_in_at) : 'No sign-in recorded'}</p>
          <div className="inline">{user.memberships.length ? user.memberships.map(({ role, organisation }) => organisation && <button
            className="secondary" key={organisation.id} onClick={() => select(organisation)}><Building2 size={15} />
            {organisation.name} · {role}</button>) : <span>No workspace membership</span>}</div>
        </div>{user.pilot_access_managed && <button className="secondary" disabled={busy} onClick={() => void setAccess(user)}>
          {user.pilot_access ? 'Remove pilot access' : 'Grant pilot access'}
        </button>}</li>)}
      </ul> : <p>No matching users.</p>}
      <div className="inline"><button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span>Page {page}</span><button className="secondary" disabled={!users.data?.next_page} onClick={() => setPage(page + 1)}>Next</button></div>
    </section>
    <section className="panel">
      <h2>Workspace subscription and synced data</h2>
      <label className="admin-filter">Workspace<select value={workspace?.id ?? ''} onChange={(event) => select(allChoices.find((item) => item.id === event.target.value))}>
        <option value="">Select a workspace</option>{allChoices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      {workspace && details.isLoading && <p role="status">Loading workspace…</p>}
      {workspace && plan && details.data && <>
        <form className="export-form" key={[workspace.id, plan.plan_id, plan.complimentary, plan.device_limit_override].join(':')} onSubmit={(event) => void save(event)}>
          <label>Plan<select name="plan" defaultValue={plan.plan_id} required>
            {plans.map(({ id }) => <option key={id} value={id}>{id}</option>)}</select></label>
          <label>Device limit override<input name="device_limit" type="number" min="1" max="100"
            defaultValue={plan.device_limit_override ?? ''} placeholder={'Plan limit: ' + plan.subscription_plans.device_limit} /></label>
          <label className="report-toggle"><input type="checkbox" name="complimentary" defaultChecked={plan.complimentary} /> Complimentary access</label>
          <button className="primary" disabled={busy || !plans.length}>Save subscription</button>
        </form>
        <p>{details.data.data.devices.filter((device) => !device.revoked_at).length} / {plan.device_limit_override ?? plan.subscription_plans.device_limit} active devices · {details.data.data.exports_this_month} / {plan.subscription_plans.monthly_exports} exports this month</p>
        {!!details.data.data.devices.length && <ul className="records">{details.data.data.devices.map((device) => <li key={device.id}>
          <Monitor size={16} /><div><strong>{device.name}</strong><p>{device.revoked_at ? 'Revoked' : device.last_seen_at ? 'Last seen ' + formatDate(device.last_seen_at) : 'Awaiting heartbeat'}</p></div>
        </li>)}</ul>}
        <h3>Retained synced exports</h3>
        {details.data.data.exports.length ? <div className="table-scroll"><table>
          <thead><tr><th>Company</th><th>Requested</th><th>Expires</th><th>Actions</th></tr></thead>
          <tbody>{details.data.data.exports.map((item) => <tr key={item.id}>
            <td>{item.tally_companies?.name ?? 'Tally company'}</td><td>{formatDate(item.created_at)}</td><td>{formatDate(item.expires_at)}</td>
            <td><div className="inline">
              <button className="secondary" onClick={() => setView(item)}>View</button>
              <button className="secondary" disabled={busy} onClick={() => void download(item)}><ArrowDownToLine size={15} /> Download {item.format?.toUpperCase()}</button>
            </div></td>
          </tr>)}</tbody>
        </table></div> : <p>No retained exports on this page.</p>}
        {(exportPage > 0 || details.data.data.exports.length === pageSize) && <div className="inline">
          <button className="secondary" disabled={!exportPage} onClick={() => setExportPage(exportPage - 1)}>Previous exports</button>
          <button className="secondary" disabled={details.data.data.exports.length < pageSize} onClick={() => setExportPage(exportPage + 1)}>Next exports</button>
        </div>}
        {view && <section className="admin-export-view"><div className="page-head"><h3>{view.tally_companies?.name ?? 'Tally company'} receipt export</h3>
          <button className="secondary" onClick={() => setView(undefined)}>Close preview</button></div>
          {view.format === 'xlsx' ? <Suspense fallback={<p role="status">Loading workbook viewer…</p>}>
            <Workbook key={view.id} cacheKey={['platform', userId, workspace.id, view.id]} companyId={view.company_id} getUrl={() => exportUrl(view, 'view')} />
          </Suspense> : rawPreview.isPending ? <p role="status">Loading export…</p> : rawPreview.error ?
            <p role="alert">{rawPreview.error.message}</p> : <><pre className="export-text-preview">{rawPreview.data?.text}</pre>
              {rawPreview.data?.truncated && <p>Showing the first 128 KB. Download the export for the full file.</p>}</>}
        </section>}
      </>}
    </section>
  </>;
}
