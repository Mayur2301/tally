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

## Enterprise delivery and verification

The existing SaaS already pairs a Windows connector with an organisation, authorises companies, queues leased export jobs, controls access through company membership, and retains result files in private storage. The dashboard already has customer ledger exports, receipt workbooks, report templates, scheduling and subscription administration. These paths remain the entry points for existing customers.

| Phase | Delivery and verification |
| --- | --- |
| 1. Audit | Reuse existing organisation, device, company, job, permission and export primitives. The hosted product stores result files and does not yet operate a continuously replicated ledger warehouse. |
| 2. Connectivity | Reuse the configurable HTTP/XML interface for local or privately reachable Windows installations. Device diagnostics record the last explicit Tally test independently of the cloud heartbeat. Validate LAN, VPS and provider-approved forwarding separately. Official TallyPrime Cloud Access needs evidence from an actual supported environment. |
| 3–4. Discovery and preservation | The local archive requests provider-returned fields for a fixed source collection registry. Retain decoded XML, hashes and nested JSON. Verify the native schemas and build versioned field and relationship registries before extending coverage to payroll or custom collections. |
| 5–6. Local warehouse and resilient extraction | The connector and CLI archive source batches to SQLite with atomic writes, content deduplication, date partitioning, adaptive splitting and persistent resume. Next, add stable source identities, local browse/search, durable background scheduling and source-side filters for oversized masters. |
| 7–10. Cloud data and browsing | Workspace owners can queue a company-scoped snapshot for a compatible connector, validate its source hash on upload and inspect the retained private result in the dashboard. This path uses the export quota, retention and 8 MiB job limit. Next, add persistent cloud storage modes, versioned relational projections, server-side record cursors and multi-batch ingest. Require hosted tenant tests before release. |
| 11–12. Analytics and reconciliation | Implement authoritative reconciliation, identity resets, restorations and deletion detection before deriving financial KPIs. Add drill-downs and saved dashboards on reconciled data. |
| 13–14. Imports and API | Write execution (`POST /api/v1/push/jobs`) is implemented with its required safeguards: per-company owner approval (`write_enabled`, dashboard-only), an identity map keyed by the caller's own externalId that resolves repeats to an alter instead of a duplicate create, a distinct `unknown` outcome for a push whose result was never confirmed, read-back of every created or altered record, and native Tally duplicate detection via `REMOTEID`. Writable so far: ledgers, groups, stock items, stock groups, cost centres and vouchers of any type, with GST- and inventory-batch-specific fields still out of scope. Verified so far against the synthetic connector and a real local Postgres (`supabase/migrations/202612190001_push_records.sql`); verification against a live TallyPrime company, per the row below, is still outstanding before this is production-ready. Extend OpenAPI with paginated records, field permissions and signed webhooks as those functions are implemented. |
| 15. Release verification | Run desktop packaging, hosted tenant regression tests, native Tally verification and failure recovery benchmarks before marking each environment or module production-ready. |

### Local archive benchmark

Measured on the Windows development workstation using Node SQLite and batches of 1,000 synthetic voucher records with nested ledger and bill allocation JSON. The timings include generating synthetic records and XML, hashing, inserting both representations and closing the local database. The 50-row page uses the batch and ordinal primary key. RSS is sampled at batch creation during the same process, so it is not an isolated peak memory measurement. These figures do not measure Tally HTTP throughput, cloud transfer, or reconciliation.

| Vouchers | Write time | SQLite size | Sampled RSS | Page of 50 |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 0.10 s | 4.1 MiB | 75 MiB | 1.04 ms |
| 100,000 | 0.73 s | 40.6 MiB | 80 MiB | 1.01 ms |
| 200,000 | 1.30 s | 81.2 MiB | 99 MiB | 0.97 ms |
| 500,000 | 3.32 s | 203.2 MiB | 102 MiB | 1.14 ms |
| 1,000,000 | 10.78 s | 406.6 MiB | 138 MiB | 2.27 ms |
