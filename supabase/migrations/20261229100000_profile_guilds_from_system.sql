-- ============================================================
-- profiles.user_guilds 一律以系統資料（成員綁定 → 所屬公會）為準
--
-- 問題：user_guilds 有兩個寫入來源互相覆蓋：
--   1. DB trigger（綁定變更／成員轉會）→ 系統上的公會
--   2. sync-discord-roles（每次登入）→ Discord 公會身分組的「名稱」
-- 身分組沒跟著轉會更新、公會改名（Luvencia→Aquila、BERNIE→Lecliss、LECLISS→ARINES）
-- 或管理持有多個公會身分組時，登入就會把正確值蓋掉，
-- 結果現役成員被「公會頁」擋在自己的公會外面。
--
-- 作法：BEFORE trigger 統一改寫，任何寫入者都蓋不掉；公會改名時也會重算。
-- creator / admin 不受公會限制，保留原值。user_role 不在此處理。
--
-- 可重複執行。
-- ============================================================

create or replace function public.enforce_profile_user_guilds()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.user_role in ('creator', 'admin') then
    return new;
  end if;

  new.user_guilds := (
    select string_agg(distinct g.name, ',' order by g.name)
    from public.profile_members pm
    join public.members m on m.id = pm.member_id
    join public.guilds g on g.id = m.guild_id
    where pm.profile_id = new.discord_id
      and m.status = 'active'
  );
  return new;
end;
$function$;

drop trigger if exists trg_profiles_enforce_user_guilds on public.profiles;
create trigger trg_profiles_enforce_user_guilds
  before insert or update of user_guilds, user_role, discord_id on public.profiles
  for each row execute function public.enforce_profile_user_guilds();

-- 公會改名：重算該公會所有成員的 profile（SET 自己即可觸發上面的 trigger）
create or replace function public.refresh_profile_guilds_on_rename()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.name is distinct from old.name then
    update public.profiles p
    set user_guilds = p.user_guilds
    where p.discord_id in (
      select pm.profile_id
      from public.profile_members pm
      join public.members m on m.id = pm.member_id
      where m.guild_id = new.id
    );
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_guilds_refresh_profile_guilds on public.guilds;
create trigger trg_guilds_refresh_profile_guilds
  after update of name on public.guilds
  for each row execute function public.refresh_profile_guilds_on_rename();

revoke execute on function public.enforce_profile_user_guilds() from public, anon, authenticated;
revoke execute on function public.refresh_profile_guilds_on_rename() from public, anon, authenticated;

-- 回填：只有值真的不同的列才更新
update public.profiles p
set user_guilds = p.user_guilds
where coalesce(p.user_role, '') not in ('creator', 'admin')
  and p.user_guilds is distinct from (
    select string_agg(distinct g.name, ',' order by g.name)
    from public.profile_members pm
    join public.members m on m.id = pm.member_id
    join public.guilds g on g.id = m.guild_id
    where pm.profile_id = p.discord_id
      and m.status = 'active'
  );
