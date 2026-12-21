-- A draft record the dashboard is editing before it is pushed into Tally: one row per (company, collection,
-- external_id), so saving an edit is an upsert and pushing it again after Tally confirms it is simply another push
-- of the same external_id, which the existing push/jobs path already resolves to an Alter once a GUID is known.
create table public.tally_record_drafts (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  company_id uuid not null references public.tally_companies on delete cascade,
  collection text not null,
  external_id text not null,
  fields jsonb not null,
  status text not null default 'draft' check (status in ('draft','pushing','pushed','exception')),
  message text,
  tally_guid text,
  job_id uuid references public.extraction_jobs on delete set null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organisation_id, company_id, collection, external_id)
);
alter table public.tally_record_drafts enable row level security;
revoke all on public.tally_record_drafts from anon, authenticated;
grant select,insert,update,delete on public.tally_record_drafts to service_role;
