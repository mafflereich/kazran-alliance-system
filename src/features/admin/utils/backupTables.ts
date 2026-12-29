import { supabase } from '@/shared/api/supabase';

/**
 * 可備份 / 還原的資料表，以及各表實際的主鍵。
 *
 * 順序有意義：父表在前、子表在後（外鍵相依）。
 * 還原時依此順序寫入、依相反順序刪除，否則會違反外鍵而中途失敗。
 * profiles 必須在 members 之後：它的 trigger 會用 members 重建綁定。
 */
export const BACKUP_TABLES = [
  { name: 'characters', primaryKey: 'id' },
  { name: 'costumes', primaryKey: 'id' },
  { name: 'guilds', primaryKey: 'id' },
  { name: 'members', primaryKey: 'id' },
  { name: 'profiles', primaryKey: 'discord_id' },
  { name: 'member_notes', primaryKey: 'uid' },
  { name: 'members_archive_history', primaryKey: 'id' },
  { name: 'ghost_records', primaryKey: 'uid' },
  { name: 'apply_mail', primaryKey: 'id' },
  { name: 'raid_seasons', primaryKey: 'id' },
  { name: 'guild_raid_records', primaryKey: 'id' },
  { name: 'member_raid_records', primaryKey: 'id' },
];

const PAGE_SIZE = 500;

const fetchPage = async (tableName: string, primaryKey: string, after: string | number | null) => {
  // members 有欄位未開放直接讀取，完整資料列只能透過後台專用 RPC 取得
  if (tableName === 'members') {
    return supabase.rpc('export_members_snapshot', { p_after: after, p_limit: PAGE_SIZE });
  }

  let query = supabase
    .from(tableName)
    .select('*')
    .order(primaryKey, { ascending: true })
    .limit(PAGE_SIZE);
  if (after !== null) query = query.gt(primaryKey, after);
  return query;
};

/** 讀取整張表。以主鍵做 keyset 分頁，並行寫入時也不會跳列或重複；任何一頁失敗就拋錯。 */
export const fetchAllRows = async (tableName: string): Promise<any[]> => {
  const table = BACKUP_TABLES.find(entry => entry.name === tableName);
  if (!table) throw new Error(`Unsupported table: ${tableName}`);

  const allRows: any[] = [];
  let after: string | number | null = null;

  while (true) {
    const { data, error } = await fetchPage(tableName, table.primaryKey, after);
    if (error) throw new Error(`${tableName}: ${error.message}`);

    const rows = (data ?? []) as any[];
    allRows.push(...rows);
    if (rows.length < PAGE_SIZE) return allRows;
    after = rows[rows.length - 1][table.primaryKey];
  }
};

/** Supabase 的錯誤可能是一般物件而非 Error，直接 String() 只會得到 [object Object]。 */
export const getErrorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
};

/** 欄位順序無關的比較用：RPC（jsonb）與 REST 回傳的欄位順序不同。 */
const canonicalize = (value: any): any => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  }
  return value;
};

export const isSameRow = (a: any, b: any): boolean =>
  JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
