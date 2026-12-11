create index parent_snapshot_learners_lrn_idx
  on parent_portal_private.class_snapshots using gin ((snapshot->'learners') jsonb_path_ops);

create function public.lookup_parent_credentials(p_lrn text, p_class_code text default null)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'class_code', class.class_code,
    'password_hash', learner.value->>'passwordHash',
    'snapshot_version', class.snapshot_version
  )), '[]'::jsonb)
  from parent_portal_private.class_snapshots as class
  cross join lateral jsonb_array_elements(class.snapshot->'learners') as learner(value)
  where p_lrn ~ '^[0-9]{12}$'
    and (p_class_code is null or class.class_code = lower(btrim(p_class_code)))
    and class.published_at > clock_timestamp() - interval '30 days'
    and class.snapshot->'learners' @> jsonb_build_array(jsonb_build_object('lrn', p_lrn))
    and learner.value->>'lrn' = p_lrn
    and jsonb_typeof(learner.value->'passwordHash') = 'string';
$$;

revoke all on function public.lookup_parent_credentials(text, text) from public, anon, authenticated;
grant execute on function public.lookup_parent_credentials(text, text) to service_role;
