create or replace function public.unpublish_parent_snapshot(p_class_code text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_teacher_id uuid := auth.uid();
  removed_class_code text;
begin
  if v_teacher_id is null or not exists (
    select 1 from parent_portal_private.approved_teachers where user_id = v_teacher_id
  ) then
    raise exception 'Teacher account is not approved for publishing.' using errcode = '42501';
  end if;
  if p_class_code is null or length(btrim(p_class_code)) not between 1 and 100 then
    raise exception 'Invalid class code.' using errcode = '22023';
  end if;

  delete from parent_portal_private.class_snapshots
  where teacher_id = v_teacher_id and class_code = lower(btrim(p_class_code))
  returning class_code into removed_class_code;
  if not found then
    return false;
  end if;

  delete from parent_portal_private.sessions where class_code = removed_class_code;
  return true;
end;
$$;

revoke all on function public.unpublish_parent_snapshot(text) from public, anon, authenticated;
grant execute on function public.unpublish_parent_snapshot(text) to authenticated;
