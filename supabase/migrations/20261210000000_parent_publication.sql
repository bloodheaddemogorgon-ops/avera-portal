create schema if not exists parent_portal_private;
revoke all on schema parent_portal_private from public, anon, authenticated;

create table parent_portal_private.approved_teachers (
  user_id uuid primary key references auth.users(id) on delete cascade
);

create table parent_portal_private.class_snapshots (
  teacher_id uuid not null references parent_portal_private.approved_teachers(user_id) on delete cascade,
  local_class_id text not null,
  class_code text not null unique,
  snapshot jsonb not null,
  published_at timestamptz not null default now(),
  primary key (teacher_id, local_class_id)
);

alter table parent_portal_private.approved_teachers enable row level security;
alter table parent_portal_private.class_snapshots enable row level security;
revoke all on all tables in schema parent_portal_private from public, anon, authenticated;

create function public.publish_parent_snapshot(
  p_local_class_id text,
  p_class_code text,
  p_snapshot jsonb
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_teacher_id uuid := auth.uid();
  normalized_class_code text := lower(btrim(p_class_code));
  published_time timestamptz;
  learner jsonb;
  profile_item jsonb;
begin
  if v_teacher_id is null or not exists (
    select 1 from parent_portal_private.approved_teachers t where t.user_id = v_teacher_id
  ) then
    raise exception 'Teacher account is not approved for publishing.' using errcode = '42501';
  end if;

  if p_local_class_id is null or length(btrim(p_local_class_id)) = 0 or length(p_local_class_id) > 40
    or normalized_class_code is null or length(normalized_class_code) = 0
    or length(normalized_class_code) > 100 then
    raise exception 'Invalid class identity.' using errcode = '22023';
  end if;
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object'
    or octet_length(p_snapshot::text) > 10485760 then
    raise exception 'Invalid publication snapshot.' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_object_keys(p_snapshot) as item(key)
    where item.key not in (
      'classroomNumber', 'grade', 'teacherName', 'strand', 'gradeTerms', 'gradeSubjects',
      'generalAverageSubjects', 'readingPeriods', 'readingLanguages', 'learners'
    )
  ) or jsonb_typeof(p_snapshot->'learners') is distinct from 'array' then
    raise exception 'Invalid publication snapshot fields.' using errcode = '22023';
  end if;

  for learner in select value from jsonb_array_elements(p_snapshot->'learners') loop
    if jsonb_typeof(learner) <> 'object' or exists (
      select 1 from jsonb_object_keys(learner) as item(key)
      where item.key not in ('id', 'name', 'lrn', 'passwordHash', 'profile', 'grades', 'reading', 'philIri', 'attendance')
    ) then
      raise exception 'Invalid learner fields.' using errcode = '22023';
    end if;
    if jsonb_typeof(learner->'id') is distinct from 'string'
      or length(btrim(learner->>'id')) not between 1 and 40
      or jsonb_typeof(learner->'lrn') is distinct from 'string'
      or (learner->>'lrn') !~ '^[0-9]{12}$'
      or jsonb_typeof(learner->'profile') is distinct from 'array'
      or jsonb_typeof(learner->'grades') is distinct from 'object'
      or jsonb_typeof(learner->'reading') is distinct from 'object'
      or jsonb_typeof(learner->'attendance') is distinct from 'array'
      or (learner->'passwordHash' is not null and jsonb_typeof(learner->'passwordHash') not in ('string', 'null')) then
      raise exception 'Invalid learner record.' using errcode = '22023';
    end if;
    if jsonb_typeof(learner->'passwordHash') = 'string' then
      if (learner->>'passwordHash') !~ '^pbkdf2\$[0-9]{6,7}\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$'
        or split_part(learner->>'passwordHash', '$', 2)::integer not between 100000 and 1000000 then
        raise exception 'Invalid learner password hash.' using errcode = '22023';
      end if;
    end if;
    for profile_item in select value from jsonb_array_elements(learner->'profile') loop
      if jsonb_typeof(profile_item) <> 'object'
        or (profile_item->>'label') not in ('LRN', 'Last name', 'First name', 'Middle name', 'Grade', 'Section')
        or profile_item->>'label' is null
        or exists (select 1 from jsonb_object_keys(profile_item) as item(key) where item.key not in ('label', 'value'))
        or jsonb_typeof(profile_item->'value') is distinct from 'string' then
        raise exception 'Invalid learner profile field.' using errcode = '22023';
      end if;
    end loop;
  end loop;

  if exists (
    select 1 from jsonb_array_elements(p_snapshot->'learners') as item(value)
    group by item.value->>'id' having count(*) > 1
  ) or exists (
    select 1 from jsonb_array_elements(p_snapshot->'learners') as item(value)
    group by item.value->>'lrn' having count(*) > 1
  ) then
    raise exception 'Duplicate learners are not allowed.' using errcode = '22023';
  end if;

  insert into parent_portal_private.class_snapshots as stored
    (teacher_id, local_class_id, class_code, snapshot, published_at)
  values (v_teacher_id, btrim(p_local_class_id), normalized_class_code, p_snapshot, clock_timestamp())
  on conflict (teacher_id, local_class_id) do update
    set class_code = excluded.class_code, snapshot = excluded.snapshot, published_at = excluded.published_at
  returning stored.published_at into published_time;
  return published_time;
end;
$$;

revoke all on function public.publish_parent_snapshot(text, text, jsonb) from public, anon, authenticated;
grant execute on function public.publish_parent_snapshot(text, text, jsonb) to authenticated;
