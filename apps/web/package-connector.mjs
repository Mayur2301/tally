import { mkdir, open, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = process.argv[2];
const name = installer && basename(installer);
if (!name || !/^TallyConnector-Setup-\d+\.\d+\.\d+\.exe$/u.test(name)) {
  throw new Error('Pass the path to the Windows connector installer');
}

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
