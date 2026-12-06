alter table public.subscription_plans add column templates_enabled boolean not null default false;
alter table public.subscription_plans add column scheduling_enabled boolean not null default false;
update public.subscription_plans set templates_enabled=true where id in ('starter','professional','enterprise');
update public.subscription_plans set scheduling_enabled=true where id in ('professional','enterprise');

create table public.report_templates (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  name text not null check(length(name) between 1 and 120),
  specification jsonb not null,
  created_at timestamptz not null default now(),
  unique(organisation_id,name)
);
create table public.scheduled_reports (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null,
  device_id uuid not null,
  company_id uuid not null,
  created_by uuid not null references auth.users on delete cascade,
  name text not null check(length(name) between 1 and 120),
  parameters jsonb not null,
  run_every_days int not null check(run_every_days between 1 and 31),
  lookback_days int not null check(lookback_days between 1 and 31),
  next_run_at timestamptz not null,
  last_outcome text,
  created_at timestamptz not null default now(),
  foreign key(organisation_id,device_id,company_id) references public.tally_companies(organisation_id,device_id,id) on delete cascade
);
create index scheduled_reports_due on public.scheduled_reports(next_run_at);
alter table public.report_templates enable row level security;
alter table public.scheduled_reports enable row level security;
revoke all on public.report_templates, public.scheduled_reports from anon, authenticated;
grant select,insert,update,delete on public.report_templates, public.scheduled_reports to service_role;

create function public.run_tally_schedules() returns integer
language plpgsql set search_path = '' as $$
declare schedule public.scheduled_reports; anchor date; succeeded int := 0;
begin
  for schedule in select s.* from public.scheduled_reports s
    join public.subscriptions subs on subs.organisation_id=s.organisation_id
    join public.subscription_plans p on p.id=subs.plan_id
    where s.next_run_at<=now() and p.scheduling_enabled
    order by s.next_run_at limit 10 for update of s skip locked
  loop
    if not exists(select 1 from public.organisation_members m where m.organisation_id=schedule.organisation_id
      and m.user_id=schedule.created_by and m.role='owner')
    then
      update public.scheduled_reports set last_outcome='owner_unavailable',
        next_run_at=now()+make_interval(days=>schedule.run_every_days) where id=schedule.id;
      continue;
    end if;
    anchor := (greatest(schedule.next_run_at,now()-interval '1 day') at time zone 'UTC')::date;
    begin
      perform public.queue_tally_export(schedule.organisation_id,schedule.company_id,schedule.created_by::text,
        'schedule:'||schedule.id::text||':'||anchor::text,
        schedule.parameters||jsonb_build_object('period',jsonb_build_object('from',anchor-schedule.lookback_days,'to',anchor-1)));
      update public.scheduled_reports set last_outcome='queued' where id=schedule.id;
      succeeded := succeeded+1;
    exception when raise_exception then
      update public.scheduled_reports set last_outcome='company_or_plan_unavailable' where id=schedule.id;
    end;
    update public.scheduled_reports set next_run_at=greatest(next_run_at,now())+make_interval(days=>schedule.run_every_days)
      where id=schedule.id;
  end loop;
  return succeeded;
end $$;

revoke execute on function public.run_tally_schedules() from public, anon, authenticated;
grant execute on function public.run_tally_schedules() to service_role;
