alter table public.subscription_plans add column monthly_price_minor bigint not null default 0 check (monthly_price_minor >= 0);
alter table public.subscription_plans add column currency text not null default 'INR' check (currency ~ '^[A-Z]{3}$');

create table public.platform_admins (
  user_id uuid primary key references auth.users on delete cascade
);
create table public.team_invitations (
  secret_hash text primary key,
  organisation_id uuid not null references public.organisations on delete cascade,
  company_ids uuid[] not null,
  expires_at timestamptz not null,
  consumed_at timestamptz
);
alter table public.platform_admins enable row level security;
alter table public.team_invitations enable row level security;
revoke all on public.platform_admins, public.team_invitations from anon, authenticated;
grant select on public.platform_admins to service_role;
grant select,insert,update,delete on public.team_invitations to service_role;

create function public.accept_tally_invite(p_hash text,p_user uuid) returns uuid
language plpgsql set search_path = '' as $$
declare invitation public.team_invitations;
begin
  update public.team_invitations set consumed_at=now()
  where secret_hash=p_hash and expires_at>now() and consumed_at is null
  returning * into invitation;
  if not found then return null; end if;
  insert into public.organisation_members(organisation_id,user_id,role)
    values(invitation.organisation_id,p_user,'member') on conflict do nothing;
  insert into public.company_permissions(company_id,user_id)
    select c.id,p_user from public.tally_companies c
    where c.organisation_id=invitation.organisation_id and c.id=any(invitation.company_ids)
    on conflict do nothing;
  insert into public.audit_logs(organisation_id,action,actor)
    values(invitation.organisation_id,'member.joined',p_user::text);
  return invitation.organisation_id;
end $$;

create function public.remove_tally_member(p_org uuid,p_user uuid) returns boolean
language plpgsql set search_path = '' as $$
begin
  delete from public.organisation_members where organisation_id=p_org and user_id=p_user and role='member';
  if not found then return false; end if;
  delete from public.company_permissions p using public.tally_companies c
    where p.company_id=c.id and c.organisation_id=p_org and p.user_id=p_user;
  return true;
end $$;

create function public.set_tally_plan(p_org uuid,p_plan text,p_actor uuid) returns boolean
language plpgsql set search_path = '' as $$
begin
  perform 1 from public.organisations where id=p_org for update;
  if not found then return false; end if;
  update public.subscriptions set plan_id=p_plan where organisation_id=p_org;
  if not found then return false; end if;
  insert into public.audit_logs(organisation_id,action,actor) values(p_org,'plan.changed',p_actor::text);
  return true;
end $$;

revoke execute on function public.accept_tally_invite(text,uuid), public.remove_tally_member(uuid,uuid),
  public.set_tally_plan(uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.accept_tally_invite(text,uuid), public.remove_tally_member(uuid,uuid),
  public.set_tally_plan(uuid,text,uuid) to service_role;
