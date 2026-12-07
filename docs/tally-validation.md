# Live TallyPrime validation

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

- The requests use documented TDL collection and Day Book patterns. Company-name selection, flags, date filtering and output shape still require live tests against supported TallyPrime releases. Requests for ledger master balances use Tally's company context and do not assert that those balances match the receipt date range.
- Validate each JSON dataset independently. Native accounting reports preserve the source XML tree. Inventory and billing extracts select vouchers containing the corresponding native tags. Bank and GST transaction extracts select vouchers for an exact ledger name you supply. These extracts do not calculate bank reconciliation or statutory GST filings.
- XML layouts without structured vouchers and empty Day Book responses fail explicitly. Single-currency receipt reconciliation assumes negative Tally posting amounts are debits and positive amounts are credits. Unsupported currency formats in receipt amounts fail instead of being coerced. Non-numeric ledger balances are preserved as text.
- Identical receipt GUIDs within a response collapse to one record. Conflicting instances fail. Each export is a snapshot and does not detect historical modifications, deletion events, bill and tax allocations or inventory movements. The ledger and receipt requests are separate, so pause edits during reconciliation.
- Each Tally XML response is capped at 16 MiB, and the default request deadline is 30 seconds. Use smaller date ranges when necessary. Workbook creation is in memory. The standalone CLI stays local. Cloud connector jobs upload outputs up to 8 MiB to private storage.
- The synthetic XML and reference files exercise normalization and comparison mechanics. A match against those files provides no evidence of live accounting accuracy.

## Local data and trust

The CLI posts only fixed export requests to an operator-configured HTTP destination and refuses redirects. It rejects XML document types and entity declarations. Excel output uses string cells for names and identifiers, including values beginning with formula characters. The operator controls the output location. Use an access-controlled folder because the workbook is a plain XLSX file.

## Request references

- [TallyHelp sample XML, including Day Book](https://help.tallysolutions.com/sample-xml/)
- [TallyHelp objects and collections](https://help.tallysolutions.com/objects-and-collections/)
- [Tally collection request and response examples](https://help.tallysolutions.com/article/DeveloperReference/integration-capabilities/case_study_1.htm)
- [Tally ledger balance methods and company selection](https://help.tallysolutions.com/article/DeveloperReference/tdlreference/writing_remote_compliant_tdl_reports.htm)
