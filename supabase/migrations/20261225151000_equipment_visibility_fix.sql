-- 內含兩件事：
--   1) 效能：裝備 RPC 的權限改為「每個公會查一次」，不再逐列查（60 人 1,020ms → 116ms）。
--   2) 修正：all_manager（開所有管理可視）成員，本公會正副會長看不到的問題。
--      舊版 all_manager 只放行全站 staff，漏了本公會管理階層，反而比 guild_manager 更封閉。
--      修正後 all_manager 的可視範圍 = guild_manager 的範圍（本公會管理）再加上全站 staff。
-- CREATE OR REPLACE 保留既有權限；執行權限見 20261225150000_revoke_function_execute.sql。

begin;
set local lock_timeout = '5s';

create or replace function public.get_member_equipment(
  p_member_ids text[] default null,
  p_guild_id text default null
)
returns table(id text, equipment jsonb, records jsonb, exclusive_weapons jsonb, refining_traces integer)
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  with base as materialized (
    select * from public.get_member_equipment_unscoped(p_member_ids, p_guild_id)
  ),
  allowed as materialized (
    select b.*, m.guild_id,
           public.normalize_equipment_visibility(m.equipment_visibility) as vis
    from base b
    join public.members m on m.id = b.id
  ),
  -- 每個公會只檢查一次（NULL 公會自成一組）
  guild_ok as materialized (
    select d.guild_id, public.has_permission('equipment.read.managed', d.guild_id) as ok
    from (select distinct a.guild_id from allowed a) d
  ),
  gated as materialized (
    select a.*,
      (
        a.id in (select public.my_member_ids())
        or (select auth.uid()) is null
        or (select public.is_global_admin())
        -- all_manager（開所有管理可視）：本公會管理階層也要看得到，不是只有全站 staff。
        -- 這是這次的修正：舊版漏了本公會正副會長，導致此設定反而比 guild_manager 更不可見。
        or (a.vis = 'all_manager' and (
              (select public.has_permission('equipment.read.staff'))
              or exists (select 1 from guild_ok k where k.ok and k.guild_id is not distinct from a.guild_id)
           ))
        or (a.vis <> 'all_manager' and exists (
              select 1 from guild_ok k where k.ok and k.guild_id is not distinct from a.guild_id))
      ) as ok
    from allowed a
  )
  select
    g.id,
    case when g.ok then g.equipment end as equipment,
    case when g.ok then g.records end as records,
    case when g.ok then g.exclusive_weapons end as exclusive_weapons,
    case when g.ok then g.refining_traces end as refining_traces
  from gated g
  order by g.id;
$function$;

create or replace function public.get_member_equipment_showcase(
  p_member_ids text[] default null,
  p_guild_id text default null
)
returns table(id text, venom_serpent_c24 integer, chief_majesty_c24 integer, guardian_scale_c24 integer)
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $function$
  with base as materialized (
    select * from public.get_member_equipment_showcase_unscoped(p_member_ids, p_guild_id)
  ),
  allowed as materialized (
    select b.*, m.guild_id,
           public.normalize_equipment_visibility(m.equipment_visibility) as vis
    from base b
    join public.members m on m.id = b.id
  ),
  -- 每個公會只檢查一次（NULL 公會自成一組）
  guild_ok as materialized (
    select d.guild_id, public.has_permission('equipment.read.managed', d.guild_id) as ok
    from (select distinct a.guild_id from allowed a) d
  ),
  gated as materialized (
    select a.*,
      (
        a.id in (select public.my_member_ids())
        or (select auth.uid()) is null
        or (select public.is_global_admin())
        -- all_manager（開所有管理可視）：本公會管理階層也要看得到，不是只有全站 staff。
        -- 這是這次的修正：舊版漏了本公會正副會長，導致此設定反而比 guild_manager 更不可見。
        or (a.vis = 'all_manager' and (
              (select public.has_permission('equipment.read.staff'))
              or exists (select 1 from guild_ok k where k.ok and k.guild_id is not distinct from a.guild_id)
           ))
        or (a.vis <> 'all_manager' and exists (
              select 1 from guild_ok k where k.ok and k.guild_id is not distinct from a.guild_id))
      ) as ok
    from allowed a
  )
  select
    g.id,
    case when g.ok then g.venom_serpent_c24 end as venom_serpent_c24,
    case when g.ok then g.chief_majesty_c24 end as chief_majesty_c24,
    case when g.ok then g.guardian_scale_c24 end as guardian_scale_c24
  from gated g
  order by g.id;
$function$;

commit;
