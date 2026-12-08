alter table public.devices add column source_snapshots boolean not null default false;

create function public.claim_tally_job(p_device uuid,p_job uuid,p_source_snapshots boolean)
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

create or replace function public.claim_tally_job(p_device uuid,p_job uuid)
returns table(id uuid, lease_id uuid, company text, parameters jsonb)
language sql set search_path = '' as $$
  select * from public.claim_tally_job(p_device,p_job,false);
$$;

revoke all on function public.claim_tally_job(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.claim_tally_job(uuid,uuid,boolean) to service_role;
