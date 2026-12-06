alter table public.subscriptions
  add column complimentary boolean not null default false,
  add column device_limit_override integer check (device_limit_override between 1 and 100);

alter table public.audit_logs add column details jsonb;

create table public.pilot_workspace_access (
  user_id uuid primary key references auth.users on delete cascade,
  approved_by uuid references auth.users on delete set null,
  approved_at timestamptz not null default now()
);
alter table public.pilot_workspace_access enable row level security;
revoke all on public.pilot_workspace_access from anon, authenticated;
grant select,insert,update,delete on public.pilot_workspace_access to service_role;

create or replace function public.pair_tally_device(p_code text,p_name text,p_hash text) returns uuid
language plpgsql set search_path = '' as $$
declare org uuid; device uuid; max_devices int;
begin
  update public.activation_codes set consumed_at=now()
  where secret_hash=p_code and expires_at>now() and consumed_at is null
  returning organisation_id into org;
  if org is null then return null; end if;
  perform 1 from public.organisations where id=org for update;
  select coalesce(s.device_limit_override,p.device_limit) into strict max_devices from public.subscriptions s
    join public.subscription_plans p on p.id=s.plan_id where s.organisation_id=org;
  if (select count(*) from public.devices where organisation_id=org and revoked_at is null)>=max_devices
    then raise exception 'Device limit reached'; end if;
  insert into public.devices(organisation_id,name,last_seen_at) values(org,p_name,now()) returning id into device;
  insert into public.device_credentials values(device,p_hash);
  insert into public.audit_logs(organisation_id,action,actor) values(org,'device.paired',device::text);
  return device;
end $$;

create function public.set_tally_entitlements(
  p_org uuid,p_plan text,p_actor uuid,p_complimentary boolean,p_device_limit integer
) returns boolean
language plpgsql set search_path = '' as $$
begin
  if not exists (select 1 from public.platform_admins where user_id=p_actor) then
    raise exception 'Platform administrator required';
  end if;
  perform 1 from public.organisations where id=p_org for update;
  if not found then return false; end if;
  update public.subscriptions set plan_id=p_plan,complimentary=p_complimentary,device_limit_override=p_device_limit
    where organisation_id=p_org;
  if not found then return false; end if;
  insert into public.audit_logs(organisation_id,action,actor,details)
  values(p_org,'platform.entitlements.changed',p_actor::text,
    jsonb_build_object('plan_id',p_plan,'complimentary',p_complimentary,'device_limit_override',p_device_limit));
  return true;
end $$;

revoke execute on function public.set_tally_entitlements(uuid,text,uuid,boolean,integer) from public, anon, authenticated;
grant execute on function public.set_tally_entitlements(uuid,text,uuid,boolean,integer) to service_role;
