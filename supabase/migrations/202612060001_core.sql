create table public.subscription_plans (
  id text primary key,
  company_limit int not null check (company_limit > 0),
  device_limit int not null check (device_limit > 0),
  monthly_exports int not null check (monthly_exports > 0),
  api_access boolean not null default false
);
insert into public.subscription_plans values
 ('free',1,1,10,false), ('starter',3,1,100,false),
 ('professional',10,3,500,true), ('enterprise',50,20,5000,true);

create table public.organisations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  created_at timestamptz not null default now()
);
create table public.organisation_members (
  organisation_id uuid references public.organisations on delete cascade,
  user_id uuid references auth.users on delete cascade,
  role text not null check (role in ('owner','member')),
  primary key (organisation_id,user_id)
);
create index organisation_members_user on public.organisation_members(user_id);
create table public.subscriptions (
  organisation_id uuid primary key references public.organisations on delete cascade,
  plan_id text not null default 'free' references public.subscription_plans,
  created_at timestamptz not null default now()
);
create table public.devices (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  name text not null,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organisation_id,id)
);
create table public.device_credentials (
  device_id uuid primary key references public.devices on delete cascade,
  secret_hash text not null unique
);
create table public.activation_codes (
  secret_hash text primary key,
  organisation_id uuid not null references public.organisations on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz
);
create table public.tally_companies (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  device_id uuid not null,
  name text not null,
  enabled boolean not null default true,
  foreign key (organisation_id,device_id) references public.devices(organisation_id,id) on delete cascade,
  unique (device_id,name),
  unique (organisation_id,device_id,id)
);
create table public.company_permissions (
  company_id uuid references public.tally_companies on delete cascade,
  user_id uuid references auth.users on delete cascade,
  primary key(company_id,user_id)
);
create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  label text not null,
  secret_hash text not null unique,
  scopes text[] not null,
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create table public.extraction_jobs (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null,
  device_id uuid not null,
  company_id uuid not null,
  created_by text not null,
  idempotency_key text not null,
  operation text not null check (operation = 'receipt-workbook'),
  parameters jsonb not null,
  status text not null default 'pending' check (status in
    ('pending','claimed','processing','uploading','completed','failed','cancelled','expired')),
  attempts int not null default 0,
  lease_id uuid,
  lease_expires_at timestamptz,
  expires_at timestamptz not null default now() + interval '1 hour',
  created_at timestamptz not null default now(),
  foreign key (organisation_id,device_id,company_id) references public.tally_companies(organisation_id,device_id,id) on delete cascade,
  unique (organisation_id,created_by,idempotency_key)
);
create index extraction_jobs_device on public.extraction_jobs(device_id,status,created_at);
create index extraction_jobs_org on public.extraction_jobs(organisation_id,created_at);
create table public.job_attempts (
  job_id uuid references public.extraction_jobs on delete cascade,
  attempt int not null,
  lease_id uuid not null unique,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text,
  primary key(job_id,attempt)
);
create table public.export_files (
  job_id uuid primary key references public.extraction_jobs on delete cascade,
  object_path text not null unique,
  expires_at timestamptz not null default now() + interval '24 hours'
);
create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  action text not null,
  actor text not null,
  created_at timestamptz not null default now()
);
create table public.usage_logs (
  subject text not null,
  window_at timestamptz not null,
  requests integer not null,
  primary key(subject,window_at)
);

-- Access is mediated by the Worker and the restricted database functions.
do $$
declare table_name text;
begin
  foreach table_name in array array['subscription_plans','organisations','organisation_members','subscriptions',
    'devices','device_credentials','activation_codes','tally_companies','company_permissions','api_keys',
    'extraction_jobs','job_attempts','export_files','audit_logs','usage_logs'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on table public.%I from anon, authenticated', table_name);
    execute format('grant select,insert,update,delete on table public.%I to service_role', table_name);
  end loop;
end $$;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('tally-exports','tally-exports',false,8388608,array['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','application/json','text/csv']);

create function public.create_tally_org(p_user uuid,p_name text) returns uuid
language plpgsql set search_path = '' as $$
declare org uuid;
begin
  insert into public.organisations(name) values(p_name) returning id into org;
  insert into public.organisation_members values(org,p_user,'owner');
  insert into public.subscriptions(organisation_id) values(org);
  return org;
end $$;

create function public.pair_tally_device(p_code text,p_name text,p_hash text) returns uuid
language plpgsql set search_path = '' as $$
declare org uuid; device uuid; max_devices int;
begin
  update public.activation_codes set consumed_at=now()
  where secret_hash=p_code and expires_at>now() and consumed_at is null
  returning organisation_id into org;
  if org is null then return null; end if;
  perform 1 from public.organisations where id=org for update;
  select p.device_limit into strict max_devices from public.subscriptions s
    join public.subscription_plans p on p.id=s.plan_id where s.organisation_id=org;
  if (select count(*) from public.devices where organisation_id=org and revoked_at is null)>=max_devices
    then raise exception 'Device limit reached'; end if;
  insert into public.devices(organisation_id,name,last_seen_at) values(org,p_name,now()) returning id into device;
  insert into public.device_credentials values(device,p_hash);
  insert into public.audit_logs(organisation_id,action,actor) values(org,'device.paired',device::text);
  return device;
end $$;

create function public.set_tally_companies(p_device uuid,p_names text[]) returns void
language plpgsql set search_path = '' as $$
declare org uuid; max_companies int;
begin
  select organisation_id into strict org from public.devices where id=p_device;
  perform 1 from public.organisations where id=org for update;
  perform 1 from public.devices where id=p_device and revoked_at is null for update;
  if not found then raise exception 'Device revoked'; end if;
  select p.company_limit into strict max_companies from public.subscriptions s
    join public.subscription_plans p on p.id=s.plan_id where s.organisation_id=org;
  if (select count(*) from public.tally_companies c join public.devices d on d.id=c.device_id where c.organisation_id=org and c.device_id<>p_device and c.enabled and d.revoked_at is null)
    + cardinality(p_names)>max_companies then raise exception 'Company limit reached'; end if;
  update public.tally_companies set enabled=false where device_id=p_device and name<>all(p_names);
  insert into public.tally_companies(organisation_id,device_id,name)
    select org,p_device,unnest(p_names)
    on conflict(device_id,name) do update set enabled=true;
end $$;

create function public.queue_tally_export(p_org uuid,p_company uuid,p_actor text,p_key text,p_params jsonb) returns uuid
language plpgsql set search_path = '' as $$
declare existing public.extraction_jobs; assigned uuid; job uuid; max_exports int;
begin
  perform 1 from public.organisations where id=p_org for update;
  select * into existing from public.extraction_jobs
    where organisation_id=p_org and created_by=p_actor and idempotency_key=p_key;
  if found then
    if existing.company_id<>p_company or existing.parameters<>p_params then raise exception 'Idempotency key reused'; end if;
    return existing.id;
  end if;
  select c.device_id into assigned from public.tally_companies c join public.devices d on d.id=c.device_id
    where c.id=p_company and c.organisation_id=p_org and c.enabled and d.revoked_at is null;
  if assigned is null then raise exception 'Company unavailable'; end if;
  select p.monthly_exports into strict max_exports from public.subscriptions s
    join public.subscription_plans p on p.id=s.plan_id where s.organisation_id=p_org;
  if (select count(*) from public.extraction_jobs where organisation_id=p_org and created_at>=date_trunc('month',now()))>=max_exports
    then raise exception 'Monthly export limit reached'; end if;
  insert into public.extraction_jobs(organisation_id,device_id,company_id,created_by,idempotency_key,operation,parameters)
    values(p_org,assigned,p_company,p_actor,p_key,'receipt-workbook',p_params) returning id into job;
  return job;
end $$;

create function public.claim_tally_job(p_device uuid,p_job uuid)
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

create function public.update_tally_job(p_device uuid,p_job uuid,p_lease uuid,p_status text,p_path text default null)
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
    or (p_status='completed' and p_path is distinct from current_job.organisation_id::text||'/'||p_job::text||'/'||p_lease::text||'.'||case when current_job.parameters ? 'dataset' then 'json' else coalesce(current_job.parameters->>'format','xlsx') end)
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

create function public.consume_tally_rate(p_subject text,p_limit int) returns boolean
language sql set search_path = '' as $$
  insert into public.usage_logs as u(subject,window_at,requests)
    values (p_subject,date_trunc('minute',now()),1)
    on conflict(subject,window_at) do update set requests=u.requests+1
    returning requests<=p_limit;
$$;

revoke execute on function public.create_tally_org(uuid,text), public.pair_tally_device(text,text,text),
  public.set_tally_companies(uuid,text[]), public.queue_tally_export(uuid,uuid,text,text,jsonb),
  public.claim_tally_job(uuid,uuid), public.update_tally_job(uuid,uuid,uuid,text,text),
  public.consume_tally_rate(text,int) from public, anon, authenticated;
grant execute on function public.create_tally_org(uuid,text), public.pair_tally_device(text,text,text),
  public.set_tally_companies(uuid,text[]), public.queue_tally_export(uuid,uuid,text,text,jsonb),
  public.claim_tally_job(uuid,uuid), public.update_tally_job(uuid,uuid,uuid,text,text),
  public.consume_tally_rate(text,int) to service_role;

create function public.find_orphan_tally_exports() returns table(object_path text)
language sql set search_path = '' as $$
  select o.name from storage.objects o
  where o.bucket_id='tally-exports' and o.created_at<now()-interval '2 hours'
    and not exists(select 1 from public.export_files f where f.object_path=o.name)
  order by o.created_at limit 100;
$$;
revoke execute on function public.find_orphan_tally_exports() from public, anon, authenticated;
grant execute on function public.find_orphan_tally_exports() to service_role;
