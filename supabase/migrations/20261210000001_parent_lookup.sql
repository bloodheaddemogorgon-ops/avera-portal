alter table parent_portal_private.class_snapshots
  add column snapshot_version uuid not null default gen_random_uuid();

create function parent_portal_private.rotate_snapshot_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.snapshot_version := gen_random_uuid();
  return new;
end;
$$;

create trigger rotate_snapshot_version
before insert or update on parent_portal_private.class_snapshots
for each row execute function parent_portal_private.rotate_snapshot_version();

create function public.lookup_parent_credential(p_class_code text, p_lrn text)
returns table (password_hash text, snapshot_version uuid)
language sql
security definer
set search_path = ''
as $$
  select learner.value->>'passwordHash', class.snapshot_version
  from parent_portal_private.class_snapshots as class
  cross join lateral jsonb_array_elements(class.snapshot->'learners') as learner(value)
  where class.class_code = lower(btrim(p_class_code))
    and class.published_at > clock_timestamp() - interval '30 days'
    and learner.value->>'lrn' = p_lrn
    and jsonb_typeof(learner.value->'passwordHash') = 'string';
$$;

create function public.get_parent_snapshot(p_class_code text, p_lrn text, p_snapshot_version uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_set(class.snapshot, '{learners}', jsonb_build_array(learner.value - 'passwordHash'))
  from parent_portal_private.class_snapshots as class
  cross join lateral jsonb_array_elements(class.snapshot->'learners') as learner(value)
  where class.class_code = lower(btrim(p_class_code))
    and class.published_at > clock_timestamp() - interval '30 days'
    and class.snapshot_version = p_snapshot_version
    and learner.value->>'lrn' = p_lrn
    and jsonb_typeof(learner.value->'passwordHash') = 'string';
$$;

revoke all on function public.lookup_parent_credential(text, text) from public, anon, authenticated;
revoke all on function public.get_parent_snapshot(text, text, uuid) from public, anon, authenticated;
grant execute on function public.lookup_parent_credential(text, text) to service_role;
grant execute on function public.get_parent_snapshot(text, text, uuid) to service_role;
