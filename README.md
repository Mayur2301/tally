# Tally Workspace

Tally Workspace connects TallyPrime to a browser workspace through a Windows connector. The monorepo includes a Vite/React web app, Hono Worker, Supabase migrations, Electron connector and a standalone CLI.

## Available workflows

- Register, create an organisation, pair a Windows device using a one-time code and authorise loaded companies.
- Request native Tally datasets as JSON and receipt exports as XLSX, CSV or JSON. Monitor jobs and use expiring download links when an export completes.
- Select, label and reorder report columns, filter rows and configure totals. Use saved templates and recurring reports when the plan includes them.
- Invite teammates with company-specific access, manage API keys, review subscription usage and administer pricing and limits.

See [local setup, Windows installation and Cloudflare deployment](docs/deployment.md), [API documentation](docs/api.md) and [the architecture plan](docs/architecture.md).

## Run the synthetic example

Install Node.js 24 LTS or Node.js 22.18+ and run the following in PowerShell.

```powershell
npm.cmd ci
npm.cmd run mock:tally
```

In a second terminal, run the commands below. The synthetic server only listens on loopback port 19000.

```powershell
npm.cmd run tally -- companies --port 19000
npm.cmd run tally -- export --port 19000 --company "Synthetic & Co" --from 2026-04-01 --to 2026-04-30 --native-totals tests/fixtures/synthetic-totals.json --output synthetic.xlsx
```

The workbook includes scope, ledgers, receipts, receipt postings and debit and credit totals by ledger. Exact source amounts remain available as text, and representable amounts are numeric cells. The CLI refuses to overwrite an existing workbook.

Run the checks with `npm.cmd run typecheck`, `npm.cmd run lint`, `npm.cmd test` and `npm.cmd run build`. Run `npm.cmd run tally -- --help` for CLI options.

Live reconciliation and hosted Supabase/Cloudflare validation are pending. See [the live validation procedure and current limits](docs/tally-validation.md). Native financial statements and outstanding reports are delivered as source-layout JSON, so callers can inspect the source without treating it as normalized or reconciled accounting data. GST, detailed allocation and inventory movement mappings, payment collection and some administration workflows remain open.
