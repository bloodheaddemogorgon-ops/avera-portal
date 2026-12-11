begin;

insert into auth.users (id, email)
values
  ('00000000-0000-0000-0000-000000000001', 'teacher-one@example.test'),
  ('00000000-0000-0000-0000-000000000002', 'teacher-two@example.test'),
  ('00000000-0000-0000-0000-000000000003', 'unapproved@example.test');
insert into parent_portal_private.approved_teachers (user_id)
values ('00000000-0000-0000-0000-000000000001'), ('00000000-0000-0000-0000-000000000002');

do $$
begin
  if has_function_privilege('anon', 'public.publish_parent_snapshot(text,text,jsonb)', 'execute') then
    raise exception 'Anonymous users can publish.';
  end if;
  if has_schema_privilege('authenticated', 'parent_portal_private', 'usage') then
    raise exception 'Authenticated users can access the private schema.';
  end if;
  if has_function_privilege('anon', 'public.lookup_parent_credential(text,text)', 'execute')
    or has_function_privilege('anon', 'public.lookup_parent_credentials(text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.lookup_parent_credentials(text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.get_parent_snapshot(text,text,uuid)', 'execute')
    or has_function_privilege('anon', 'public.create_parent_session(text,text,text,uuid,timestamptz)', 'execute') then
    raise exception 'A public role can bypass parent authentication.';
  end if;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
do $$
begin
  begin
    perform public.publish_parent_snapshot('C1', 'TEST', '{"learners":[]}'::jsonb);
    raise exception 'Unapproved teacher was allowed to publish.';
  exception when insufficient_privilege then null;
  end;
end;
$$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select public.publish_parent_snapshot('C1', 'TEST-CODE', $json$
{
  "grade": "Grade 5",
  "learners": [{
    "id": "S1", "name": "Test Learner", "lrn": "123456789012",
    "passwordHash": "pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "profile": [{"label": "LRN", "value": "123456789012"}],
    "grades": {}, "reading": {}, "attendance": []
  }, {
    "id": "S2", "name": "Other Learner", "lrn": "123456789013",
    "passwordHash": "pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "profile": [], "grades": {}, "reading": {}, "attendance": []
  }]
}
$json$::jsonb);

reset role;
set local role service_role;
do $$
declare
  current_version uuid;
  result jsonb;
begin
  select snapshot_version into current_version
    from public.lookup_parent_credential('test-code', '123456789012');
  if current_version is null then raise exception 'The learner credential was not found.'; end if;
  perform set_config('test.snapshot_version', current_version::text, true);
  if not public.create_parent_session(repeat('a', 64), 'test-code', '123456789012', current_version, now() + interval '30 minutes') then
    raise exception 'The parent session was not created.';
  end if;
  if public.read_parent_session(repeat('a', 64))->'learners'->0->>'id' <> 'S1' then
    raise exception 'The parent session did not resolve to the learner.';
  end if;
  result := public.get_parent_snapshot('test-code', '123456789012', current_version);
  if jsonb_array_length(result->'learners') <> 1
    or result->'learners'->0->>'id' <> 'S1'
    or result->'learners'->0 ? 'passwordHash'
    or result::text like '%Other Learner%' then
    raise exception 'The parent snapshot was not restricted to one learner.';
  end if;
  if public.get_parent_snapshot('test-code', '000000000000', current_version) is not null then
    raise exception 'An unknown learner received a snapshot.';
  end if;
  for attempt in 1..10 loop
    if public.reserve_parent_login(repeat('b', 64), repeat('c', 64)) <> 0 then
      raise exception 'Login rate limit was triggered too early.';
    end if;
  end loop;
  if public.reserve_parent_login(repeat('b', 64), repeat('c', 64)) <= 0 then
    raise exception 'Login rate limit was not enforced.';
  end if;
end;
$$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);

do $$
begin
  begin
    perform count(*) from parent_portal_private.class_snapshots;
    raise exception 'Direct access to snapshots was allowed.';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.publish_parent_snapshot('C1', 'TEST-CODE', $json$
      {"learners":[{"id":"S1","lrn":"123456789012","passwordHash":"plaintext",
        "profile":[],"grades":{},"reading":{},"attendance":[]}]}
    $json$::jsonb);
    raise exception 'A plaintext password was accepted.';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.publish_parent_snapshot('C1', 'TEST-CODE', $json$
      {"learners":[{"id":"S1","lrn":"123456789012","profile":[{"label":"Birthdate","value":"2000-01-01"}],
        "grades":{},"reading":{},"attendance":[]}]}
    $json$::jsonb);
    raise exception 'An unapproved profile field was accepted.';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.publish_parent_snapshot('C1', 'TEST-CODE', $json$
      {"learners":[
        {"id":"S1","lrn":"123456789012","profile":[],"grades":{},"reading":{},"attendance":[]},
        {"id":"S2","lrn":"123456789012","profile":[],"grades":{},"reading":{},"attendance":[]}
      ]}
    $json$::jsonb);
    raise exception 'Duplicate LRNs were accepted.';
  exception when invalid_parameter_value then null;
  end;
end;
$$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
do $$
begin
  begin
    perform public.publish_parent_snapshot('C1', 'test-code', '{"learners":[]}'::jsonb);
    raise exception 'Another teacher reused the class code.';
  exception when unique_violation then null;
  end;
end;
$$;

select public.publish_parent_snapshot('C2', 'OTHER-CODE', $json$
  {"learners":[
    {"id":"S3","lrn":"123456789012","passwordHash":"pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      "profile":[],"grades":{},"reading":{},"attendance":[]},
    {"id":"S4","lrn":"123456789014","passwordHash":null,
      "profile":[],"grades":{},"reading":{},"attendance":[]}
  ]}
$json$::jsonb);
reset role;
set local role service_role;
do $$
begin
  if jsonb_array_length(public.lookup_parent_credentials('123456789012', null)) <> 2
    or jsonb_array_length(public.lookup_parent_credentials('123456789012', 'TEST-CODE')) <> 1
    or jsonb_array_length(public.lookup_parent_credentials('123456789012', 'wrong-code')) <> 0
    or jsonb_array_length(public.lookup_parent_credentials('123456789014', null)) <> 0
    or jsonb_array_length(public.lookup_parent_credentials('invalid', null)) <> 0 then
    raise exception 'The class-optional credential lookup returned incorrect candidates.';
  end if;
end;
$$;
reset role;
set local role authenticated;
do $$
begin
  if not public.unpublish_parent_snapshot('other-code') then
    raise exception 'Could not remove the second test class.';
  end if;
end;
$$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select public.publish_parent_snapshot('C1', 'TEST-CODE', $json$
  {"learners":[{
    "id":"S1","name":"Test Learner","lrn":"123456789012",
    "passwordHash":"pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "profile":[],"grades":{},"reading":{},"attendance":[]
  }]}
$json$::jsonb);
reset role;
set local role service_role;
do $$
declare
  current_version uuid;
begin
  if public.get_parent_snapshot(
    'test-code', '123456789012', current_setting('test.snapshot_version')::uuid
  ) is not null then
    raise exception 'An old parent session survived republishing.';
  end if;
  if public.read_parent_session(repeat('a', 64)) is not null then
    raise exception 'A persisted parent session survived republishing.';
  end if;
  select snapshot_version into current_version
    from public.lookup_parent_credential('test-code', '123456789012');
  if current_version is null or public.get_parent_snapshot('test-code', '123456789012', current_version) is null then
    raise exception 'The republished learner is not available to a new session.';
  end if;
  if not public.create_parent_session(repeat('d', 64), 'test-code', '123456789012', current_version, now() + interval '30 minutes') then
    raise exception 'The new parent session was not created.';
  end if;
  perform public.revoke_parent_session(repeat('d', 64));
  if public.read_parent_session(repeat('d', 64)) is not null then
    raise exception 'A signed-out parent session remained valid.';
  end if;
end;
$$;
reset role;

do $$
begin
  if (select count(*) from parent_portal_private.class_snapshots) <> 1
    or (select jsonb_array_length(snapshot->'learners') from parent_portal_private.class_snapshots) <> 1 then
    raise exception 'Republishing did not atomically replace the previous snapshot.';
  end if;
end;
$$;

set local role service_role;
do $$
declare
  current_version uuid;
begin
  select snapshot_version into current_version
    from public.lookup_parent_credential('test-code', '123456789012');
  if not public.create_parent_session(repeat('e', 64), 'test-code', '123456789012', current_version, now() + interval '30 minutes') then
    raise exception 'The session for expiry testing was not created.';
  end if;
  perform set_config('test.expiry_version', current_version::text, true);
end;
$$;
reset role;
alter table parent_portal_private.class_snapshots disable trigger rotate_snapshot_version;
update parent_portal_private.class_snapshots set published_at = clock_timestamp() - interval '30 days' + interval '1 minute';
set local role service_role;
do $$
begin
  if public.read_parent_session(repeat('e', 64)) is null
    or not exists (select 1 from public.lookup_parent_credential('test-code', '123456789012'))
    or jsonb_array_length(public.lookup_parent_credentials('123456789012', null)) <> 1 then
    raise exception 'A snapshot expired before 30 days.';
  end if;
end;
$$;
reset role;
update parent_portal_private.class_snapshots set published_at = clock_timestamp() - interval '30 days' - interval '1 second';
alter table parent_portal_private.class_snapshots enable trigger rotate_snapshot_version;
set local role service_role;
do $$
begin
  if exists (select 1 from public.lookup_parent_credential('test-code', '123456789012'))
    or jsonb_array_length(public.lookup_parent_credentials('123456789012', null)) <> 0
    or public.read_parent_session(repeat('e', 64)) is not null
    or public.get_parent_snapshot('test-code', '123456789012', current_setting('test.expiry_version')::uuid) is not null
    or public.create_parent_session(repeat('f', 64), 'test-code', '123456789012',
      current_setting('test.expiry_version')::uuid, now() + interval '30 minutes') then
    raise exception 'An expired snapshot remained accessible.';
  end if;
end;
$$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
do $$
begin
  if public.unpublish_parent_snapshot('test-code') then
    raise exception 'Another teacher removed the snapshot.';
  end if;
end;
$$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
do $$
begin
  if not public.unpublish_parent_snapshot('TEST-CODE') then
    raise exception 'The owner could not remove the snapshot.';
  end if;
  if public.unpublish_parent_snapshot('TEST-CODE') then
    raise exception 'Removing a missing snapshot reported a change.';
  end if;
end;
$$;
reset role;
do $$
begin
  if exists (
    select 1 from parent_portal_private.class_snapshots where class_code = 'test-code'
  ) then
    raise exception 'Clearing the online publication left its snapshot behind.';
  end if;
  if exists (
    select 1 from parent_portal_private.sessions where class_code = 'test-code'
  ) then
    raise exception 'Clearing the online publication left parent sessions behind.';
  end if;
end;
$$;
reset role;
rollback;
