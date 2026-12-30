import { mkdir, open, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = process.argv[2];
const name = installer && basename(installer);
const match = name && /^TallyConnector-Setup-(\d+\.\d+\.\d+)\.exe$/u.exec(name);
if (!match) throw new Error('Pass the path to the Windows connector installer');
const [, version] = match;

const output = fileURLToPath(new URL('dist/connector-installer-parts/', import.meta.url));
const input = await open(installer, 'r');
const maxPartSize = 20 * 1024 * 1024;
try {
  const { size } = await input.stat();
  if (size < 1 || size > maxPartSize * 20) throw new Error('Invalid installer size');
  await mkdir(output, { recursive: true });
  const parts = [];
  for (let position = 0; position < size;) {
    const part = Buffer.alloc(Math.min(maxPartSize, size - position));
    const { bytesRead } = await input.read(part, 0, part.length, position);
    if (!bytesRead) throw new Error('Installer ended unexpectedly');
    await writeFile(join(output, `part-${parts.length}.bin`), part.subarray(0, bytesRead));
    parts.push(bytesRead);
    position += bytesRead;
  }
  await writeFile(join(output, 'manifest.json'), JSON.stringify({ name, parts }));
} finally {
  await input.close();
}

// Packaging alone never makes a build the live download - that is still a deliberate publish, not a side effect of
// having a file ready. It only happens here when SUPABASE_SERVICE_ROLE_KEY is present, so a plain package run (e.g.
// in CI, or while testing a build locally) can never accidentally push it to every customer.
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CONNECTOR_DOWNLOAD_URL } = process.env;
if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
  const url = CONNECTOR_DOWNLOAD_URL || 'https://tally-workspace-pilot.pages.dev/connector-download';
  const response = await fetch(new URL('/rest/v1/software_versions', SUPABASE_URL), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      Prefer: 'resolution=merge-duplicates',
    },
    body: JSON.stringify([{ version, url, published_at: new Date().toISOString() }]),
  });
  if (!response.ok) throw new Error(`Publishing v${version} as the live download failed: ${response.status} ${await response.text()}`);
  console.log(`Published v${version} as the live connector download.`);
} else {
  console.log(`Packaged v${version}. Publish it as the live download from the dashboard's admin panel, ` +
    'or set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to publish it automatically next time.');
}
