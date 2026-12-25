-- 草稿，尚未套用。收回 public schema 中 SECURITY DEFINER 函式的多餘執行權。
-- 只改權限，不改函式內容、不動資料。可重複執行。
--
-- 背景：之前的 migration 只寫 REVOKE ... FROM public，但 Supabase 的預設權限
-- 會另外「直接」授權給 anon，所以必須連 anon 一起收回。

begin;
set local lock_timeout = '5s';

-- A. 只給後端（service_role）與其他 SECURITY DEFINER 函式內部使用。
--    前端沒有呼叫；內部呼叫者都以 postgres 身分執行，不受影響。
do $$
declare f text;
begin
  foreach f in array array[
    'public.get_user_id_by_email(text)',            -- update-password Edge Function 用 service key 呼叫
    'public.refresh_guild_median(integer, text)',   -- 無權限檢查且會寫入
    'public.refresh_home_page_stats()',             -- 無權限檢查且會重算、寫入
    'public.profile_by_auth(uuid)',
    'public.guild_ids_for(text)',
    'public.managed_guild_ids_for(text, text)',
    'public.get_member_equipment_unscoped(text[], text)',
    'public.get_member_equipment_showcase_unscoped(text[], text)',
    -- trigger / event trigger：觸發時不檢查 EXECUTE
    'public.bump_permission_version()',
    'public.guard_member_equipment_update()',
    'public.log_permission_change()',
    'public.protect_member_identity_columns()',
    'public.protect_profile_permissions()',
    'public.sync_profile_guild_for_member()',
    'public.sync_profile_members_from_profile()',
    'public.update_application_pending_count()',
    'public.update_guild_percent_shown()',
    'public.rls_auto_enable()'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- B. 登入後才需要。authenticated 必須保留：前端 RPC 與 RLS policy 都會用到。
do $$
declare f text;
begin
  foreach f in array array[
    'public.approve_member_claim(text)',
    'public.archive_members_bulk(json)',
    'public.can_edit_raid_record()',
    'public.can_view_equipment(text)',
    'public.current_discord_id()',
    'public.current_profile()',
    'public.get_admin_role()',
    'public.get_member_equipment(text[], text)',
    'public.get_member_equipment_showcase(text[], text)',
    'public.get_my_access()',
    'public.has_permission(text, text)',
    'public.is_admin()',
    'public.is_global_admin()',
    'public.is_guild_manager_of(text)',
    'public.is_guild_officer()',
    'public.is_manager()',
    'public.list_pending_claims()',
    'public.my_bound_members()',
    'public.my_claims()',
    'public.my_guild_ids()',
    'public.my_managed_guild_ids()',
    'public.my_member_ids()',
    'public.my_pending_claim()',
    'public.my_permissions(text)',
    'public.my_roles()',
    'public.owns_member(text)',
    'public.preview_access(uuid)',
    'public.reject_member_claim(text, text)',
    'public.request_member_claim(text)',
    'public.reset_guild_checkin_marks(text, boolean)',
    'public.restore_members_snapshot(jsonb)',
    'public.save_raid_records_bulk(integer, jsonb)',
    'public.search_claimable_members(text)',
    'public.set_member_checkin_marks(text, integer[])',
    'public.update_order(text, jsonb)'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated, service_role', f);
  end loop;
end $$;

-- B2. 首頁公會統計：設計上允許未登入者讀取，明確保留 anon。
revoke execute on function public.get_home_page_stats() from public;
grant execute on function public.get_home_page_stats() to anon, authenticated, service_role;

-- C. 之後由 postgres 新建的函式，預設不再開放給未登入者。
--    PUBLIC 的內建預設只能用「不帶 IN SCHEMA」的寫法收回，因此對其他 schema 也生效。
--    authenticated / service_role 在 public schema 的預設授權維持不變。
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke execute on functions from anon;

-- D. 自我檢查：不符預期就整批 rollback。
do $$
declare v_bad text;
begin
  select string_agg(p.oid::regprocedure::text, ', ') into v_bad
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and p.prosecdef
    and p.oid <> 'public.get_home_page_stats()'::regprocedure  -- 刻意公開
    and has_function_privilege('anon', p.oid, 'EXECUTE');
  if v_bad is not null then
    raise exception '仍可匿名執行：%', v_bad;
  end if;

  select string_agg(distinct p.oid::regprocedure::text, ', ') into v_bad
  from pg_policy pol
  join pg_depend d on d.classid = 'pg_policy'::regclass and d.objid = pol.oid
                  and d.refclassid = 'pg_proc'::regclass
  join pg_proc p on p.oid = d.refobjid
  where p.pronamespace = 'public'::regnamespace
    and not has_function_privilege('authenticated', p.oid, 'EXECUTE');
  if v_bad is not null then
    raise exception 'RLS 需要但 authenticated 無法執行：%', v_bad;
  end if;
end $$;

commit;
