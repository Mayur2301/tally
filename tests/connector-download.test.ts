import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onRequest } from '../apps/web/functions/[[path]].ts';

test('connector installer parts are private and a member gets one complete installer', async () => {
  const root = 'https://workspace.example';
  const assets = {
    async fetch(request: Request) {
      const name = new URL(request.url).pathname.split('/').at(-1);
      return name === 'manifest.json'
        ? Response.json({ name: 'TallyConnector-Setup-1.0.0.exe', parts: [2, 3] })
        : new Response(name === 'part-0.bin' ? 'ab' : 'cde');
    },
  };
  const api = {
    async fetch(request: Request) {
      assert.equal(new URL(request.url).pathname, '/api/v1/connector-download/access');
      return new Response(null, { status: request.headers.get('Authorization') === 'Bearer member' ? 204 : 403 });
    },
  };
  const get = (pathname: string, authorization?: string) => onRequest({
    request: new Request(root + pathname, { headers: authorization ? { Authorization: authorization } : undefined }),
    env: { ASSETS: assets, TALLY_API: api },
  });
  assert.equal((await get('/connector-installer-parts/part-0.bin')).status, 404);
  assert.equal((await get('/connector-download')).status, 401);
  assert.equal((await get('/connector-download', 'Bearer outsider')).status, 403);
  const response = await get('/connector-download', 'Bearer member');
  assert.equal(response.headers.get('X-Installer-Size'), '5');
  assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="TallyConnector-Setup-1.0.0.exe"');
  assert.equal(await response.text(), 'abcde');
});
