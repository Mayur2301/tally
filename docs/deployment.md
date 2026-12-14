# Run and deploy Tally Workspace

## Local development

1. Install Node.js 24 and run `npm ci` at the repository root.
2. Create a Supabase project or start a local Supabase instance. Apply the SQL in `supabase/migrations` in order. The migration provisions the plans and a private Excel bucket. Configure Supabase Auth's site URL and allowed callback URLs for your web origin.
3. Copy `apps/api/.dev.vars.example` to `apps/api/.dev.vars`. Enter the Supabase URL and server-only service-role key. Use the actual web origin as `WEB_ORIGIN`.
4. Copy `apps/web/.env.example` to `apps/web/.env.local`. Set the Supabase URL, publishable key and Worker URL. Use separate shells for `npm run dev -w @tally/api`, `npm run dev -w @tally/web` and `npm run dev -w @tally/desktop`.
5. Register on the web app, create an organisation and use Connected devices to generate an activation code. In the desktop app, save the API origin and Tally connection, pair the device, discover companies and authorise the selected company.
6. Request a receipt workbook and watch Export history. Once the job completes, its download link is generated on demand. The connector must remain running with the selected company loaded.

The unpackaged Electron development build accepts HTTP to loopback for the local Worker. Packaged builds require an HTTPS API origin. The independent local CLI can run against the synthetic Tally server without these services. See the README for that example.

## Cloudflare and Supabase

Apply the SQL migration to the target Supabase project. Create a Cloudflare Pages project and configure the site origin in Supabase Auth. Store the Supabase service-role credential as the Worker's `SUPABASE_SERVICE_ROLE_KEY` secret. Configure `SUPABASE_URL` and the exact Pages origin as `WEB_ORIGIN` bindings.

For the GitHub deploy workflow, supply `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as production environment secrets. Set `PAGES_PROJECT`, `WEB_ORIGIN`, `VITE_API_ORIGIN`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and optionally `VITE_CONNECTOR_DOWNLOAD_URL` as environment variables. The service-role secret is written directly to the Worker. Keep it out of Vite variables and release artifacts.

Set `VITE_PRIVACY_URL` and `VITE_TERMS_URL` to the deployment operator's published policies. The app links to these pages on its public landing page.

For a manual frontend deploy, build the web workspace and deploy `apps/web/dist` to the Pages project. The Worker build is declared in `apps/api/wrangler.toml`. Its health endpoint is `/health`. Its scheduled job removes expired exports and abandoned uploads in bounded batches. Review Cloudflare and Supabase project quotas before opening registration.

A JSON result larger than 8 MiB is stored in the `tally-exports` bucket as numbered parts (`<org>/<job>/<lease>.part-0001.json`) beside the index that is recorded as the export file. No migration is involved. The scheduled job keeps the parts of an export while its index is retained, and removes the parts of expired and abandoned uploads with the other orphaned objects. Deploy the API Worker before the connector that sends parts (1.0.14 or later). An older API rejects the part routes, and an older connector keeps working against the new API.

The pilot Worker is named `tally-workspace-api-pilot` and keeps its variables and secret outside the repository, so deploy it from `apps/api` with `npx wrangler deploy --name tally-workspace-api-pilot --keep-vars`. Without `--keep-vars`, Wrangler replaces the dashboard variables (`WEB_ORIGIN`, `SUPABASE_URL`, `PUBLIC_REGISTRATION`, `PILOT_ALLOWED_USER_IDS`) with none. Confirm afterwards with `npx wrangler versions view <version> --name tally-workspace-api-pilot`.

## Windows installer

Run `npm run dist -w @tally/desktop -- --publish never` on Windows. The x64 NSIS installer is written to `apps/desktop/release`. Open the installed application from its desktop or Start Menu shortcut. Closing the window hides it to the tray. Use the tray menu to quit or sync. Windows Settings can uninstall it.

Use a GitHub release tag matching the desktop app version. The release workflow verifies the migrations and builds and smoke-tests the installer on Windows, then publishes the installer and updater metadata for tags. After configuring and verifying your release source, set `TALLY_UPDATE_FEED_URL` in the connector environment to its HTTPS update feed. The default local build is unsigned.

### Signed-in download on the pilot

Build the installer with `TALLY_CONNECTOR_DEFAULT_API=https://tally-workspace-pilot.pages.dev` in the environment. Build the web workspace with `VITE_API_ORIGIN` set to the same origin, `VITE_PILOT_MODE=false` and `VITE_WORKSPACE_CONNECTOR_DOWNLOAD=true`. After the web build, run `node apps/web/package-connector.mjs` with the path to the newly built installer. Deploy Pages from the web workspace so Wrangler picks up its Worker service binding and download function.

The pilot shows **Download connector** inside the dashboard. The download requires a signed-in organisation member. Each installer part stays behind the Pages function and the browser receives one executable. Sign the installer before distributing it beyond the pilot.

### Public registration on the hosted workspace

The hosted pilot has been open to public registration since 14 December 2026: the Worker has `PUBLIC_REGISTRATION=true` and Pages is built with `VITE_PILOT_MODE=false`. To limit it to approved accounts again, deploy the Worker with `--keep-vars --var PUBLIC_REGISTRATION:false` and build Pages with `VITE_PILOT_MODE=true`.

Build Pages with `VITE_PILOT_MODE=false` and deploy the Worker with `--keep-vars --var PUBLIC_REGISTRATION:true` to enable self-service registration. Keep `VITE_WORKSPACE_CONNECTOR_DOWNLOAD=true` for downloads by signed-in workspace members. The hosted Supabase project has email confirmation disabled for immediate registration and password sign-in. Its Auth Site URL and allowed confirmation redirect point to the live Pages origin. These Supabase Auth settings are managed in the hosted project.

Provision platform administrators from a trusted database session by inserting the authorised Supabase Auth user UUID into `public.platform_admins`. Existing plan prices are initial configuration values and can be edited by a platform administrator. Payment collection is not configured.

## Security and accounting validation

Tenant data is accessed through Worker queries constrained to the authenticated organisation and, where applicable, the member's authorised company. The migration enables deny-by-default RLS and revokes direct access for browser roles. The Worker retains the server-only privileged credential. Device tokens, API keys and activation codes are generated with cryptographic randomness and stored as hashes. The connector stores the device credential using Electron safeStorage. Short-lived signed download links are bearer URLs and should be treated as confidential.

Tally sends plaintext HTTP on loopback or a trusted LAN. The desktop application runs fixed read-only requests. The cloud API accepts report configuration without accepting TDL payloads. A bounded export is sent over HTTPS. Private storage retention defaults to 24 hours and administrators can change it for new exports. Local workbooks do not expire. Signed links last up to two minutes.

The database tests apply the migration to embedded PostgreSQL and cover pairing, device/company quotas, cross-organisation job rejection, idempotency, lease fencing and browser-role denial. They do not exercise a hosted Supabase Auth or Storage service. Follow [the live validation procedure](tally-validation.md) before relying on accounting results. Dependency audit findings and commercial release signing must be resolved before production approval.
### Connector source diagnostics

Apply `202612080001_device_source_health.sql` to Supabase before deploying the API and dashboard that read these fields. Deploy the connector build that reports the result when **Test & discover** runs on a paired device. The dashboard lists the last reported Tally test separately from the last cloud heartbeat. Older connectors continue to poll and show **No Tally source test reported** until an updated connector submits a test.

Apply `202612080002_cloud_source_snapshots.sql` before deploying the cloud snapshot routes. The updated connector declares support on its normal poll. Its assignment and company must be active before a workspace owner can queue a snapshot. Legacy polls remain compatible and skip these jobs. Test with a practice company, then close Tally and reopen the retained snapshot through **Data explorer → Cloud source snapshots**. Source snapshots currently use the existing private export retention, monthly job quota and 8 MiB upload limit. Use a smaller voucher date range or a local archive if a capture exceeds that limit.
