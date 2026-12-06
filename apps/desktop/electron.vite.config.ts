import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';

export default defineConfig(({ command }) => {
  if (command === 'serve') {
    const require = createRequire(import.meta.url);
    // Electron can install its executable on first use. Resolve it through its package entry point.
    process.env.ELECTRON_EXEC_PATH ||= require('electron') as string;
    delete process.env.ELECTRON_RUN_AS_NODE;
  }
  const configuredApi = process.env.TALLY_CONNECTOR_DEFAULT_API;
  const apiOrigin = configuredApi ? new URL(configuredApi) : undefined;
  if (apiOrigin && (apiOrigin.protocol !== 'https:' || apiOrigin.username || apiOrigin.password ||
      apiOrigin.pathname !== '/' || apiOrigin.search || apiOrigin.hash)) {
    throw new Error('TALLY_CONNECTOR_DEFAULT_API must be an HTTPS origin');
  }
  return {
    main: {
      define: { __TALLY_CONNECTOR_DEFAULT_API__: JSON.stringify(apiOrigin?.origin ?? '') },
      plugins: [externalizeDepsPlugin({ exclude: ['exceljs', 'decimal.js', 'fast-xml-parser', 'zod'] })],
    },
    preload: { build: { rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } } },
    renderer: { plugins: [react()], server: { host: '127.0.0.1', port: 5174 } },
  };
});
