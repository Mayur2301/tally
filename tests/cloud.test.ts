import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import worker from '../apps/api/src/index.ts';

const migration = new URL('../supabase/migrations/202612060001_core.sql', import.meta.url);

test('applies migration and exercises pairing, tenant bounds, quotas and lease fencing', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create schema storage;
    create table storage.buckets(id text, name text, public boolean, file_size_limit int, allowed_mime_types text[]);
    create table storage.objects(name text, bucket_id text, created_at timestamptz);
  `);
  await db.exec(await readFile(migration, 'utf8'));
  await db.exec(await readFile(new URL('../supabase/migrations/202612060002_management.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../supabase/migrations/202612060003_reports.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../supabase/migrations/202612060004_operations.sql', import.meta.url), 'utf8'));
  await db.exec(await readFile(new URL('../supabase/migrations/202612060005_admin_entitlements.sql', import.meta.url), 'utf8'));
  const scalar = async <T,>(sql: string, args: unknown[] = []) =>
    (await db.query<{ result: T }>(sql, args)).rows[0]?.result;
  assert.equal(await scalar("select public.consume_tally_rate('synthetic',1) result"), true);
  assert.equal(await scalar("select public.consume_tally_rate('synthetic',1) result"), false);
  const user = crypto.randomUUID();
  await db.query('insert into auth.users values ($1)', [user]);
  const org = await scalar<string>("select public.create_tally_org($1,'First') result", [user]);
  const other = await scalar<string>("select public.create_tally_org($1,'Second') result", [user]);
  await db.query("insert into public.activation_codes(secret_hash,organisation_id,expires_at) values ('valid',$1,now()+interval '10 minutes'), ('second',$1,now()+interval '10 minutes'), ('expired',$1,now())", [org]);
  assert.equal(await scalar("select public.pair_tally_device('expired','Windows','credential') result"), null);
  const device = await scalar<string>("select public.pair_tally_device('valid','Windows','credential') result");
  assert.ok(device);
  assert.equal(await scalar("select public.pair_tally_device('valid','Windows','credential-two') result"), null);
  await assert.rejects(scalar("select public.pair_tally_device('second','Windows','credential-two') result"), /Device limit reached/u);
  await assert.rejects(scalar("select public.set_tally_entitlements($1,'professional',$2,true,2) result", [org, user]), /administrator required/u);
  await db.query('insert into public.platform_admins(user_id) values ($1)', [user]);
  assert.equal(await scalar("select public.set_tally_entitlements($1,'free',$2,true,2) result", [org, user]), true);
  assert.ok(await scalar("select public.pair_tally_device('second','Windows','credential-two') result"));
  await assert.rejects(db.query("select public.set_tally_companies($1,array['A','B'])", [device]), /Company limit reached/u);
  await db.query("select public.set_tally_companies($1,array['A'])", [device]);
  const company = await scalar<string>('select id result from public.tally_companies where organisation_id=$1', [org]);
  const queue = 'select public.queue_tally_export($1,$2,$3,$4,$5) result';
  const args = [org, company, user, 'key-1234', '{}'];
  await assert.rejects(scalar(queue, [other, ...args.slice(1)]), /Company unavailable/u);
  const job = await scalar<string>(queue, args);
  assert.equal(await scalar(queue, args), job);
  await assert.rejects(scalar(queue, [...args.slice(0, 4), '{"x":true}']), /Idempotency key reused/u);

  const claim = () => db.query<{ id: string; lease_id: string }>('select * from public.claim_tally_job($1,$2)', [device, job]);
  const first = (await claim()).rows[0];
  assert.ok(first);
  assert.equal(first.id, job);
  assert.equal((await claim()).rows.length, 0);
  await db.query("update public.extraction_jobs set lease_expires_at=now()-interval '1 second' where id=$1", [job]);
  const second = (await claim()).rows[0];
  assert.ok(second);
  assert.notEqual(first.lease_id, second.lease_id);
  const progress = 'select public.update_tally_job($1,$2,$3,$4,$5) result';
  assert.equal(await scalar(progress, [device, job, first.lease_id, 'uploading', null]), false);
  assert.equal(await scalar(progress, [device, job, second.lease_id, 'uploading', null]), true);
  const path = `${org}/${job}/${second.lease_id}.xlsx`;
  assert.equal(await scalar(progress, [device, job, second.lease_id, 'completed', 'elsewhere']), false);
  assert.equal(await scalar(progress, [device, job, second.lease_id, 'completed', path]), true);
  assert.equal(await scalar(progress, [device, job, second.lease_id, 'completed', path]), true);
  assert.equal(await scalar('select count(*)::int result from public.export_files'), 1);
  const invitee = crypto.randomUUID();
  await db.query('insert into auth.users values ($1)', [invitee]);
  await db.query("insert into public.team_invitations(secret_hash,organisation_id,company_ids,expires_at) values ('invite',$1,array[$2::uuid],now()+interval '1 hour')", [org, company]);
  assert.equal(await scalar("select public.accept_tally_invite('invite',$1) result", [invitee]), org);
  assert.equal(await scalar("select public.accept_tally_invite('invite',$1) result", [invitee]), null);
  assert.equal(await scalar('select count(*)::int result from public.company_permissions where user_id=$1', [invitee]), 1);
  assert.equal(await scalar('select public.remove_tally_member($1,$2) result', [org, invitee]), true);
  assert.equal(await scalar('select count(*)::int result from public.company_permissions where user_id=$1', [invitee]), 0);
  await db.query("select public.set_tally_plan($1,'professional',$2)", [org, user]);
  await db.query(`insert into public.scheduled_reports(organisation_id,device_id,company_id,created_by,name,parameters,run_every_days,lookback_days,next_run_at)
    values ($1,$2,$3,$4,'Weekly receipts','{"voucher_type":"Receipt"}',7,7,now()-interval '1 minute')`, [org, device, company, user]);
  assert.equal(await scalar('select public.run_tally_schedules() result'), 1);
  assert.equal(await scalar('select public.run_tally_schedules() result'), 0);
  assert.equal(await scalar("select count(*)::int result from public.extraction_jobs where idempotency_key like 'schedule:%'"), 1);
  await assert.rejects(scalar('select public.delete_tally_account($1) result', [user]), /before deleting your account/u);
  assert.equal(await scalar('select public.delete_tally_account($1) result', [invitee]), true);
  await db.exec('set role authenticated');
  await assert.rejects(db.query('select * from public.extraction_jobs'), /permission denied/u);
  await assert.rejects(db.query("select public.pair_tally_device('second','Windows','credential-three')"), /permission denied/u);
});

test('Worker health and authentication routes respond with restricted CORS', async () => {
  const env = { WEB_ORIGIN: 'https://workspace.example', SUPABASE_URL: 'https://unit.example', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-test-key' };
  assert.equal((await worker.fetch(new Request('https://api.example/health'), env)).status, 200);
  const response = await worker.fetch(new Request('https://api.example/api/v1/companies', {
    headers: { Origin: 'https://workspace.example' },
  }), env);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://workspace.example');
  const outside = await worker.fetch(new Request('https://api.example/api/v1/companies', {
    headers: { Origin: 'https://unauthorised.example' },
  }), env);
  assert.equal(outside.headers.get('Access-Control-Allow-Origin'), null);
  const documentation = await worker.fetch(new Request('https://api.example/docs'), env);
  assert.equal(documentation.status, 200);
  assert.match(await documentation.text(), /SwaggerUIBundle/u);
});

test('Worker checks a signed-in user against the requested organisation before listing companies', async (t) => {
  const user = crypto.randomUUID();
  const org = crypto.randomUUID();
  const other = crypto.randomUUID();
  const calls: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, 'https://supabase.synthetic.example');
    calls.push(url);
    if (url.pathname === '/auth/v1/user') {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer synthetic-user-session');
      return Response.json({ id: user, email: 'synthetic@example.com' });
    }
    if (url.pathname.endsWith('/consume_tally_rate')) return Response.json(true);
    if (url.pathname.endsWith('/organisation_members')) {
      assert.equal(url.searchParams.get('user_id'), 'eq.' + user);
      return Response.json(url.searchParams.get('organisation_id') === 'eq.' + org ? [{ role: 'owner' }] : []);
    }
    if (url.pathname.endsWith('/tally_companies')) {
      assert.equal(url.searchParams.get('organisation_id'), 'eq.' + org);
      return Response.json([{ id: crypto.randomUUID(), name: 'Synthetic Company' }]);
    }
    throw new Error('Unexpected synthetic request: ' + url.pathname);
  };
  t.after(() => { globalThis.fetch = original; });
  const env = { WEB_ORIGIN: 'https://workspace.example', SUPABASE_URL: 'https://supabase.synthetic.example', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };
  const get = (id: string) => worker.fetch(new Request('https://api.example/api/v1/companies?organisation_id=' + id, {
    headers: { Authorization: 'Bearer synthetic-user-session' },
  }), env);
  assert.equal((await get(other)).status, 403);
  assert.equal(calls.some((call) => call.pathname.endsWith('/tally_companies')), false);
  assert.equal((await get(org)).status, 200);
  assert.equal(calls.filter((call) => call.pathname.endsWith('/tally_companies')).length, 1);
});
