type Fetcher = { fetch(request: Request): Promise<Response> };
type Context = {
  request: Request;
  env: { TALLY_API: Fetcher; ASSETS: Fetcher };
};

const partPath = '/connector-installer-parts/';
const apiPaths = new Set(['/health', '/pricing', '/connector-release', '/docs', '/openapi.json']);

function installerError(error: string, status: number) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function downloadInstaller({ request, env }: Context, url: URL) {
  if (request.method !== 'GET' && request.method !== 'POST') return installerError('Method not allowed', 405);
  let authorization = request.headers.get('Authorization');
  if (request.method === 'POST') {
    if (request.headers.get('Origin') !== url.origin) return installerError('Invalid download origin', 403);
    if (!request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
      return installerError('Invalid download request', 400);
    }
    const length = Number(request.headers.get('Content-Length'));
    if (!Number.isSafeInteger(length) || length < 1 || length > 8192) return installerError('Invalid download request size', 400);
    const token = (await request.formData()).get('access_token');
    if (typeof token !== 'string' || !/^[\w.-]{1,4096}$/u.test(token)) return installerError('Invalid download session', 401);
    authorization = 'Bearer ' + token;
  }
  if (!authorization) return installerError('Sign in to download the Windows connector', 401);
  const auth = await env.TALLY_API.fetch(new Request(new URL('/api/v1/connector-download/access', url), {
    headers: { Authorization: authorization },
  }));
  if (auth.status !== 204) return auth;

  const asset = (name: string) => env.ASSETS.fetch(new Request(new URL(partPath + name, url)));
  const metadata = await asset('manifest.json');
  if (!metadata.ok || !metadata.headers.get('Content-Type')?.includes('application/json')) {
    return installerError('Connector release unavailable', 404);
  }
  const manifest = await metadata.json() as { name: string; parts: number[] };
  if (!/^TallyConnector-Setup-\d+\.\d+\.\d+\.exe$/u.test(manifest.name) ||
      !Array.isArray(manifest.parts) || manifest.parts.length < 1 || manifest.parts.length > 20 ||
      !manifest.parts.every((size) => Number.isInteger(size) && size > 0 && size <= 20 * 1024 * 1024)) {
    return installerError('Connector release unavailable', 500);
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let part = 0;
  let partSize = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!cancelled) {
        if (!reader) {
          if (part === manifest.parts.length) { controller.close(); return; }
          const response = await asset('part-' + part + '.bin');
          if (cancelled) { await response.body?.cancel(); return; }
          if (!response.ok || !response.body) throw new Error('Installer part unavailable');
          reader = response.body.getReader();
          partSize = 0;
        }
        const data = await reader.read();
        if (cancelled) return;
        if (!data.done) {
          partSize += data.value.byteLength;
          if (partSize > manifest.parts[part]!) throw new Error('Installer part has unexpected length');
          controller.enqueue(data.value);
          return;
        }
        reader.releaseLock();
        reader = undefined;
        if (partSize !== manifest.parts[part]) throw new Error('Installer part ended early');
        part += 1;
      }
    },
    async cancel() {
      cancelled = true;
      await reader?.cancel();
    },
  });
  const totalSize = manifest.parts.reduce((total, size) => total + size, 0);
  return new Response(stream, { headers: {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment; filename="' + manifest.name + '"',
    // A declared length lets the browser detect a connection that drops mid-download instead of silently
    // saving a short, corrupted file — important on a slow or proxied connection, where that otherwise shows
    // no error at all until the installer's own integrity check fails.
    'Content-Length': String(totalSize),
    'X-Installer-Size': String(totalSize),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  } });
}

export function onRequest(context: Context) {
  const url = new URL(context.request.url);
  if (url.pathname === '/connector-download') return downloadInstaller(context, url);
  if (url.pathname.startsWith('/api/v1/') || apiPaths.has(url.pathname)) {
    return context.env.TALLY_API.fetch(context.request);
  }
  return installerError('Not found', 404);
}
