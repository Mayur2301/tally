-- A failed job previously carried no reason at all past the connector's own local activity log, so a push or pull
-- that failed because its company is not currently open in Tally (the one case this can't be fixed automatically -
-- see packages/tally-engine/src/index.ts) looked identical, from the dashboard, to any other silent failure.
alter table public.extraction_jobs add column message text;

drop function public.update_tally_job(uuid,uuid,uuid,text,text);
create function public.update_tally_job(p_device uuid,p_job uuid,p_lease uuid,p_status text,p_path text default null,p_message text default null)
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
    lease_id=case when p_status='failed' then null else lease_id end,
    message=case when p_status='failed' then p_message else message end where id=p_job;
  if p_status in ('completed','failed') then
    update public.job_attempts set outcome=p_status,finished_at=now() where lease_id=p_lease;
  end if;
  return true;
end $$;
revoke execute on function public.update_tally_job(uuid,uuid,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.update_tally_job(uuid,uuid,uuid,text,text,text) to service_role;
