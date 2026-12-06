create table public.profiles (
  user_id uuid primary key references auth.users on delete cascade,
  display_name text not null check(length(display_name) between 1 and 120),
  updated_at timestamptz not null default now()
);
create table public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations on delete cascade,
  created_by uuid not null references auth.users on delete cascade,
  subject text not null check(length(subject) between 1 and 120),
  description text not null check(length(description) between 1 and 4000),
  status text not null default 'open' check(status in ('open','in_progress','resolved')),
  created_at timestamptz not null default now()
);
create index support_tickets_org on public.support_tickets(organisation_id,created_at);
create table public.system_announcements (
  id uuid primary key default gen_random_uuid(),
  title text not null check(length(title) between 1 and 120),
  message text not null check(length(message) between 1 and 2000),
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null default now()+interval '30 days',
  check(ends_at>starts_at)
);
create table public.software_versions (
  version text primary key,
  url text not null check(url like 'https://%'),
  published_at timestamptz not null default now()
);
create table public.platform_settings (
  id boolean primary key default true check(id),
  export_retention_hours int not null default 24 check(export_retention_hours between 1 and 168)
);
insert into public.platform_settings default values;
alter table public.profiles enable row level security;
alter table public.support_tickets enable row level security;
alter table public.system_announcements enable row level security;
alter table public.software_versions enable row level security;
alter table public.platform_settings enable row level security;
revoke all on public.profiles, public.support_tickets, public.system_announcements, public.software_versions, public.platform_settings from anon, authenticated;
grant select,insert,update,delete on public.profiles, public.support_tickets, public.system_announcements, public.software_versions, public.platform_settings to service_role;

create function public.apply_tally_export_retention() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.expires_at := now() + make_interval(hours => coalesce(
    (select export_retention_hours from public.platform_settings where id=true), 24));
  return new;
end $$;
revoke execute on function public.apply_tally_export_retention() from public, anon, authenticated;
create trigger tally_export_retention before insert on public.export_files
for each row execute function public.apply_tally_export_retention();

create function public.delete_tally_account(p_user uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from auth.users where id=p_user for update;
  if not found then return false; end if;
  if exists(select 1 from public.organisation_members where user_id=p_user and role='owner')
    then raise exception 'Delete or transfer your organisations before deleting your account'; end if;
  delete from auth.users where id=p_user;
  return true;
end $$;
revoke execute on function public.delete_tally_account(uuid) from public, anon, authenticated;
grant execute on function public.delete_tally_account(uuid) to service_role;
