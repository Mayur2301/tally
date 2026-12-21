-- Push (write) support: a company must be explicitly opted in before any push job can be queued or claimed for it,
-- and this flag is settable only from the dashboard (the Worker never accepts it from a third-party API key).
alter table public.tally_companies add column write_enabled boolean not null default false;

alter table public.extraction_jobs drop constraint extraction_jobs_operation_check;
alter table public.extraction_jobs add constraint extraction_jobs_operation_check
  check (operation in ('receipt-workbook','push-records'));

-- Maps an ERP's own key for a record to the Tally identity (GUID/MasterID) it was given, once known. The engine
-- looks this up before writing: a known externalId is altered by GUID, an unknown one is created.
create table public.tally_record_identity (
  organisation_id uuid not null references public.organisations on delete cascade,
  company_id uuid not null references public.tally_companies on delete cascade,
  collection text not null,
  external_id text not null,
  tally_guid text not null,
  tally_master_id text,
  updated_at timestamptz not null default now(),
  primary key (organisation_id,company_id,collection,external_id)
);
alter table public.tally_record_identity enable row level security;
revoke all on public.tally_record_identity from anon, authenticated;
grant select,insert,update,delete on public.tally_record_identity to service_role;

create function public.queue_tally_push(p_org uuid,p_company uuid,p_actor text,p_key text,p_records jsonb) returns uuid
language plpgsql set search_path = '' as $$
declare existing public.extraction_jobs; assigned uuid; job uuid; max_exports int; params jsonb;
begin
  params := jsonb_build_object('push',jsonb_build_object('records',p_records));
  perform 1 from public.organisations where id=p_org for update;
  select * into existing from public.extraction_jobs
    where organisation_id=p_org and created_by=p_actor and idempotency_key=p_key;
  if found then
    if existing.company_id<>p_company or existing.parameters<>params then raise exception 'Idempotency key reused'; end if;
    return existing.id;
  end if;
  select c.device_id into assigned from public.tally_companies c join public.devices d on d.id=c.device_id
    where c.id=p_company and c.organisation_id=p_org and c.enabled and c.write_enabled and d.revoked_at is null;
  if assigned is null then raise exception 'Company is not available to receive pushed changes'; end if;
  select p.monthly_exports into strict max_exports from public.subscriptions s
    join public.subscription_plans p on p.id=s.plan_id where s.organisation_id=p_org;
  if (select count(*) from public.extraction_jobs where organisation_id=p_org and created_at>=date_trunc('month',now()))>=max_exports
    then raise exception 'Monthly job limit reached'; end if;
  insert into public.extraction_jobs(organisation_id,device_id,company_id,created_by,idempotency_key,operation,parameters)
    values(p_org,assigned,p_company,p_actor,p_key,'push-records',params) returning id into job;
  return job;
end $$;

create function public.upsert_tally_identity(p_org uuid,p_company uuid,p_collection text,p_external_id text,p_guid text,p_master_id text) returns void
language sql set search_path = '' as $$
  insert into public.tally_record_identity(organisation_id,company_id,collection,external_id,tally_guid,tally_master_id)
  values(p_org,p_company,p_collection,p_external_id,p_guid,p_master_id)
  on conflict(organisation_id,company_id,collection,external_id)
  do update set tally_guid=excluded.tally_guid,tally_master_id=excluded.tally_master_id,updated_at=now();
$$;

-- A push job's result is always JSON (the per-record outcome array), never a dataset-shaped xlsx/csv export.
create or replace function public.update_tally_job(p_device uuid,p_job uuid,p_lease uuid,p_status text,p_path text default null)
returns boolean language plpgsql set search_path = '' as $$
declare current_job public.extraction_jobs;
begin
  perform 1 from public.devices where id=p_device and revoked_at is null for update;
  if not found then return false; end if;
  select * into current_job from public.extraction_jobs where id=p_job and device_id=p_device for update;
  if not found or current_job.lease_id is distinct from p_lease then return false; end if;
  if current_job.status='completed' and p_status='completed' then return true; end if;
  if not exists(select 1 from public.tally_companies where id=current_job.company_id and enabled) then return false; end if;
  if current_job.lease_expires_at<=now() or current_job.status not in ('claimed','processing','uploading')
    or (p_status='processing' and current_job.status='uploading')
    or (p_status='completed' and current_job.status<>'uploading')
    or p_status not in ('processing','uploading','completed','failed')
    or (p_status='completed' and p_path is distinct from current_job.organisation_id::text||'/'||p_job::text||'/'||p_lease::text||'.'||
      case when current_job.parameters ? 'dataset' or current_job.parameters ? 'push' then 'json'
        else coalesce(current_job.parameters->>'format','xlsx') end)
  then return false; end if;
  if p_status='completed' then
    insert into public.export_files(job_id,object_path) values(p_job,p_path);
  end if;
  update public.extraction_jobs set
    status=case when p_status='failed' and attempts<3 then 'pending' else p_status end,
    lease_expires_at=case when p_status in ('completed','failed') then null
      else least(expires_at,now()+interval '5 minutes') end,
    lease_id=case when p_status='failed' then null else lease_id end where id=p_job;
  if p_status in ('completed','failed') then
    update public.job_attempts set outcome=p_status,finished_at=now() where lease_id=p_lease;
  end if;
  return true;
end $$;

-- A push job is also dropped from claiming if the company's write access was revoked after it was queued.
create or replace function public.claim_tally_job(p_device uuid,p_job uuid,p_source_snapshots boolean)
returns table(id uuid, lease_id uuid, company text, parameters jsonb)
language plpgsql set search_path = '' as $$
declare claimed public.extraction_jobs; company_name text;
begin
  perform 1 from public.devices d where d.id=p_device and d.revoked_at is null for update;
  if not found then return; end if;
  update public.extraction_jobs j set status='expired',lease_id=null,lease_expires_at=null
     where j.device_id=p_device and j.status in ('pending','claimed','processing','uploading')
       and (j.expires_at<=now() or (j.attempts>=3 and j.lease_expires_at<=now()));
  select j.* into claimed from public.extraction_jobs j
    join public.tally_companies c on c.id=j.company_id
    where j.device_id=p_device and (p_job is null or j.id=p_job) and c.enabled and j.expires_at>now() and j.attempts<3
      and (p_source_snapshots is true or j.parameters->>'dataset' is distinct from 'source-snapshot')
      and (j.operation<>'push-records' or c.write_enabled)
      and (j.status='pending' or (j.status in ('claimed','processing','uploading') and j.lease_expires_at<=now()))
    order by j.created_at limit 1 for update of j skip locked;
  if not found then return; end if;
  update public.job_attempts a set outcome='lease_expired',finished_at=now() where a.job_id=claimed.id and a.finished_at is null;
  update public.extraction_jobs j set status='claimed',attempts=attempts+1,lease_id=gen_random_uuid(),
    lease_expires_at=least(j.expires_at,now()+interval '5 minutes')
    where j.id=claimed.id returning j.* into claimed;
  insert into public.job_attempts(job_id,attempt,lease_id) values(claimed.id,claimed.attempts,claimed.lease_id);
  select c.name into company_name from public.tally_companies c where c.id=claimed.company_id;
  return query select claimed.id,claimed.lease_id,company_name,claimed.parameters;
end $$;

revoke execute on function public.queue_tally_push(uuid,uuid,text,text,jsonb),
  public.upsert_tally_identity(uuid,uuid,text,text,text,text) from public, anon, authenticated;
grant execute on function public.queue_tally_push(uuid,uuid,text,text,jsonb),
  public.upsert_tally_identity(uuid,uuid,text,text,text,text) to service_role;
