# Implementation plan

1. Build and test a local read-only extraction path for loaded companies, ledgers and receipts. Export an XLSX per selected company and compare receipt totals to an independently supplied native report.
2. Put the extraction and workbook packages behind a sandboxed Electron renderer and build an x64 NSIS installer.
3. Implement Supabase tenant and company authorization, pairing, scoped credentials, atomic leased jobs and expiring private exports. Expose Hono REST endpoints on Workers.
4. Build the Vite dashboard, report builder and administration views against the API. Add plan enforcement, scheduled reports and release updates.
5. Validate accounting results against live TallyPrime versions and features. Exercise tenant isolation, installer behavior, deployment and resource limits before release.

# Architecture

The local CLI serves as the first entry point to the same extraction and reporting packages intended for Electron. Type definitions and input validation live in npm workspaces. Tally HTTP requests originate on the operator's Windows machine and use fixed read-only XML bodies. A selected company is checked against loaded companies. Source amounts stay decimal strings until an Excel cell can represent them within Excel's numeric precision. Receipt posting rows remain separate from reconciliation values.

Cloudflare Pages serves the built Vite frontend. The Hono Worker validates Supabase user sessions and scoped API credentials, checks tenant and company access, and calls PostgreSQL for transactional pairing, quotas, claiming and lease updates. Connectors make outbound HTTPS requests and execute an allowlist of read-only export operations. Temporary export objects use private Supabase Storage with short-lived access. Jobs and object cleanup are bounded by expiry and usage limits. Local extraction is independent of cloud availability.

The workspace started as a stock Next.js scaffold. The requested Vite architecture replaces that scaffold as the browser application entry point. Connector releases are packaged separately as Windows x64 NSIS installers.
