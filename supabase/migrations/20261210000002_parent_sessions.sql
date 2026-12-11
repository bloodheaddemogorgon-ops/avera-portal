create table parent_portal_private.login_limits (
  bucket text primary key,
  attempts integer not null,
  expires_at timestamptz not null
);
create index parent_login_limits_expiry on parent_portal_private.login_limits(expires_at);

create table parent_portal_private.sessions (
  token_hash text primary key,
  class_code text not null,
  lrn text not null,
  snapshot_version uuid not null,
  expires_at timestamptz not null
);
create index parent_sessions_expiry on parent_portal_private.sessions(expires_at);

alter table parent_portal_private.login_limits enable row level security;
alter table parent_portal_private.sessions enable row level security;
revoke all on parent_portal_private.login_limits, parent_portal_private.sessions from public, anon, authenticated;

create function public.reserve_parent_login(p_account_hash text, p_ip_hash text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item text;
  limit_count integer;
  current_attempts integer;
  current_expiry timestamptz;
  retry_seconds integer := 0;
  v_now timestamptz := clock_timestamp();
begin
  if p_account_hash is null or p_account_hash !~ '^[0-9a-f]{64}$'
    or p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid rate limit key.' using errcode = '22023';
  end if;
  if random() < 0.01 then
    delete from parent_portal_private.login_limits where bucket in (
      select bucket from parent_portal_private.login_limits
      where expires_at < v_now - interval '1 hour' limit 1000 for update skip locked
    );
    delete from parent_portal_private.sessions where token_hash in (
      select token_hash from parent_portal_private.sessions
      where expires_at < v_now - interval '1 hour' limit 1000 for update skip locked
    );
  end if;
  foreach item in array array['a:' || p_account_hash, 'i:' || p_ip_hash] loop
    limit_count := case when left(item, 2) = 'a:' then 10 else 40 end;
    insert into parent_portal_private.login_limits as limits (bucket, attempts, expires_at)
    values (item, 1, v_now + interval '15 minutes')
    on conflict (bucket) do update set
      attempts = case when limits.expires_at <= v_now then 1 else limits.attempts + 1 end,
      expires_at = case when limits.expires_at <= v_now then v_now + interval '15 minutes' else limits.expires_at end
    returning attempts, expires_at into current_attempts, current_expiry;
    if current_attempts > limit_count then
      retry_seconds := greatest(retry_seconds, ceil(extract(epoch from current_expiry - v_now))::integer);
    end if;
  end loop;
  return retry_seconds;
end;
$$;

create function public.create_parent_session(
  p_token_hash text, p_class_code text, p_lrn text, p_snapshot_version uuid, p_expires_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
    or p_expires_at is null or p_expires_at <= clock_timestamp()
    or p_expires_at > clock_timestamp() + interval '1 hour' then
    raise exception 'Invalid parent session.' using errcode = '22023';
  end if;
  insert into parent_portal_private.sessions (token_hash, class_code, lrn, snapshot_version, expires_at)
  select p_token_hash, c.class_code, p_lrn, c.snapshot_version, p_expires_at
  from parent_portal_private.class_snapshots as c
  cross join lateral jsonb_array_elements(c.snapshot->'learners') as learner(value)
  where c.class_code = lower(btrim(p_class_code))
    and c.snapshot_version = p_snapshot_version
    and c.published_at > clock_timestamp() - interval '30 days'
    and learner.value->>'lrn' = p_lrn
    and jsonb_typeof(learner.value->'passwordHash') = 'string';
  return found;
end;
$$;

create function public.read_parent_session(p_token_hash text)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select public.get_parent_snapshot(s.class_code, s.lrn, s.snapshot_version)
  from parent_portal_private.sessions as s
  where s.token_hash = p_token_hash and s.expires_at > clock_timestamp();
$$;

create function public.revoke_parent_session(p_token_hash text)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from parent_portal_private.sessions where token_hash = p_token_hash;
$$;

revoke all on function public.reserve_parent_login(text, text) from public, anon, authenticated;
revoke all on function public.create_parent_session(text, text, text, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.read_parent_session(text) from public, anon, authenticated;
revoke all on function public.revoke_parent_session(text) from public, anon, authenticated;
grant execute on function public.reserve_parent_login(text, text) to service_role;
grant execute on function public.create_parent_session(text, text, text, uuid, timestamptz) to service_role;
grant execute on function public.read_parent_session(text) to service_role;
grant execute on function public.revoke_parent_session(text) to service_role;
