-- 後台備份專用：分頁匯出 members 的「完整」資料列。
--
-- members 的裝備等欄位沒有開放給 authenticated 直接讀取（隱私），
-- 所以前端 select('*') 會得到 42501，後台備份與還原比對都會失敗。
-- 還原（restore_members_snapshot）是整列覆寫，備份必須包含所有欄位，不能只挑可讀的欄位。
--
-- 權限與還原相同：admin.tools.run。以 id 做 keyset 分頁，回傳 JSON 陣列。
-- 可重複執行；不改動任何資料。

create or replace function public.export_members_snapshot(
  p_after text default null,
  p_limit integer default 500
)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_rows jsonb;
begin
  if not public.has_permission('admin.tools.run') then
    raise exception 'permission denied: admin.tools.run' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(page) order by page.id), '[]'::jsonb)
    into v_rows
  from (
    select m.*
    from public.members m
    where p_after is null or m.id > p_after
    order by m.id
    limit least(greatest(coalesce(p_limit, 500), 1), 500)
  ) page;

  return v_rows;
end;
$$;

revoke all on function public.export_members_snapshot(text, integer) from public, anon;
grant execute on function public.export_members_snapshot(text, integer) to authenticated, service_role;
