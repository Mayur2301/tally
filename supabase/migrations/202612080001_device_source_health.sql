alter table public.devices
  add column tally_checked_at timestamptz,
  add column tally_status text,
  add column connector_version text,
  add constraint devices_tally_status_valid check
    (tally_status in ('reachable', 'no-company', 'unreachable', 'invalid-response')),
  add constraint devices_tally_check_paired check ((tally_status is null) = (tally_checked_at is null)),
  add constraint devices_connector_version_length check (char_length(connector_version) between 1 and 40);
