import { app, BrowserWindow, Menu, Tray, dialog, ipcMain, nativeImage, net, safeStorage } from 'electron';
import updater from 'electron-updater';
import { readFile, writeFile, rename, mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { RefusedRequest, TallyClient } from '../../../../packages/tally-engine/src/index.ts';
import { datasets, sourceCollections, type SourceCollection } from '../../../../packages/types/src/index.ts';
import { uploadLimitBytes } from '../../../../packages/types/src/parts.ts';
import { receiptCsv } from '../../../../packages/report-engine/src/formats.ts';
import { previewCustomReport } from '../../../../packages/report-engine/src/custom.ts';
import { writeWorkbook } from '../../../../packages/report-engine/src/index.ts';
import { companyName, periodSchema, pushTaskSchema, reportSchema } from '../../../../packages/validation/src/index.ts';
import type { Settings, ConnectorState } from '../contract.ts';
import { PermanentError, readJson } from './read-json.ts';

const settingsSchema = z.object({
  api: z.union([z.literal(''), z.url()]),
  host: z.string(), port: z.number().int().min(1).max(65535),
  pollSeconds: z.number().int().min(30).max(600), startWithWindows: z.boolean(),
}).strict().refine(({ api }) => {
  if (!api) return true;
  const url = new URL(api);
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
    (url.protocol === 'https:' || (!app.isPackaged && url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname)));
}, 'Use the HTTPS API origin');
const pairSchema = z.object({ id: z.uuid(), credential: z.string().regex(/^td_[0-9a-f]{48}$/u) });
const persistedSchema = z.object({
  settings: settingsSchema, id: z.uuid().optional(), encrypted: z.string().optional(),
  companies: z.array(companyName).default([]),
});
const jobSchema = z.object({ id: z.uuid(), lease_id: z.uuid(), company: companyName,
  parameters: z.object({ period: periodSchema.optional(), voucher_type: companyName.optional(), report: reportSchema.optional(),
    dataset: z.enum([...datasets, 'source-snapshot']).optional(), ledger: companyName.optional(), preview: z.boolean().optional(),
    collection: z.custom<SourceCollection>((value) => typeof value === 'string' && Object.hasOwn(sourceCollections, value)).optional(),
    format: z.enum(['xlsx','csv','json']).optional(),
    push: z.object({ records: z.array(pushTaskSchema).min(1).max(50) }).optional() }) });
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
declare const __TALLY_CONNECTOR_DEFAULT_API__: string;
const defaultSettings: Settings = {
  api: __TALLY_CONNECTOR_DEFAULT_API__, host: '127.0.0.1', port: 9000, pollSeconds: 60, startWithWindows: false,
};
let stored: z.infer<typeof persistedSchema> = { settings: defaultSettings, companies: [] };
let window: BrowserWindow;
let tray: Tray;
let quitting = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | undefined;
let busy = false;
let failures = 0;
let cloud = 'Unpaired';
const activity: string[] = [];
const smokeTest = process.argv.includes('--connector-smoke-test');
const here = fileURLToPath(new URL('.', import.meta.url));

const config = () => join(app.getPath('userData'), 'connector.json');
const tally = () => new TallyClient(stored.settings.host, stored.settings.port);
const state = (): ConnectorState => ({ settings: stored.settings, deviceId: stored.id, authorisedCompanies: [...stored.companies], cloud, activity: [...activity] });
function log(message: string) {
  activity.unshift(`${new Date().toLocaleTimeString()}  ${message}`);
  activity.splice(50);
}
async function persist(next: typeof stored) {
  await writeFile(config() + '.tmp', JSON.stringify(next), { mode: 0o600 });
  await rename(config() + '.tmp', config());
  stored = next;
}

class CloudError extends Error {
  constructor(readonly status: number) { super(`Cloud request failed (HTTP ${status})`); }
}

async function request(path: string, body?: unknown, binary?: Uint8Array, lease?: string, contentType = xlsx, parts?: number) {
  if (!stored.settings.api) throw new Error('Enter the cloud API origin');
  const headers = new Headers();
  if (path === '/poll') {
    headers.set('X-Tally-Source-Snapshots', '1');
    headers.set('X-Tally-Connector-Version', app.getVersion());
  }
  if (path !== '/activate') {
    if (!stored.encrypted || !safeStorage.isEncryptionAvailable()) throw new Error('Device is unpaired');
    headers.set('Authorization', 'Bearer ' + safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64')));
  }
  let payload: BodyInit | undefined;
  if (binary && lease) {
    headers.set('Content-Type', contentType);
    headers.set('X-Lease-Id', lease);
    // The final upload of a divided result is the index of the parts already sent.
    if (parts) headers.set('X-Tally-Parts', String(parts));
    payload = Uint8Array.from(binary);
  } else if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }
  // net.fetch (Chromium's own network stack) is used here instead of the plain global fetch (Node's undici) because
  // it picks up the operating system's configured proxy automatically, the same way a browser or PowerShell's
  // Invoke-WebRequest does — undici does not, which left the connector unable to reach the cloud at all on a
  // hosted/cloud Tally server that only allows outbound internet through a proxy.
  // An upload of several MiB on a slow connection needs longer than a status call.
  const result = await net.fetch(new URL('/api/v1/connector' + path, stored.settings.api).toString(), {
    method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(binary ? 120_000 : 45_000),
  });
  if (!result.ok) throw new CloudError(result.status);
  return result.status === 204 ? undefined : result.json();
}

function schedule(seconds?: number) {
  clearTimeout(timer);
  if (!stored.id || quitting) return;
  const delay = seconds ?? Math.min(600, stored.settings.pollSeconds * 2 ** Math.min(failures, 5)) * (0.85 + Math.random() * 0.3);
  timer = setTimeout(() => void poll(), delay * 1000);
}

type Job = z.infer<typeof jobSchema>;

/** Runs one cloud job and reports its outcome. Returns whether the result was uploaded. */
async function execute(job: Job) {
  const path = '/jobs/' + job.id;
  const claim = { lease_id: job.lease_id };
  const { collection, dataset, period, push } = job.parameters;
  const label = push ? `push ${push.records.length} record${push.records.length === 1 ? '' : 's'}`
    : `${collection ?? dataset ?? 'receipts'}${period ? ' ' + period.from + ' to ' + period.to : ''}`;
  let directory: string | undefined;
  // Reading a long range from Tally can outlast the five-minute lease, so the lease is renewed while the job runs.
  let stage: 'processing' | 'uploading' = 'processing';
  const renewal = setInterval(() => void request(path + '/progress', { ...claim, status: stage }).catch(() => undefined), 60_000);
  let parts = 0;
  try {
    if (!stored.companies.includes(job.company)) throw new Error('Company is not authorised');
    await request(path + '/progress', { ...claim, status: 'processing' });
    if (push) {
      const outcomes = await tally().pushRecords(job.company, push.records);
      stage = 'uploading';
      await request(path + '/result', undefined, Buffer.from(JSON.stringify(outcomes)), job.lease_id, 'application/json');
      log(`Cloud push applied (${label})`);
      return true;
    }
    const { voucher_type, report, format, preview } = job.parameters;
    let bytes: Uint8Array;
    let contentType = xlsx;
    // Dataset and snapshot results are JSON. One too large for a single upload is sent as numbered parts as it is read.
    const json = await readJson(job, tally(), (part, number) => {
      stage = 'uploading';
      return request(path + '/parts/' + number, undefined, part, job.lease_id, 'application/json');
    });
    if (json) {
      ({ bytes, parts } = json);
      contentType = 'application/json';
    } else {
      if (!period) throw new PermanentError('The export is missing its reporting period');
      const extract = await tally().extract(job.company, period, voucher_type);
      if (preview) {
        bytes = Buffer.from(JSON.stringify(previewCustomReport(extract, report)));
        contentType = 'application/json';
      } else if (format === 'csv' || format === 'json') {
        bytes = Buffer.from(format === 'csv' ? receiptCsv(extract) : JSON.stringify({ ...extract, accounting_status: 'unreconciled' }));
        contentType = format === 'csv' ? 'text/csv' : 'application/json';
      } else {
        directory = await mkdtemp(join(tmpdir(), 'tally-job-'));
        const file = join(directory, 'receipts.xlsx');
        await writeWorkbook(extract, file, undefined, report);
        bytes = await readFile(file);
      }
    }
    if (bytes.byteLength > uploadLimitBytes) throw new PermanentError('Export is larger than the cloud limit. Choose a shorter period');
    stage = 'uploading';
    await request(path + '/result', undefined, bytes, job.lease_id, contentType, parts || undefined);
    log(`Cloud export uploaded (${label}${parts ? `, ${parts} parts` : ''})`);
    return true;
  } catch (error) {
    // Report why, so a refused request, a Tally timeout and an oversized upload can be told apart. A refusal would fail
    // the same way on every attempt, so the service is told not to retry it.
    const retry = !(error instanceof RefusedRequest || error instanceof PermanentError);
    const reason = (error instanceof Error ? error.message : 'unknown error').replace(/[^\x20-\x7e]/gu, ' ').trim().replace(/\.+$/u, '');
    const message = reason.length > 400 ? reason.slice(0, 397) + '...' : reason;
    log(`Cloud ${push ? 'push' : 'export'} failed (${label}): ${message}. ` +
      (retry ? 'The service may retry it.' : 'It was not retried because it would fail again.'));
    const body = retry ? { ...claim, message } : { ...claim, retry: false, message };
    await request(path + '/fail', body).catch(async (failure: unknown) => {
      // A cloud API that predates the retry/message fields rejects the unknown ones. Report the failure as before so
      // the job does not stay leased, falling back one field at a time until something this cloud API accepts works.
      if (failure instanceof CloudError && failure.status === 400) {
        await request(path + '/fail', retry ? claim : { ...claim, retry: false }).catch(() => undefined);
      }
    });
    return false;
  } finally {
    clearInterval(renewal);
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

function poll() {
  if (inFlight) return inFlight;
  if (!stored.id || busy) return Promise.resolve();
  clearTimeout(timer);
  inFlight = (async () => {
    let next: number | undefined;
    try {
      const { job } = z.object({ job: jobSchema.nullable() }).parse(await request('/poll'));
      cloud = 'Connected';
      failures = 0;
      // After a completed job, ask again straight away so that queued requests run back to back.
      if (job && await execute(job)) next = 2;
    } catch (error) {
      const revoked = error instanceof CloudError && error.status === 401;
      cloud = revoked ? 'Pairing revoked' : 'Offline or unavailable';
      if (failures === 0) log(cloud);
      failures += 1;
      if (revoked) {
        await persist({ settings: stored.settings, companies: [] }).catch(() => undefined);
      }
    } finally {
      inFlight = undefined;
      schedule(next);
    }
  })();
  return inFlight;
}

function ipc(name: string, handler: (input: unknown) => unknown, exclusive = false) {
  ipcMain.handle('connector:' + name, async (event, input: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('Request denied');
    }
    if (!exclusive) return handler(input);
    if (busy) throw new Error('Connector is busy');
    busy = true;
    try {
      await inFlight;
      return await handler(input);
    } finally {
      busy = false;
      schedule();
    }
  });
}

function trayImage() {
  const side = 16;
  const pixels = Buffer.alloc(side * side * 4);
  for (let y = 1; y < side - 1; y += 1) {
    for (let x = 1; x < side - 1; x += 1) {
      const glyph = ((y === 4 || y === 5) && x >= 4 && x <= 11) ||
        (y >= 6 && y <= 11 && (x === 7 || x === 8));
      const offset = (y * side + x) * 4;
      pixels.set(glyph ? [255, 255, 255, 255] : [231, 92, 33, 255], offset);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: side, height: side });
}

async function openWindow() {
  window = new BrowserWindow({
    width: 700, height: 760, show: !smokeTest, minWidth: 560, minHeight: 480, title: 'Tally Connector',
    webPreferences: { preload: join(here, '../preload/index.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => { if (!quitting) { event.preventDefault(); window.hide(); } });
  window.on('minimize', () => window.hide());
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (!app.isPackaged && devUrl) await window.loadURL(devUrl);
  else await window.loadFile(join(here, '../renderer/index.html'));
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.on('before-quit', () => { quitting = true; clearTimeout(timer); });
  app.whenReady().then(async () => {
    try { stored = persistedSchema.parse(JSON.parse(await readFile(config(), 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('Saved settings could not be loaded'); }
    const loading = openWindow();
    tray = new Tray(trayImage());
    tray.setToolTip('Tally Connector');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Tally Connector', click: showWindow },
      { label: 'Synchronise', click: () => void poll() },
      { label: 'Quit', click: () => app.quit() },
    ]));
    tray.on('double-click', showWindow);
    ipc('state', state);
    ipc('settings', async (raw) => {
      const settings = settingsSchema.parse(raw);
      new TallyClient(settings.host, settings.port);
      if (stored.id && new URL(settings.api).origin !== new URL(stored.settings.api).origin) {
        throw new Error('Sign out before changing the cloud origin');
      }
      if (stored.id && (settings.host !== stored.settings.host || settings.port !== stored.settings.port)) {
        await request('/companies', { names: [] });
        await persist({ ...stored, settings, companies: [] });
      } else await persist({ ...stored, settings });
      if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: settings.startWithWindows });
      return state();
    }, true);
    ipc('pair', async (raw) => {
      if (stored.id) throw new Error('Device is already paired');
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is unavailable');
      const code = z.string().regex(/^ta_[0-9a-f]{48}$/u).parse(raw);
      const pair = pairSchema.parse(await request('/activate', { code, name: hostname().slice(0, 120) }));
      await persist({ ...stored, id: pair.id, encrypted: safeStorage.encryptString(pair.credential).toString('base64') });
      cloud = 'Connected';
      log('Device paired');
      return state();
    }, true);
    ipc('discover', async () => {
      async function report(status: 'reachable' | 'no-company' | 'unreachable' | 'invalid-response') {
        if (stored.id) await request('/source-health', { tally_status: status, connector_version: app.getVersion() })
          .catch(() => log('Source test could not be reported to the workspace'));
      }
      try {
        const companies = (await tally().companies()).map(({ name }) => name);
        await report(companies.length ? 'reachable' : 'no-company');
        return companies;
      } catch (error) {
        const networkError = (error instanceof TypeError && error.message === 'fetch failed') ||
          (error instanceof Error && error.name === 'TimeoutError');
        await report(networkError ? 'unreachable' : 'invalid-response');
        if (networkError) {
          const { host, port } = stored.settings;
          throw new Error(`Could not reach Tally at ${host}:${port}. Check that TallyPrime or the synthetic server is running, then save the correct host and port.`);
        }
        throw error;
      }
    });
    ipc('authorise', async (raw) => {
      const names = z.array(companyName).max(100).parse(raw);
      const available = (await tally().companies()).map(({ name }) => name);
      if (names.some((name) => available.filter((candidate) => candidate === name).length !== 1)) {
        throw new Error('Choose uniquely named companies loaded in Tally');
      }
      await request('/companies', { names });
      await persist({ ...stored, companies: names });
      log('Company authorisation updated');
    }, true);
    ipc('sync', async () => { await poll(); return state(); });
    ipc('export', async (raw) => {
      const { company, from, to, voucherType } = z.object({
        company: companyName, from: z.iso.date(), to: z.iso.date(), voucherType: companyName,
      }).strict().parse(raw);
      const period = periodSchema.parse({ from, to });
      const selection = await dialog.showSaveDialog(window, { defaultPath: 'receipts.xlsx', filters: [{ name: 'Excel', extensions: ['xlsx'] }] });
      if (selection.canceled || !selection.filePath) return false;
      await writeWorkbook(await tally().extract(company, period, voucherType), selection.filePath);
      log('Local workbook exported');
      return true;
    }, true);
    ipc('archive', async (raw) => {
      const { company, collection, period, refresh } = z.object({ company: companyName,
        collection: z.custom<SourceCollection>((value) => typeof value === 'string' && Object.hasOwn(sourceCollections, value)),
        period: periodSchema.optional(), refresh: z.boolean(),
      }).strict().parse(raw);
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        defaultPath: 'tally-source.sqlite', filters: [{ name: 'SQLite archive', extensions: ['sqlite'] }],
      });
      if (canceled || !filePath) return;
      const { archiveSource } = await import('../../../../packages/tally-engine/src/archive.ts');
      const { host, port } = stored.settings;
      const result = await archiveSource({ client: tally(), company, collection, dates: period,
        connection: `${host}:${port}`, file: filePath, batchDays: 1, refresh });
      log(`Local archive contains ${result.records} records for this request (${result.reused} batches reused)`);
    }, true);
    let archiveFile: string | undefined;
    function selectedArchive() {
      if (!archiveFile) throw new Error('Open a local source archive first');
      return archiveFile;
    }
    ipc('openArchive', async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        properties: ['openFile'], filters: [{ name: 'SQLite archive', extensions: ['sqlite'] }],
      });
      const file = filePaths[0];
      if (canceled || !file) return null;
      const { archiveBatches } = await import('../../../../packages/tally-engine/src/archive-reader.ts');
      const page = archiveBatches(file);
      archiveFile = file;
      return page;
    }, true);
    ipc('archiveBatches', async (raw) => {
      const after = z.number().int().nonnegative().parse(raw);
      const { archiveBatches } = await import('../../../../packages/tally-engine/src/archive-reader.ts');
      return archiveBatches(selectedArchive(), { after });
    }, true);
    ipc('archiveRecords', async (raw) => {
      const { snapshot, after, search } = z.object({ snapshot: z.number().int().positive(),
        after: z.number().int().nonnegative(), search: z.string().max(256),
      }).strict().parse(raw);
      const { archiveRecords } = await import('../../../../packages/tally-engine/src/archive-reader.ts');
      return archiveRecords(selectedArchive(), snapshot, { after, search, limit: 20 });
    }, true);
    ipc('logout', async () => {
      try { await request('/logout'); } catch (error) {
        if (!(error instanceof CloudError && error.status === 401)) throw error;
      }
      await persist({ settings: stored.settings, companies: [] });
      cloud = 'Unpaired';
      log('Device signed out');
      return state();
    }, true);
    await loading;
    if (smokeTest) {
      const ready: unknown = await window.webContents.executeJavaScript(
        `(async () => {
          const value = await window.connector.state();
          for (let attempt = 0; attempt < 40; attempt++) {
            if (document.querySelector('main h1')?.textContent === 'Tally Connector') return !!value.settings;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return false;
        })()`,
      );
      app.exit(ready === true ? 0 : 1);
      return;
    }
    void poll();
    if (app.isPackaged && process.env.TALLY_UPDATE_FEED_URL) {
      try {
        const feed = new URL(process.env.TALLY_UPDATE_FEED_URL);
        if (feed.protocol !== 'https:' || feed.username || feed.password) throw new Error('Invalid update origin');
        updater.autoUpdater.setFeedURL({ provider: 'generic', url: feed.href });
        void updater.autoUpdater.checkForUpdatesAndNotify().catch(() => log('Update check unavailable'));
      } catch { log('Update feed configuration is invalid'); }
    }
  }).catch((error: unknown) => {
    if (smokeTest) { console.error(error); app.exit(1); }
    else { dialog.showErrorBox('Tally Connector', 'The connector could not start.'); app.quit(); }
  });
}
