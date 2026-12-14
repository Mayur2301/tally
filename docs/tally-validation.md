# Live TallyPrime validation

## Local source archive

In a connector build containing **Local source archive**, discover the open companies, select a company and collection, and save a SQLite file. For vouchers, enter the date range. To resume after interruption, select the same file, endpoint, company, collection and date range. The desktop and command line use the same archive format.

```powershell
npm.cmd run tally -- archive --company "Tally Practice" --collection ledgers --output tally-source.sqlite
npm.cmd run tally -- archive --company "Tally Practice" --collection vouchers --from 2026-04-01 --to 2026-04-30 --output tally-source.sqlite --batch-days 7
npm.cmd run tally -- archive-status --output tally-source.sqlite
```

Completed batches are reused by default. Select **Fetch again to capture changes** or pass `--refresh` to fetch fresh snapshots. For a complete resume, keep the batch size and date boundaries the same. The archive stores original decoded XML, a SHA-256 content hash, extraction time, mapping version and ordinal JSON records. The nested XML remains authoritative where JSON cannot represent source ordering or formatting. Identical snapshots in the same scope share storage and the current pointer can select an earlier identical revision. Date batches default to one day, because a multi-day voucher request makes TallyPrime build too much data at once and stop responding. Batches split after a source timeout or the 16 MiB response limit. A one-day or undated collection that exceeds the limit fails explicitly.

The archive includes sensitive source data. Keep the database and any SQLite sidecar files in an access-controlled local folder. Counts refer to archived response records, can overlap if different date partitions were requested, and do not establish full company coverage or accounting reconciliation.

Open **Browse a local archive** in the connector to search a saved snapshot and inspect its original nested record fields. The CLI can list snapshots, page through records and compare two snapshots from the same source scope.

```powershell
npm.cmd run tally -- archive-batches --output tally-source.sqlite --company "Tally Practice" --limit 20
npm.cmd run tally -- archive-records --output tally-source.sqlite --snapshot 1 --limit 20 --search "Cash"
npm.cmd run tally -- archive-compare --output tally-source.sqlite --before 1 --after 2
```

The paging commands return a `next` cursor for `--after`. A record search scans the selected snapshot's JSON text and returns only one page. Comparison pairs records by a nonempty source GUID and hashes the stored JSON; it reports duplicate GUIDs and records without a GUID separately. A record missing from the later snapshot needs independent verification before it can be treated as deleted. Snapshot comparison does not perform accounting reconciliation.

## Voucher coverage in cloud snapshots

### Tally reports

With Connector 1.0.6, choose a company, report and period under **Tally reports**. After the request completes, open **View report** for a paginated table and CSV or Excel export. **Download JSON** retains the connector's source tree for native reports. The tabular exports preserve text values and do not reconcile totals. The request list shows the dates each request asked for.

Voucher datasets such as **Sales**, **Purchases**, **Payments** and the **Day Book** open as a register with one line per voucher: date, voucher type and number, party, amount, status, reference and narration. **Show all voucher fields** switches to every captured field. The amount is the party's line, or the debit lines for a voucher without one. A dataset of one voucher type shows a total that leaves out cancelled and optional vouchers, as Tally's registers do. On the validation company the August totals for Sales and Purchases matched Tally's Sales and Purchase Registers exactly. Each dataset includes the voucher types the company created under its standard type, such as a payment type created under **Payment** (Connector 1.0.15 or later). Tally's native registers, such as **Sales register**, report one total or voucher count per month; **Receipt register** lists the vouchers. Other native reports are shown with readable column names, and a minus sign marks a debit amount as Tally exports it. Tally's export of **GST computation** returned headings without amounts on the validation company.

Connector 1.0.15 asks Tally for UTF-16 replies. Its UTF-8 replies replaced en dashes, curly quotes and similar characters with "?" and could contain bytes that are not UTF-8, which failed the whole request. **Customer ledgers** covers every ledger under Sundry Debtors, including groups created below it, with a fixed list of fields; requesting every field exceeded the response limit on the validation company's 3,528 customers. On 14 December 2026 every dashboard report option returned a result for 1 to 2 September against the validation company. For 10 to 12 August, which Educational mode does not accept as report dates, voucher datasets and registers returned vouchers and the calculated reports, such as Trial Balance, were refused with the dates Tally accepts.

In Connector 1.0.7, **Stock & orders** groups the stock and order reports. If Tally returns an empty native Stock Summary, the connector requests stock item quantities, values, and rates for the selected period. Use **Compare stock quantities and values** to compare the returned closing values with a native Stock Summary CSV. An empty Sales Orders or Purchase Orders response falls back to matching order vouchers, including custom types derived from the relevant standard type. **Stock movements** returns one row per captured stock line with its source path, quantity, and batch allocations. Use TallyPrime's native order report to confirm outstanding quantities.

Bank allocation detail, voucher tax detail, and payroll and attendance detail project nested fields from voucher snapshots. Check the source path and voucher identity before relying on values. Bank reconciliation statements, statutory GST returns, and customer-specific native TDL reports require separate validation and integration.

Use Connector v1.0.4 or later and capture **Vouchers** to request nested posting, bank, bill and inventory fields explicitly. Older snapshots preserve their original capture. Re-capture the voucher date range to populate their nested entries in the whiteboard.

Capture **Vouchers** for an authorised company and a date range of up to 31 days. The connector reads one day at a time and uploads each day as its own part with the SHA-256 of that day's Tally response, so a range is checked day by day and a day without vouchers is recorded. **Snapshot metadata** lists the hash and voucher count of every day. Inspect the result to filter by the voucher types and status flags actually returned by Tally, including order, inventory, custom or payroll types when present. Inspect a voucher for the nested source lines that were captured, or export a selected line category as CSV. The export includes all matching vouchers in the snapshot, their source paths, the discovered field columns and the raw line data. Bank lines represent voucher allocations. Tax lines represent source values. Neither line export establishes bank reconciliation, statutory filing readiness or financial accuracy.

### Bank statement review

Open **Review a bank statement** from an inspected voucher snapshot. Select the captured bank ledger, then load a UTF-8 CSV headed `date,reference,amount` with ISO dates and signed deposits or withdrawals in the ledger currency. The browser reads the statement locally and compares references and exact decimal amounts. Circular reuse of a Tally allocation across multiple statement rows and multiple candidates are marked ambiguous. Explicitly optional and cancelled vouchers are excluded. Candidate matches require review of the displayed statement date and source voucher. The action does not post or change bank reconciliation in Tally.

Select a candidate voucher to inspect its source record. **Download review CSV** exports every row matching the current status filter, including the candidate voucher and its source location.

Approve a candidate's statement bank date only after reviewing the voucher. **Download approved bank dates** creates a handoff for TallyPrime's **Bank Reconciliation (Manual)** report. After saving the dates in TallyPrime, capture another voucher snapshot for the same company and period. Return to the original review, choose the newer snapshot, and select **Verify bank dates from Tally**. Verification requires an unambiguous allocation with the same source voucher GUID, ledger, reference, amount, and expected bank date. The review and approvals stay in the current browser session, and the export records the review time and observed result. The connector performs read-back only.

### GST register review

Capture and inspect a voucher snapshot. Under **Review GST register**, load an independently prepared UTF-8 register with the header `date,voucher_type,voucher_number,gstin,cgst,sgst,igst,cess`. Use the same company, GST registration and dates, preserve voucher number formatting, and use signed Tally posting amounts. Map captured ledger names to GST components before comparing. The register stays in the browser. Review duplicate or missing vouchers, unreadable amounts, GSTIN differences and vouchers with mapped postings omitted from the reference. Download the review CSV for evidence. Matching mapped postings does not validate return classification, taxable value, HSN, place of supply, amendments or filing completeness.

Use [TallyPrime’s native GSTR-1 export](https://help.tallysolutions.com/tally-prime/gstr-1/india-gst-data-capturing-in-gstr-1-e-return-tally/) for filing. The review CSV is an internal comparison format.

### Inventory and order review

Capture and inspect a **Vouchers** snapshot for the full order period. Under **Review inventory and orders**, search stock lines and their batch locations, manufacture and expiry values, and source order references. Order trace groups explicit order references by purchase or sales direction, party and item. It flags multiple captured order vouchers as ambiguous and reports a missing originating order when appropriate. Unavailable or custom voucher type classifications stay in the movement view. Order trace is evidence of captured stages. It does not calculate order completion or authoritative pending quantities.

In a **Stock items** snapshot, open **Compare stock quantities and values** and use an independent Stock Summary register prepared with `item,closing_quantity,closing_value`. The company, report date, currency, units and valuation settings must match. The review compares captured fields and distinguishes unavailable source values from differences. Use TallyPrime's native reports for authoritative stock valuation and pending orders.

## Cloud-hosted TallyPrime

- **Windows cloud VM with installation access.** Install Tally Connector inside the remote Windows session. In TallyPrime, enable its HTTP server and open the company. In the connector, use Tally host `127.0.0.1` and the configured Tally HTTP port (usually `9000`).
- **Private VPN or LAN access.** Run the connector on a Windows PC that can reach the cloud VM. Set **Tally host** to the VM's private IP or internal DNS name and **Port** to the configured Tally HTTP port. Restrict access to the port to the connector machine. Tally uses HTTP on this leg, so keep it inside the VM or the private network.
- **Managed hosting.** Ask the provider whether it allows the connector to run inside the hosted session or offers an approved private route to Tally's XML endpoint. An RDP address alone cannot be used as the Tally host. If the provider offers only a separate integration API, its protocol and authentication must be supported before it can be used.

Keep **Cloud API origin** set to the Tally Workspace URL. Save the settings, click **Test & discover**, pair the device using a workspace activation code, then select the company and click **Authorise selected**. Run a small dashboard export and compare it with the same period in TallyPrime. Leave TallyPrime and the connector running in the hosted Windows session to service sync jobs.

1. Open an authorized test company in TallyPrime. Enable the Tally HTTP server and confirm its configured port. Record the TallyPrime release and enabled accounting features. Keep the server on loopback when both programs run on the same machine. For LAN use, restrict firewall access to the authorized machine.
2. Run `npm.cmd run tally -- companies`. The list should match loaded companies. For an alternate host or port, pass `--host HOST --port PORT`.
3. Pick a period within a single financial year with single-currency receipts. Include several postings per receipt, an optional voucher and a cancelled voucher. Run the example below using that company and period. If the receipt voucher type has a custom name, pass `--receipt-type "Type name"`. The CLI compares the exact name.
4. In TallyPrime, independently export Day Book for the same company, dates and voucher type. Cross-check voucher IDs, numbers, dates, posting amounts and flags. Independently obtain debit and credit movements by ledger from the native ledger vouchers for active receipts in that scope. Use unsigned decimal strings for the debit and credit columns. Include only ledgers that occur in active receipt postings. Fill a JSON file using the structure of [the synthetic example](../tests/fixtures/synthetic-totals.json).
5. Run the export again with a different output path and `--native-totals native-totals.json`. This verifies the comparison against the supplied reference. Record its provenance and review voucher-level details separately. Compare ledger balances to the native ledger export using the same Tally session and verify they are scoped as expected. Repeat with a different loaded company to confirm selection is honored.

```powershell
npm.cmd run tally -- export --company "Your Company" --from 2026-04-01 --to 2026-04-30 --output receipts.xlsx
```

## Current limitations

- The requests use documented TDL collection patterns. Vouchers are read one day at a time from a voucher collection, with the day enforced inside Tally by a date filter; the native Day Book is not requested, because it exports every field for the whole period in one response. Datasets, receipt exports and order, stock and detail reports that read vouchers accept periods of up to 92 days, and a voucher snapshot accepts up to 31. Dataset rows drop the empty fields and indentation that Tally repeats in every voucher (a day of sales fell from 1.2 MiB to 0.22 MiB on the validation company), while source snapshots keep the parsed record exactly as Tally returned it, beside the raw XML. Company-name selection, flags, date filtering and output shape still require live tests against supported TallyPrime releases. Requests for ledger master balances use Tally's company context and do not assert that those balances match the receipt date range.
- Validate each JSON dataset independently. Native accounting reports preserve the source XML tree. Inventory and billing extracts select vouchers containing the corresponding native tags. Bank and GST transaction extracts select vouchers for an exact ledger name you supply. These extracts do not calculate bank reconciliation or statutory GST filings.
- TallyPrime in Educational mode applies only the 1st, 2nd and 31st of a month as report dates and silently ignores any other date, which turns a one-day request into every voucher in the company. The connector checks which period Tally applies before each request. For any other day it requests the nearest period Tally accepts (2 September to 1 October for 10 September) and filters it to the day. A register or order report whose dates Tally would ignore (Sales Register, Sales Orders and the like) is answered from the vouchers of that type, read one day at a time, and is labelled as such, because a voucher list has no totals or outstanding quantities. Any other native report, such as Trial Balance, is refused for dates Tally would ignore, rather than returned for a different period. The message names the nearest dates Tally accepts. A refusal is not retried, because it would fail the same way.
- XML layouts without structured vouchers fail explicitly. A day with no vouchers returns no records. Single-currency receipt reconciliation assumes negative Tally posting amounts are debits and positive amounts are credits. Unsupported currency formats in receipt amounts fail instead of being coerced. Non-numeric ledger balances are preserved as text.
- Identical receipt GUIDs within a response collapse to one record. Conflicting instances fail. Each export is a snapshot and does not detect historical modifications, deletion events, bill and tax allocations or inventory movements. The ledger and receipt requests are separate, so pause edits during reconciliation.
- Each Tally XML response is capped at 16 MiB, and the default request deadline is 120 seconds. Use smaller date ranges when necessary. Ledger and stock item snapshots request an explicit field list (identity, parent, balances, units, GSTIN) rather than every field, because a full request for a company with about 4,600 ledgers returned 75 MiB and exceeded both the 16 MiB response cap and the 8 MiB cloud upload cap. Workbook creation is in memory. The standalone CLI stays local. Cloud connector jobs upload a result of up to 8 MiB to private storage in one request. A JSON dataset or voucher range that is larger is uploaded as numbered parts of about 4 MiB (at most 64) followed by a small index that replaces the result. The cloud API checks each part and the index before the job completes, and the workspace joins the parts again, so every view and download reads one result. A native report is a single XML tree and cannot be divided, and neither can one voucher or one day of voucher snapshots larger than 8 MiB, so these fail with a message to choose a shorter period. A failure that would repeat (dates Tally refuses, a range that is too long, a record that cannot fit) is reported to the service as not to be retried. Other failures are retried up to three times.
- The synthetic XML and reference files exercise normalization and comparison mechanics. A match against those files provides no evidence of live accounting accuracy.

## Local data and trust

The CLI posts only fixed export requests to an operator-configured HTTP destination and refuses redirects. It rejects XML document types and entity declarations. Excel output uses string cells for names and identifiers, including values beginning with formula characters. The operator controls the output location. Use an access-controlled folder because the workbook is a plain XLSX file.

## Request references

- [TallyHelp sample XML, including Day Book](https://help.tallysolutions.com/sample-xml/)
- [TallyHelp objects and collections](https://help.tallysolutions.com/objects-and-collections/)
- [Tally collection request and response examples](https://help.tallysolutions.com/article/DeveloperReference/integration-capabilities/case_study_1.htm)
- [Tally ledger balance methods and company selection](https://help.tallysolutions.com/article/DeveloperReference/tdlreference/writing_remote_compliant_tdl_reports.htm)
