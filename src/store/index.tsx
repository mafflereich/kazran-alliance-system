import React, { createContext, useContext, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Database, Guild, Member, Costume, Role, User, Character, ArchivedMember, ArchiveHistory, Toast, ToastType, Setting, ApplyMail, AccessControl, Equipment, PlayPreferences, EquipmentVisibility, CostumeRecord, CategoryVisibility, ResourceVisibility, EquipmentResources } from '@/entities/member/types';
import { EMPTY_ACCESS, type MyAccess } from '@/shared/lib/permissions';
import { supabase, supabaseInsert, supabaseKey, supabaseUpdate, supabaseUpsert, toCamel, toSnake, fetchAllPaginated } from '@/shared/api/supabase';
import { loadMemberSecrets, applySecretsToMembers } from '@/shared/api/memberSecrets';
import { getLatestSeasonId } from '@/shared/api/latestSeason';
import { writeQuery, readQuery } from '@/shared/api/http';
import { isDebugMode } from '@/shared/api/debugMode';
import { Logger } from '@/shared/utils/logger';
import { v4 as uuidv4 } from 'uuid';
import { useTranslation } from 'react-i18next';
import { formatDate } from '@/shared/lib/utils';
import { getEmptyEquipment, getEquipmentResources } from '@/shared/lib/equipment';
import { isGlobalAdminRole } from '@/shared/lib/access';

const defaultData: Database = {
  guilds: {},
  guildOrder: [],
  members: {},
  characters: {},
  costumes: {},
  settings: {},
  applyMails: {},
  accessControl: {}
};

type ViewState = { type: 'admin' } |
{ type: 'guild', guildId: string } |
{ type: 'application_mailbox' } |
{ type: 'arcade' } |
{ type: 'alliance_raid_record' } |
{ type: 'toolbox' } |
{ type: 'member_board' } |
  null;

interface AppContextType {
  db: Database;
  setDb: React.Dispatch<React.SetStateAction<Database>>;
  currentView: ViewState;
  setCurrentView: React.Dispatch<React.SetStateAction<ViewState>>;
  currentUser: string | null;
  setCurrentUser: React.Dispatch<React.SetStateAction<string | null>>;
  currentAvatar: string | null;
  userGuildRoles: string[];
  setuserGuildRoles: React.Dispatch<React.SetStateAction<string[]>>;
  userRole: User['role'] | null;
  userProfileId: string | null;

  // guild ids where the bound member is a leader/coleader (判斷公會管理員，不看 DC 身分組)
  managedGuildIds: string[];
  // 是否可管理某公會（creator/admin 或該公會正/副會長）
  canManageGuild: (guildId?: string | null) => boolean;

  // 權限快照（Phase 1：DB get_my_access()）。version = 0 表示尚未取得，
  // usePermissions() 會回退到舊規則，因此不影響現有行為。
  access: MyAccess;
  refreshAccess: () => Promise<void>;

  loadDiscordRoles: () => Promise<void>;

  // Initial data loading
  fetchInitialData: () => Promise<void>;

  // Member functions
  fetchMembers: (guildId: string, columns?: string, force?: boolean) => Promise<boolean>;
  fetchAllMembers: (force?: boolean) => Promise<boolean>;
  loadMembersByIds: (ids: string[], force?: boolean) => Promise<boolean>;
  searchMembers: (query: string, includeArchived?: boolean, page?: number, pageSize?: number) => Promise<{ data: Member[], total: number }>;
  addMember: (guildId: string, name: string, role?: Role, note?: string) => Promise<void>;
  updateMember: (memberId: string, data: Partial<Member>) => Promise<void>;
  updateMembersNotes: (entries: { id: string; note: string }[]) => Promise<void>;
  deleteMember: (memberId: string) => Promise<void>;
  archiveMember: (memberId: string, fromGuildId: string, reason: string) => Promise<void>;
  unarchiveMember: (memberId: string, targetGuildId: string) => Promise<void>;
  updateMemberCostumeLevel: (memberId: string, costumeId: string, level: number) => Promise<void>;
  updateMemberExclusiveWeapon: (memberId: string, characterId: string, hasWeapon: boolean) => Promise<void>;
  updateMemberProfile: (memberId: string, data: { equipment?: Equipment; playPreferences?: PlayPreferences; equipmentNote?: string; equipmentVisibility?: EquipmentVisibility; categoryVisibility?: CategoryVisibility; resourceVisibility?: ResourceVisibility; refiningTraces?: number; resources?: EquipmentResources }) => Promise<void>;

  // Guild functions
  addGuild: (name: string) => Promise<string | null>;
  updateGuild: (guildId: string, data: Partial<Guild>) => Promise<void>;
  deleteGuild: (guildId: string) => Promise<void>;

  // Character functions
  addCharacter: (name: string, order: number, nameE?: string) => Promise<void>;
  updateCharacter: (characterId: string, data: Partial<Character>) => Promise<void>;
  deleteCharacter: (characterId: string) => Promise<void>;
  updateCharactersOrder: (newOrder: Character[]) => Promise<void>;

  // Costume functions
  addCostume: (characterId: string, name: string, order: number, nameE?: string) => Promise<void>;
  updateCostume: (costumeId: string, data: Partial<Costume>) => Promise<void>;
  deleteCostume: (costumeId: string) => Promise<void>;
  updateCostumesOrder: (newOrder: Costume[]) => Promise<void>;

  // Settings functions
  updateSetting: (id: string, updates: Partial<Setting>) => Promise<void>;
  fetchSettings: () => Promise<void>;

  // Apply mail functions
  fetchApplyMails: () => Promise<void>;
  addApplyMail: (subject: string, content: string) => Promise<void>;
  updateApplyMail: (id: string, data: Partial<ApplyMail>) => Promise<void>;
  deleteApplyMail: (id: string) => Promise<void>;

  // Access control functions
  updateAccessControl: (page: string, roles: AccessControl['roles']) => Promise<void>;

  // Data management
  restoreData: (data: Partial<Database>) => Promise<void>;

  // Toast management
  toasts: Toast[];
  showToast: (message: string, type?: ToastType) => void;
  removeToast: (id: string) => void;

  // Music management
  userVolume: number | null;
  setUserVolume: (volume: number) => void;

  handleLogout: () => Promise<void>;

  isLoaded: boolean;
  isRoleLoading: boolean;
  isMembersLoading: boolean;
}

import { setUserId, logEvent } from '@/analytics';

const AppContext = createContext<AppContextType | undefined>(undefined);

/** Discord 身分組背景同步間隔（每個帳號、每個瀏覽器） */
const ROLE_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const roleSyncKey = (discordId: string) => `discord-role-synced-at:${discordId}`;

const getLastRoleSync = (discordId: string): number => {
  try {
    return Number(localStorage.getItem(roleSyncKey(discordId))) || 0;
  } catch {
    return 0;
  }
};

const markRoleSynced = (discordId: string) => {
  try {
    localStorage.setItem(roleSyncKey(discordId), String(Date.now()));
  } catch {
    // localStorage 不可用時略過，下次開啟再同步
  }
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation();

  const [db, setDbState] = useState<Database>(defaultData);
  const [currentView, setCurrentViewState] = useState<ViewState>(() => {
    const saved = localStorage.getItem('currentView');
    try {
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const setCurrentView = (view: React.SetStateAction<ViewState>) => {
    setCurrentViewState(prev => {
      const next = typeof view === 'function' ? (view as any)(prev) : view;
      if (next) {
        localStorage.setItem('currentView', JSON.stringify(next));
      } else {
        localStorage.removeItem('currentView');
      }
      return next;
    });
  };

  const [currentAvatar, setCurrentAvatarState] = useState<string | null>(null);
  const [currentUser, setCurrentUserState] = useState<string | null>(null);
  const currentUserRef = useRef<string | null>(null);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);
  const [userGuildRoles, setuserGuildRolesState] = useState<string[]>([]);
  const [userRole, setUserRole] = useState<User['role'] | null>(null);
  const [userProfileId, setUserProfileId] = useState<string | null>(null);

  // 權限快照：DB 的 get_my_access() 是唯一真相；version = 0 代表尚未取得
  const [access, setAccess] = useState<MyAccess>(EMPTY_ACCESS);

  // 依綁定 member 的正/副會長身分，計算可管理的公會 id（不使用 DC 身分組）
  const managedGuildIds = useMemo(() => {
    if (!userProfileId) return [];
    const memberIds = userProfileId.split(',').map(id => id.trim()).filter(Boolean);
    const guildIds = new Set<string>();
    memberIds.forEach(mid => {
      const member = db.members[mid];
      if (member && (member.role === 'leader' || member.role === 'coleader') && member.guildId) {
        guildIds.add(member.guildId);
      }
    });
    return [...guildIds];
  }, [db.members, userProfileId]);

  const canManageGuild = useCallback((guildId?: string | null) => {
    if (isGlobalAdminRole(userRole)) return true;
    if (guildId) return managedGuildIds.includes(guildId);
    return managedGuildIds.length > 0;
  }, [userRole, managedGuildIds]);

  /**
   * 重新抓取權限快照（Phase 1）。
   * RPC 不存在（migration 未套用）或離線時保持 version = 0，
   * 由 usePermissions() 回退到舊規則，不影響現有行為。
   */
  const refreshAccess = useCallback(async () => {
    if (!supabase) return;
    try {
      const { data, error } = await supabase.rpc('get_my_access');
      if (error || !data) return;
      setAccess(data as MyAccess);
    } catch (error) {
      console.warn('refreshAccess failed, falling back to legacy rules:', error);
    }
  }, []);

  useEffect(() => {
    if (!currentUser) {
      setAccess(EMPTY_ACCESS);
      return;
    }
    void refreshAccess();
  }, [currentUser, userProfileId, refreshAccess]);

  const [isRoleLoading, setIsRoleLoading] = useState(false);
  const [isMembersLoading, setIsMembersLoading] = useState(false);

  const handleLogout = async () => {
    logEvent('User', 'Logout', currentUser || 'unknown');
    Logger.info({ source: 'frontend_auth', action: 'logout', message: '使用者登出', details: { username: currentUser } });
    await supabase.auth.signOut();
    setCurrentUser(null);
    window.location.href = window.location.origin + window.location.pathname;
  };

  const setCurrentUser = (user: string | null) => {
    setCurrentUserState(user);
    setUserId(user);
    if (!user) {
      setuserGuildRolesState([]);
      setCurrentAvatarState(null);
      setUserRole(null);
      setUserProfileId(null);
    }
  };

  const setuserGuildRoles = (roles: string[]) => {
    setuserGuildRolesState(roles);
  };

  const applyProfileState = (profile: any, fallbackName: string, fallbackRole: User['role'] = 'member') => {
    setCurrentAvatarState(profile.avatar_url);
    setCurrentUser(profile.display_name || fallbackName);
    setUserRole(profile.user_role || fallbackRole);
    setuserGuildRolesState(profile.user_guilds ? profile.user_guilds.split(',').map((r: string) => r.trim()) : []);
    setUserProfileId(profile.id);
  };

  // 即時重新讀取目前使用者的 profile（供 Realtime 收到 profiles 更新時呼叫）
  const refreshProfile = async () => {
    if (!supabase) return;
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error || !session?.user) return;

    const user = session.user;

    if (user.app_metadata?.provider !== 'discord') {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id, user_role, user_guilds, display_name, avatar_url')
        .eq('id', user.id)
        .maybeSingle();
      if (!profile) return;
      applyProfileState(profile, user.email || 'Admin', 'admin');
      return;
    }

    const discordId = user.identities?.find((i: any) => i.provider === 'discord')?.id || user.user_metadata?.sub;
    if (!discordId) return;

    const { data: profile } = await supabase
      .from('profiles')
      .select('id, user_role, user_guilds, display_name, avatar_url')
      .eq('discord_id', discordId)
      .maybeSingle();

    if (!profile) return;
    applyProfileState(profile, user.user_metadata?.full_name || user.user_metadata?.name || 'User');
  };

  /**
   * 自助建立「尚未綁定成員」的 profile。
   *
   * 為什麼需要：原本登入完全依賴 Edge Function 的暱稱比對，
   * 比對失敗（改名、撞名、23505）就查不到 profile → 被強制登出（not_in_guild）。
   * 現在即使比對不到，也讓使用者登入，並在畫面上認領自己（再由會長/管理員核准）。
   *
   * DB 端 policy（profiles_insert_self）已限制：
   *   auth_id 必須是自己、id 必須為 NULL、user_role 只能是 member。
   */
  const selfProvisionProfile = async (
    user: any,
    discordId: string,
    discordUsername?: string,
  ) => {
    const payload = {
      discord_id: discordId,
      auth_id: user.id,
      display_name: discordUsername
        || user.user_metadata?.full_name
        || user.user_metadata?.name
        || null,
      avatar_url: user.user_metadata?.avatar_url || null,
      user_role: 'member',
    };

    const { error: insertError } = await writeQuery(() =>
      supabase.from('profiles').insert(payload)
    );

    if (insertError) {
      console.warn('[selfProvisionProfile] 建立 profile 失敗：', insertError);
      return null;
    }

    const { data: created } = await readQuery<any>(() =>
      supabase
        .from('profiles')
        .select('id, user_role, user_guilds, display_name, avatar_url')
        .eq('discord_id', discordId)
        .maybeSingle()
    );

    return created ?? null;
  };

  /**
   * 背景重新同步 Discord 身分組（每個帳號最多每 24 小時一次）。
   *
   * 角色原本只在「登入」時同步，但 session 會維持數月，
   * 期間身分組異動都不會反映。這裡在開啟網頁時補同步，不阻塞畫面；失敗則沿用現有資料。
   */
  const resyncDiscordRolesIfStale = async (discordId: string) => {
    if (!supabase || Date.now() - getLastRoleSync(discordId) < ROLE_SYNC_INTERVAL_MS) return;
    markRoleSynced(discordId);
    try {
      const { error } = await supabase.functions.invoke('sync-discord-roles', { body: {} });
      if (error) {
        console.warn('Background role sync failed:', error);
        return;
      }
      await refreshProfile();
      await refreshAccess();
    } catch (error) {
      console.warn('Background role sync failed:', error);
    }
  };

  const loadDiscordRoles = async (forceSync: boolean = false) => {
    if (currentUserRef.current) return;
    if (!supabase) return;

    setIsRoleLoading(true);

    try {
      const { data: { session }, error } = await supabase.auth.getSession();
      if (error || !session?.user) return;

      const user = session.user;

      if (user.app_metadata?.provider !== 'discord') {
        // Handle email/password admin login
        const { data: existingProfile, error: profileError } = await supabase
          .from('profiles')
          .select('id, user_role, user_guilds, display_name, avatar_url')
          .eq('id', user.id)
          .maybeSingle();

        console.log('Admin Login Debug:', { userId: user.id, existingProfile, profileError });

        if (!profileError && existingProfile) {
          applyProfileState(existingProfile, user.email || 'Admin', 'admin');
        } else {
          // Fallback if no profile exists for the email user
          setCurrentUser(user.email || 'User');
          setUserRole('member');
          setUserProfileId(null);
        }
        return;
      }

      const discordId = user.identities?.find((i: any) => i.provider === 'discord')?.id || user.user_metadata?.sub;
      if (!discordId) return;

      const discordUsername = user.user_metadata?.full_name || user.user_metadata?.name;

      // 1. 先檢查資料庫有沒有這個人的 profile
      let { data: existingProfile, error: profileError } = await supabase
        .from('profiles')
        .select('id, auth_id, user_role, user_guilds, display_name, avatar_url')
        .eq('discord_id', discordId)
        .maybeSingle();

      // 2. 如果沒有 profile，或 profile 存在但 auth_id 為 null（管理員手動建立、從未登入同步），觸發 Edge Function
      const shouldSync = forceSync || !existingProfile || !existingProfile.auth_id;

      // 用來區分「真的不在伺服器」與「Edge Function 同步失敗」這兩種同樣會查不到 profile 的情況。
      // 沒有這個旗標時，任何同步失敗（例如 profiles.id 唯一鍵衝突 23505）都會被誤報成
      // not_in_guild，讓管理員查錯方向。
      let syncFailed = false;

      if (shouldSync) {
        try {
          const { data, error: invokeError } = await supabase.functions.invoke('sync-discord-roles', {
            headers: {
              'Authorization': `Bearer ${session.access_token}`,
              'Content-Type': 'application/json'
            },
            body: {
              user_id: user.id,
              discord_id: discordId,
              username: discordUsername
            }
          });

          if (invokeError) {
            syncFailed = true;
            console.error('Edge function returned an error:', invokeError);
          } else {
            console.log('Edge function synced successfully:', data);
            markRoleSynced(discordId);
          }
        } catch (error) {
          syncFailed = true;
          console.error('Error invoking edge function:', error);
        }

        // 同步完後，重新抓取一次 profile
        const { data: syncedProfile } = await supabase
          .from('profiles')
          .select('id, user_role, user_guilds, display_name, avatar_url')
          .eq('discord_id', discordId)
          .maybeSingle();

        existingProfile = syncedProfile;
      }

      if (existingProfile) {
        applyProfileState(existingProfile, discordUsername || 'User');
        if (!shouldSync) void resyncDiscordRolesIfStale(discordId);
        return;
      }

      // 找不到 profile：允許自助建立一筆「尚未綁定任何成員」的 profile，
      // 讓使用者能登入並在畫面上認領自己（不再被迫登出）。
      const selfProvisioned = await selfProvisionProfile(user, discordId, discordUsername);
      if (selfProvisioned) {
        applyProfileState(selfProvisioned, discordUsername || 'User');
        Logger.info({
          source: 'frontend_auth',
          action: 'self_provision_profile',
          message: '建立未綁定的 profile（等待認領成員）',
          details: { discordId },
        });
        return;
      }

      {
        // 連 profile 都建不起來（極少數情況）→ 維持原本的強制登出流程
        console.warn('Unauthorized login attempt: profile missing and self-provision failed.');

        // 寫入系統日誌
        Logger.warn({
          source: 'frontend_auth',
          action: 'unauthorized_login',
          message: syncFailed
            ? '登入同步失敗 (Edge Function 回報錯誤，請看同時段的 edge_sync_discord 日誌)'
            : '未授權的登入嘗試 (不在公會內)',
          user_id: user.id,
          discord_id: discordId,
          details: { username: discordUsername, syncFailed }
        });

        // 強制登出並清空狀態
        await supabase.auth.signOut();
        setCurrentUser(null);
        setUserRole(null);
        setuserGuildRolesState([]);
        setCurrentAvatarState(null);
        setUserProfileId(null);

        // 延遲一點點顯示 Toast，確保畫面已經準備好
        // 注意：i18n key 必須帶 `login.` 命名空間前綴（translation.json 的 login 物件），
        // 少了前綴 i18next 會找不到鍵，直接把原始 key 當成文案顯示（使用者只會看到 "not_in_guild"）。
        setTimeout(() => {
          showToast(t(syncFailed ? 'login.sync_failed' : 'login.not_in_guild'), 'error');
        }, 500);
      }
    } catch (error) {
      console.error('Error in loadDiscordRoles:', error);
    } finally {
      setIsRoleLoading(false);
    }
  };

  const [loadedStates, setLoadedStates] = useState({
    global: false,
    guilds: false,
    costumes: false,
    characters: false
  });

  const isLoaded = loadedStates.global && loadedStates.guilds && loadedStates.costumes && loadedStates.characters;

  const [isOffline, setIsOffline] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const [userVolume, setUserVolumeState] = useState<number | null>(() => {
    const saved = localStorage.getItem('userVolume');
    return saved !== null ? Number(saved) : 0;
  });

  const setUserVolume = (volume: number) => {
    setUserVolumeState(volume);
    localStorage.setItem('userVolume', volume.toString());
  };

  const showToast = (message: string, type: ToastType = 'info') => {
    const id = uuidv4();
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => removeToast(id), 10000);
  };

  const removeToast = (id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  /**
   * 敏感資料（裝備 / 紀錄）載入失敗時的統一提示。
   * 絕對不要靜默略過 —— 那會讓使用者以為資料消失了。
   */
  const warnSecretsFailure = (scope: string, failedChunks: number, failedCount: number) => {
    if (failedCount === 0) return;
    console.error(`[${scope}] ${failedCount} 位成員的敏感資料載入失敗`);
    Logger.warn({
      source: 'data_fetch',
      action: scope,
      message: '成員敏感資料載入失敗（部分）',
      details: { failedChunks, failedCount },
    });
    showToast(t('common.fetch_failed'), 'error');
  };

  const fetchInitialData = async () => {
    try {
      const [guildsRes, charactersRes, costumesRes, settingsRes, accessControlRes] = await Promise.all([
        supabase ? supabase.from('guilds').select('id, name, tier, order_num, serial, is_display, username') : { data: [], error: null },
        supabase ? supabase.from('characters').select('id, name, name_e, order_num, atk_type, attribute') : { data: [], error: null },
        supabase ? supabase.from('costumes').select('id, name, name_e, character_id, image_name, order_num, is_new') : { data: [], error: null },
        supabase ? supabase.from('settings').select('id, bgm_url, bgm_default_volume, index_message, index_percent_type, application_pending_count, equipment_reminder_at') : { data: [], error: null },
        supabase ? supabase.from('access_control').select('page, roles') : { data: [], error: null },
      ]);

      if (guildsRes.error) throw guildsRes.error;
      if (charactersRes.error) throw charactersRes.error;
      if (costumesRes.error) throw costumesRes.error;
      // equipment_reminder_at 為較新的欄位；若 SQL 尚未執行，退回舊欄位清單避免整個 App 離線。
      let settingsData = settingsRes.data as any[] | null;
      if (settingsRes.error) {
        console.warn('Settings select failed, retrying without equipment_reminder_at:', settingsRes.error.message);
        const retry = await supabase.from('settings').select('id, bgm_url, bgm_default_volume, index_message, index_percent_type, application_pending_count');
        if (retry.error) throw retry.error;
        settingsData = (retry.data as any[]) ?? [];
      }
      // access_control might not exist yet, handle gracefully
      const accessControlData = accessControlRes.error ? [] : accessControlRes.data;

      const guilds = (guildsRes.data as any[] || []).reduce((acc, guild) => ({ ...acc, [guild.id]: toCamel(guild) }), {});
      const characters = (charactersRes.data as any[] || []).reduce((acc, char) => ({ ...acc, [char.id]: toCamel(char) }), {});
      const costumes = (costumesRes.data as any[] || []).reduce((acc, costume) => ({ ...acc, [costume.id]: toCamel(costume) }), {});
      const settings = (settingsData || []).reduce((acc, setting) => ({ ...acc, [setting.id]: toCamel(setting) }), {});
      const accessControl = (accessControlData as any[] || []).reduce((acc, ac) => {
        const camelAc = toCamel<AccessControl>(ac);
        return { ...acc, [camelAc.page]: camelAc };
      }, {});

      setDbState(prev => ({
        ...prev,
        guilds,
        characters,
        costumes,
        settings,
        accessControl,
      }));

      setLoadedStates({ global: true, guilds: true, costumes: true, characters: true });

    } catch (error) {
      console.error("Error fetching initial data:", error);
      setIsOffline(true);
      setLoadedStates({ global: true, guilds: true, costumes: true, characters: true });
    }
  };

  // Subscribe to global data (costumes, users) and guilds
  useEffect(() => {
    const initAuth = async () => {
      if (!supabase) {
        console.warn("Supabase is not initialized. Auth features disabled.");
        return;
      }
      try {
        const { data: { session }, error } = await supabase.auth.getSession();
        if (error) {
          console.warn("Auth session error:", error.message);
          // If there's an auth error (like invalid refresh token), clear local storage to stop retry loops
          if (error.message.toLowerCase().includes('refresh token') || error.message.toLowerCase().includes('refresh_token')) {
            await supabase.auth.signOut();
            setCurrentUser(null);
            setCurrentView(null);
          }
        } else if (!session && currentUserRef.current) {
          // No session but we have a local user, clear it to stay in sync
          setCurrentUser(null);
          setCurrentView(null);
        }
      } catch (err) {
        console.error("Error initializing auth:", err);
      }
    };

    initAuth();

    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      const token = session?.access_token;

      if (session?.user && token && token.split('.').length === 3) {
        // 當 Discord 用戶主動登入時，觸發 sync-discord-roles（註冊/更新流程）
        if (event === 'SIGNED_IN') {
          await loadDiscordRoles(true);
        } else if (event === 'INITIAL_SESSION') {
          // 重新整理網頁時，只從資料庫讀取，不呼叫 Edge Function
          await loadDiscordRoles(false);
        }
      } else {
        setCurrentUser(null);
        setCurrentView(null);
      }
    });

    fetchInitialData();

    // 成員轉移公會後要更新前端權限狀態。原本每個分頁都長期訂閱 profiles 的
    // Realtime，只要有一個分頁開著，資料庫就會不停輪詢 WAL。
    // 改為分頁重新顯示時才重讀自己的 profile，最多每 5 分鐘一次。
    const PROFILE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
    let lastProfileRefresh = Date.now();
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastProfileRefresh < PROFILE_REFRESH_INTERVAL_MS) return;
      lastProfileRefresh = Date.now();
      void refreshProfile();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (subscription) {
        subscription.unsubscribe();
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Keep track of member subscription
  const [memberUnsub, setMemberUnsub] = useState<(() => void) | null>(null);



  // 登入/刷新時載入綁定成員，讓 managedGuildIds 能依正/副會長身分正確計算
  useEffect(() => {
    if (!userProfileId) return;
    const memberIds = userProfileId.split(',').map(id => id.trim()).filter(Boolean);
    if (memberIds.length === 0) return;
    const missing = memberIds.filter(mid => !db.members[mid]);
    if (missing.length > 0) {
      loadMembersByIds(memberIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userProfileId]);
  // Function to fetch members for a specific guild
  const fetchMembers = async (guildId: string, columns: string = 'id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status, member_notes(note, is_reserved, archive_remark), member_raid_records(id, season_id, score, season_note, overkill)', force: boolean = false): Promise<boolean> => {
    if (isOffline && !force) return false;
    if (force) setIsOffline(false);

    // Check if we already have members for this guild
    const hasCachedMembers = Object.values(db.members).some(m => m.guildId === guildId);

    // Only show loading if we don't have any data for this guild
    if (!hasCachedMembers) {
      setIsMembersLoading(true);
    }

    // 最新賽季 id（30 秒快取，避免每次進公會頁都重打一次 raid_seasons）
    const maxSeasonId = await getLatestSeasonId();

    const selectQuery = columns;
    // 巢狀的 member_raid_records 只取本賽季，避免把每位成員「所有賽季」的紀錄都拉下來
    const hasRaidRecordEmbed = selectQuery.includes('member_raid_records(');

    let data: any[];
    try {
      data = await fetchAllPaginated('members', selectQuery, q => {
        let query = q.eq('guild_id', guildId);
        if (hasRaidRecordEmbed && maxSeasonId !== null) {
          query = query.eq('member_raid_records.season_id', maxSeasonId);
        }
        return query;
      });
    } catch (error: any) {
      console.error("Error fetching members:", error);
      isDebugMode().then(enabled => {
        if (!enabled) return;
        supabase.auth.getSession().then(({ data: { session } }) => {
          console.error("=== DETAILED ERROR LOG FOR MEMBERS FETCH (fetchMembers) ===", JSON.stringify({
            errorDetails: error,
            errorMessage: error.message,
            errorCode: error.code,
            errorHint: error.hint,
            userSession: session?.user ? {
              id: session.user.id,
              email: session.user.email,
              role: session.user.role,
              app_metadata: session.user.app_metadata,
              user_metadata: session.user.user_metadata
            } : null,
            query: selectQuery,
            guildId: guildId
          }, null, 2));
        });
      });
      setIsOffline(true);
      showToast(t('common.fetch_members_failed'), 'error');
      setIsMembersLoading(false);
      return false;
    }

    const newMembers = data.reduce<Record<string, Member>>((acc, member) => {
      const camelMember = toCamel<any>(member);
      const memberNotes = Array.isArray(camelMember.memberNotes) ? camelMember.memberNotes[0] : camelMember.memberNotes;

      // Filter member_raid_records to only include records for the max season ID
      const allRaidRecords = Array.isArray(camelMember.memberRaidRecords) ? camelMember.memberRaidRecords : [];
      const filteredRaidRecords = maxSeasonId
        ? allRaidRecords.filter((r: any) => r.season_id === maxSeasonId)
        : [];
      const memberRaidRecords = filteredRaidRecords[0];

      // member_notes keys are in snake_case since toCamel uses { deep: false }
      const note = memberNotes?.note || '';
      const isReserved = memberNotes?.is_reserved || false;
      const archiveRemark = memberNotes?.archive_remark || '';
      const seasonNote = memberRaidRecords?.seasonNote || memberRaidRecords?.season_note || '';
      const overkill = memberRaidRecords?.overkill ?? null;
      const score = memberRaidRecords?.score ?? 0;
      const mappedMember: Member = {
        ...camelMember,
        note,
        isReserved,
        archiveRemark,
        seasonNote,
        overkill,
        score,
      };
      delete (mappedMember as any).memberNotes;
      delete (mappedMember as any).memberRaidRecords;
      return { ...acc, [mappedMember.id!]: mappedMember };
    }, {});

    const memberIds = Object.keys(newMembers);
    if (memberIds.length > 0) {
      const { secrets, failedChunks, failedMemberIds } = await loadMemberSecrets(memberIds);
      warnSecretsFailure('fetch_members', failedChunks, failedMemberIds.length);
      const merged = applySecretsToMembers(Object.values(newMembers), secrets);
      merged.forEach((m) => { if (m.id) newMembers[m.id] = m; });
    }

    setDbState(prev => {
      // Filter out old members of this guild from the previous state
      // This ensures that if a member was deleted on the server, they are removed from local state
      const otherGuildMembers = Object.entries(prev.members)
        .filter(([_, m]) => m.guildId !== guildId)
        .reduce((acc, [id, m]) => ({ ...acc, [id]: m }), {});

      return {
        ...prev,
        members: { ...otherGuildMembers, ...newMembers }
      };
    });

    if (isOffline) setIsOffline(false);
    setIsMembersLoading(false);
    return true;
  };

  const fetchAllMembers = async (force: boolean = false): Promise<boolean> => {
    if (isOffline && !force) return false;
    if (force) setIsOffline(false);
    setIsMembersLoading(true);
    let success = true;

    try {
      // 最新賽季 id（30 秒快取）
      const maxSeasonId = await getLatestSeasonId();

      // 本賽季的所有戰記分數（一次撈完，避免每位成員各打一次）
      const raidRecordsQuery = maxSeasonId !== null
        ? supabase
          .from('member_raid_records')
          .select('member_id, score, season_note, overkill')
          .eq('season_id', maxSeasonId)
        : Promise.resolve({ data: [] as any[], error: null });

      // keyset 分頁（ORDER BY id）：不會因並行寫入跳列/重複列，也不會被 1000 筆上限截斷
      let allMembersData: any[] = [];
      try {
        allMembersData = await fetchAllPaginated<any>(
          'members',
          'id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status, member_notes(note, is_reserved, archive_remark)',
          undefined,
          { pageSize: 500 },
        );
      } catch (pageError: any) {
        console.error("Error fetching all members:", pageError);
        isDebugMode().then(enabled => {
          if (!enabled) return;
          supabase.auth.getSession().then(({ data: { session } }) => {
            console.error("=== DETAILED ERROR LOG FOR MEMBERS FETCH (fetchAllMembers) ===", JSON.stringify({
              errorDetails: pageError,
              errorMessage: pageError?.message,
              errorCode: pageError?.code,
              errorDetails2: pageError?.details,
              errorHint: pageError?.hint,
              userSession: session?.user ? {
                id: session.user.id,
                email: session.user.email,
                role: session.user.role,
                app_metadata: session.user.app_metadata,
                user_metadata: session.user.user_metadata
              } : null,
              query: "select('id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status, member_notes(note, is_reserved, archive_remark)')"
            }, null, 2));
          });
        });
        success = false;
      }

      const [{ data: raidRecordsData }] = await Promise.all([raidRecordsQuery]);

      // Always apply whatever pages we managed to fetch so a partial failure doesn't wipe existing data
      if (success || allMembersData.length > 0) {
        const raidRecordsByMemberId = (raidRecordsData || []).reduce((acc, record) => ({ ...acc, [record.member_id]: record }), {});

        const allMembers: Record<string, Member> = allMembersData.reduce((acc, member) => {
          const camelMember = toCamel<any>(member);
          const memberNotes = Array.isArray(camelMember.memberNotes) ? camelMember.memberNotes[0] : camelMember.memberNotes;

          const memberRaidRecord = raidRecordsByMemberId[camelMember.id];
          // member_notes keys are in snake_case since toCamel uses { deep: false }
          const note = memberNotes?.note || '';
          const isReserved = memberNotes?.is_reserved || false;
          const archiveRemark = memberNotes?.archive_remark || '';
          const seasonNote = memberRaidRecord?.season_note || '';
          const overkill = memberRaidRecord?.overkill ?? null;
          const score = memberRaidRecord?.score ?? 0;
          const mappedMember: Member = {
            ...camelMember,
            note,
            isReserved,
            archiveRemark,
            seasonNote,
            overkill,
            score,
          };
          delete (mappedMember as any).memberNotes;
          delete (mappedMember as any).memberRaidRecords;
          return { ...acc, [mappedMember.id!]: mappedMember };
        }, {});
        const allMemberIds = Object.keys(allMembers);
        if (allMemberIds.length > 0) {
          // MemberBoard 只顯示 score / overkill / seasonNote（來自 member_raid_records），
          // 不需要 equipment 等敏感資料；不在此呼叫 fetchMemberSecrets（會把全部成員
          // 丟進 get_member_equipment RPC，導致 timeout / HTTP 500）。
        }
        setDbState(prev => ({ ...prev, members: allMembers }));
      }

      if (success) {
        if (isOffline) setIsOffline(false);
      } else {
        setIsOffline(true);
        showToast(t('common.fetch_failed'), 'error');
      }
      setIsMembersLoading(false);
      return success;
    } catch (error) {
      console.error("Error fetching all members:", error);
      setIsOffline(true);
      showToast(t('common.fetch_failed'), 'error');
      setIsMembersLoading(false);
      return false;
    }
  };

  // 依成員 id 撈取並合併寫入 db.members（不覆蓋其他公會），供「我的服裝」等情境載入自己成員
  const loadMembersByIds = async (ids: string[], force: boolean = false): Promise<boolean> => {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return true;
    if (isOffline && !force) return false;
    if (force) setIsOffline(false);

    try {
      setIsMembersLoading(true);
      const selectQuery = 'id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status';
      const data = await fetchAllPaginated<Member>('members', selectQuery, q => q.in('id', uniqueIds));

      const newMembers: Record<string, Member> = data.reduce((acc, m) => ({ ...acc, [m.id!]: toCamel<Member>(m) }), {});

      const { secrets, failedChunks, failedMemberIds } = await loadMemberSecrets(Object.keys(newMembers));
      warnSecretsFailure('load_members_by_ids', failedChunks, failedMemberIds.length);
      const merged = applySecretsToMembers(Object.values(newMembers), secrets);
      merged.forEach((m) => { if (m.id) newMembers[m.id] = m; });

      setDbState(prev => ({ ...prev, members: { ...prev.members, ...newMembers } }));

      if (isOffline) setIsOffline(false);
      setIsMembersLoading(false);
      return true;
    } catch (error) {
      console.error("Error loading members by ids:", error);
      setIsOffline(true);
      setIsMembersLoading(false);
      return false;
    }
  };

  const searchMembers = async (query: string, includeArchived: boolean = false, page: number = 1, pageSize: number = 20): Promise<{ data: Member[], total: number }> => {
    if (!query.trim()) return { data: [], total: 0 };

    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    let queryBuilder = supabase
      .from('members')
      .select('id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status, member_notes(note, is_reserved, archive_remark), member_raid_records(score, season_note, overkill)', { count: 'exact' })
      .ilike('name', `%${query}%`)
      .order('status', { ascending: true }) // active comes before archived
      .order('name', { ascending: true })
      .range(from, to);

    if (!includeArchived) {
      queryBuilder = queryBuilder.eq('status', 'active');
    }

    // 只取「本賽季」的戰記：否則 embedded 會回傳該成員所有賽季的紀錄，
    // 後面取 [0] 就可能拿到舊賽季的分數（看起來像資料錯了/少了）。
    const maxSeasonId = await getLatestSeasonId();
    if (maxSeasonId !== null) {
      queryBuilder = queryBuilder.eq('member_raid_records.season_id', maxSeasonId);
    }

    const { data, error, count } = await queryBuilder;

    if (error) {
      console.error("Error searching members:", error);
      isDebugMode().then(enabled => {
        if (!enabled) return;
        supabase.auth.getSession().then(({ data: { session } }) => {
          console.error("=== DETAILED ERROR LOG FOR MEMBERS FETCH (searchMembers) ===", JSON.stringify({
            errorDetails: error,
            errorMessage: error.message,
            errorCode: (error as any).code,
            errorDetails2: (error as any).details,
            errorHint: (error as any).hint,
            userSession: session?.user ? {
              id: session.user.id,
              email: session.user.email,
              role: session.user.role,
              app_metadata: session.user.app_metadata,
              user_metadata: session.user.user_metadata
            } : null,
            query: "select('id, name, guild_id, role, play_preferences, equipment_note, is_equipment_hidden, equipment_visibility, category_visibility, resource_visibility, equipment_updated_at, costumes_updated_at, color, total_score, updated_at, status, member_notes(note, is_reserved, archive_remark), member_raid_records(score, season_note)')",
            searchQuery: query
          }, null, 2));
        });
      });
      return { data: [], total: 0 };
    }

    const mappedResults = (data as any[]).map(m => {
      const camelMember = toCamel<any>(m);
      const memberNotes = Array.isArray(camelMember.memberNotes) ? camelMember.memberNotes[0] : camelMember.memberNotes;
      const memberRaidRecords = Array.isArray(camelMember.memberRaidRecords) ? camelMember.memberRaidRecords[0] : camelMember.memberRaidRecords;
      // member_notes keys are in snake_case since toCamel uses { deep: false }
      const note = memberNotes?.note || '';
      const isReserved = memberNotes?.is_reserved || false;
      const archiveRemark = memberNotes?.archive_remark || '';
      const seasonNote = memberRaidRecords?.seasonNote || memberRaidRecords?.season_note || '';
      const overkill = memberRaidRecords?.overkill ?? null;
      const score = memberRaidRecords?.score ?? m.score ?? 0;
      const mappedMember: Member = {
        ...camelMember,
        note,
        isReserved,
        archiveRemark,
        seasonNote,
        overkill,
        score,
      };
      delete (mappedMember as any).memberNotes;
      delete (mappedMember as any).memberRaidRecords;
      return mappedMember;
    });

    const searchIds = mappedResults.map(m => m.id).filter((id): id is string => !!id);
    const { secrets, failedChunks, failedMemberIds } = await loadMemberSecrets(searchIds);
    warnSecretsFailure('search_members', failedChunks, failedMemberIds.length);
    const memberData = applySecretsToMembers(mappedResults, secrets);

    return {
      data: memberData,
      total: count || 0
    };
  };

  // Cleanup subscription on unmount
  useEffect(() => {
    return () => {
      if (memberUnsub) memberUnsub();
    };
  }, [memberUnsub]);

  // Auto-fetch when entering guild view
  useEffect(() => {
    if (currentView?.type === 'guild' && currentView.guildId) {
      fetchMembers(currentView.guildId);
    } else if (currentView?.type === 'admin') {
      // In admin view, we might not want to clear immediately if we are going to select a guild
      // But for now, let's clear to be safe, or let GuildMembersManager fetch
      setDbState(prev => ({ ...prev, members: {} }));
      if (memberUnsub) {
        memberUnsub();
        setMemberUnsub(null);
      }
    }
  }, [currentView?.type, (currentView as any)?.guildId]);

  // Helper to update local state (deprecated, but kept for compatibility)
  // This function is now primarily for local state updates and might be simplified or removed.
  const setDb = (value: React.SetStateAction<Database>) => {
    setDbState(value);
  };

  // Legacy（Phase 2 前）：舊「存取控制」UI 已移除，這裡保留給回滾與 set_page_roles 雙寫；
  // 新流程請用 role_grants（/admin → 權限設定）。
  const updateAccessControl = async (page: string, roles: AccessControl['roles']) => {
    const existing = db.accessControl[page];
    let error;

    if (existing) {
      const res = await supabaseUpdate('access_control', { roles }, { page });
      error = res.error;
    } else {
      const res = await supabaseInsert('access_control', { page, roles });
      error = res.error;
    }

    if (error) {
      console.error('Error updating access control:', error);
      Logger.error({ source: 'access_control', action: 'update_access_control', message: '更新頁面存取權限失敗', details: { page, roles, error: error.message } });
      showToast(t('common.update_failed'), 'error');
    } else {
      // Phase 1 雙寫：頁面判斷已改讀 role_grants，這裡同步一份，
      // 否則管理員會「存了 access_control、頁面卻沒變」。
      // migration 尚未套用（RPC 不存在）時只警告，不影響存檔。
      if (supabase) {
        const { error: syncError } = await supabase.rpc('set_page_roles', { p_page: page, p_roles: roles });
        if (syncError) {
          console.warn('set_page_roles failed（role_grants 未同步）:', syncError.message);
        }
      }

      setDbState(prev => ({
        ...prev,
        accessControl: {
          ...prev.accessControl,
          [page]: { page, roles }
        }
      }));
      await refreshAccess();
      Logger.info({ source: 'access_control', action: 'update_access_control', message: '更新頁面存取權限', details: { page, roles } });
      showToast(t('common.update_success'), 'success');
    }
  };

  const addMember = async (guildId: string, name: string, role: Role = 'member', note: string = '', isReserved: boolean = false) => {
    // Check if member already exists in active status
    const { data: activeData, error: activeError } = await supabase
      .from('members')
      .select('id, name')
      .eq('name', name)
      .eq('status', 'active')
      .maybeSingle();

    if (activeError) {
      console.error('Error checking active member:', activeError);
    }

    if (activeData) {
      showToast(t('common.member_exists', { name }), 'warning');
      return;
    }

    // Check if member exists in archived status
    const { data: archivedData, error: archivedError } = await supabase
      .from('members')
      .select('id, name')
      .eq('name', name)
      .eq('status', 'archived')
      .maybeSingle();

    if (archivedError) {
      console.error('Error checking archived member:', archivedError);
    }

    if (archivedData) {
      // If archived, unarchive them to the target guild
      await unarchiveMember(archivedData.id, guildId);
      if (note) {
        await updateMember(archivedData.id, { note });
      }
      return;
    }

    const newMemberId = uuidv4();
    const newMember = {
      id: newMemberId,
      name,
      guildId,
      role,
      records: {},
      updatedAt: Date.now()
    };

    // 不做 RETURNING：members 的敏感欄位未授權給 anon/authenticated 做 SELECT，
    // INSERT 搭配 RETURNING * 會因需讀取敏感欄位而回傳 permission denied。
    const { error } = await supabase
      .from('members')
      .insert(toSnake(newMember));

    if (error) {
      console.error('Error adding member:', error);
      Logger.error({ source: 'member_management', action: 'add_member', message: '新增成員失敗', details: { guildId, name, role, note, error: error.message } });
      return;
    }

    if (note || isReserved) {
      await supabase
        .from('member_notes')
        .upsert({ member_id: newMemberId, note, is_reserved: isReserved }, { onConflict: 'member_id' });
    }

    const addedMember = { ...newMember, note };
    Logger.info({ source: 'member_management', action: 'add_member', message: '新增成員', details: { memberId: newMemberId, guildId, name, role, note, isReserved } });
    setDbState(prev => ({
      ...prev,
      members: { ...prev.members, [addedMember.id]: addedMember }
    }));
  };

  const updateMemberCostumeLevel = async (memberId: string, costumeId: string, level: number) => {
    const currentRecords = db.members[memberId]?.records || {};
    const now = Date.now();
    const updatedRecords = {
      ...currentRecords,
      [costumeId]: { ...(currentRecords[costumeId] || {}), level, updatedAt: now }
    };

    const { error } = await supabase
      .from('members')
      .update({
        records: toSnake(updatedRecords),
        updated_at: now,
        costumes_updated_at: now
      })
      .eq('id', memberId);

    if (error) {
      console.error('Error updating member costume level:', error);
      Logger.error({ source: 'member_management', action: 'update_member_costume_level', message: '更新成員服裝等級失敗', details: { memberId, costumeId, level, error: error.message } });
    } else {
      Logger.info({ source: 'member_management', action: 'update_member_costume_level', message: '更新成員服裝等級', details: { memberId, costumeId, level } });
      setDbState(prev => ({
        ...prev,
        members: {
          ...prev.members,
          [memberId]: { ...prev.members[memberId], records: updatedRecords, updatedAt: now, costumesUpdatedAt: now }
        }
      }));
    }
  };

  const updateMember = async (memberId: string, data: Partial<Member>) => {
    const now = Date.now();
    const { note, isReserved, ...memberData } = data;

    // 服裝資料（records / exclusiveWeapons）一起更新時，同步更新 costumes_updated_at，
    // 與 updateMemberCostumeLevel / updateMemberExclusiveWeapon 的行為保持一致。
    const hasCostumeUpdate =
      memberData.records !== undefined || memberData.exclusiveWeapons !== undefined;

    // 不做 RETURNING（不回傳整列）：members 的部分敏感欄位（records /
    // exclusive_weapons / equipment…）未授權給 anon/authenticated 做 SELECT，
    // 若 UPDATE 搭配 RETURNING * 會因需讀取未授權欄位而回傳
    // 「permission denied for table members」。此函式亦不依賴回傳值。
    const { error } = await supabase
      .from('members')
      .update({
        ...toSnake(memberData),
        updated_at: now,
        ...(hasCostumeUpdate ? { costumes_updated_at: now } : {}),
      })
      .eq('id', memberId);

    // Upsert member_notes fields if any changed. onConflict on member_id makes this
    // atomic and prevents duplicate rows (relies on UNIQUE(member_id) constraint).
    const hasMemberNotesUpdate = note !== undefined || isReserved !== undefined;

    if (hasMemberNotesUpdate) {
      const noteData: Record<string, any> = { member_id: memberId };
      if (note !== undefined) noteData.note = note;
      if (isReserved !== undefined) noteData.is_reserved = isReserved;

      const { error: upsertNoteError } = await supabase
        .from('member_notes')
        .upsert(noteData, { onConflict: 'member_id' });
      if (upsertNoteError) console.error('Error upserting member_notes:', upsertNoteError);
    }

    if (error) {
      console.error('Error updating member:', error);
      Logger.error({ source: 'member_management', action: 'update_member', message: '更新成員資料失敗', details: { memberId, data, error: error.message } });
    } else {
      Logger.info({ source: 'member_management', action: 'update_member', message: '更新成員資料', details: { memberId, data } });
      setDbState(prev => ({
        ...prev,
        members: {
          ...prev.members,
          [memberId]: {
            ...prev.members[memberId],
            ...data,
            updatedAt: now,
            ...(hasCostumeUpdate ? { costumesUpdatedAt: now } : {}),
          },
        }
      }));
    }
  };

  const updateMembersNotes = async (entries: { id: string; note: string }[]) => {
    if (entries.length === 0) return;
    const now = Date.now();

    const rows = entries.map(({ id, note }) => ({ member_id: id, note }));
    // 單一批次寫入 member_notes，避免逐人 request/log。
    const { error } = await supabase
      .from('member_notes')
      .upsert(rows, { onConflict: 'member_id' });

    if (error) {
      console.error('Error updating member notes:', error);
      Logger.error({ source: 'member_management', action: 'update_members_notes', message: '批次更新成員備註失敗', details: { count: entries.length, error: error.message } });
      return;
    }

    Logger.info({ source: 'member_management', action: 'update_members_notes', message: '批次更新成員備註', details: { count: entries.length } });

    setDbState(prev => {
      const members = { ...prev.members };
      entries.forEach(({ id, note }) => {
        members[id] = { ...members[id], note, updatedAt: now };
      });
      return { ...prev, members };
    });
  };

  const addGuild = async (name: string) => {
    const username = name.toLowerCase();
    const newGuild = { id: uuidv4(), name, tier: 1, orderNum: 99, username };
    const { data, error } = await supabaseInsert('guilds', newGuild);
    if (error) {
      console.error('Error adding guild:', error);
      Logger.error({ source: 'guild_management', action: 'add_guild', message: '新增公會失敗', details: { name, error: error.message } });
      return null;
    } else if (data) {
      const addedGuild = data[0] as Guild;
      Logger.info({ source: 'guild_management', action: 'add_guild', message: '新增公會', details: { guildId: addedGuild.id, name } });
      setDbState(prev => ({ ...prev, guilds: { ...prev.guilds, [addedGuild.id!]: addedGuild } }));
      return addedGuild.id;
    }
    return null;
  };

  const updateGuild = async (guildId: string, data: Partial<Guild>) => {
    const updateData = { ...data };
    if (updateData.name) {
      updateData.username = updateData.name.toLowerCase();
    }
    const { error } = await supabaseUpdate('guilds', updateData, { id: guildId });
    if (error) {
      console.error('Error updating guild:', error);
      Logger.error({ source: 'guild_management', action: 'update_guild', message: '更新公會失敗', details: { guildId, data: updateData, error: error.message } });
    } else {
      Logger.info({ source: 'guild_management', action: 'update_guild', message: '更新公會', details: { guildId, data: updateData } });
      setDbState(prev => ({ ...prev, guilds: { ...prev.guilds, [guildId]: { ...prev.guilds[guildId], ...updateData } } }));
    }
  };

  const deleteGuild = async (guildId: string) => {
    const { error } = await supabase.from('guilds').delete().eq('id', guildId);
    if (error) {
      console.error('Error deleting guild:', error);
      Logger.error({ source: 'guild_management', action: 'delete_guild', message: '刪除公會失敗', details: { guildId, error: error.message } });
    } else {
      Logger.warn({ source: 'guild_management', action: 'delete_guild', message: '刪除公會', details: { guildId, name: db.guilds[guildId]?.name } });
      setDbState(prev => {
        const { [guildId]: _, ...rest } = prev.guilds;
        return { ...prev, guilds: rest };
      });
    }
  };

  const deleteMember = async (memberId: string) => {
    const { error } = await supabase.from('members').delete().eq('id', memberId);
    if (error) {
      console.error('Error deleting member:', error);
      Logger.error({ source: 'member_management', action: 'delete_member', message: '刪除成員失敗', details: { memberId, error: error.message } });
    } else {
      Logger.warn({ source: 'member_management', action: 'delete_member', message: '刪除成員', details: { memberId, name: db.members[memberId]?.name } });
      setDbState(prev => {
        const { [memberId]: _, ...rest } = prev.members;
        return { ...prev, members: rest };
      });
    }
  };

  const archiveMember = async (memberId: string, fromGuildId: string, reason: string) => {
    if (isOffline) {
      showToast(t('common.offline_warning'), 'warning');
      return;
    }

    // Step 1: Insert history
    const { error: historyError } = await supabase
      .from('members_archive_history')
      .insert({
        member_id: memberId,
        from_guild_id: fromGuildId,
        archive_reason: reason
      });

    if (historyError) throw historyError;

    // Step 2: Update member status
    const { error: memberError } = await supabase
      .from('members')
      .update({ status: 'archived', guild_id: null })
      .eq('id', memberId);

    if (memberError) throw memberError;

    // Update local state: Remove member from the current list
    setDbState(prev => {
      const newMembers = { ...prev.members };
      delete newMembers[memberId];
      return { ...prev, members: newMembers };
    });

    Logger.warn({ source: 'member_management', action: 'archive_member', message: '封存成員', details: { memberId, fromGuildId, reason, name: db.members[memberId]?.name } });
  };

  const unarchiveMember = async (memberId: string, targetGuildId: string) => {
    if (isOffline) {
      showToast(t('common.offline_warning'), 'warning');
      return;
    }

    const { data: archivedData, error: fetchError } = await supabase
      .from('members')
      .select(`
          id,
          status,
          member_notes(archive_remark),
          members_archive_history (
            id,
            member_id,
            from_guild_id,
            archive_reason,
            archived_at,
            guilds (
              name
            )
          )
        `)
      .eq('id', memberId)
      .single();

    if (fetchError || !archivedData) {
      console.error('Error fetching archived member details:', fetchError);
      return;
    }

    const archivedMember = toCamel(archivedData) as ArchivedMember;
    const historyArray = archivedMember.membersArchiveHistory ? toCamel(archivedMember.membersArchiveHistory) as ArchiveHistory[] : [];

    // Sort by archived_at descending to get the latest
    historyArray.sort((a, b) => new Date(b.archivedAt).getTime() - new Date(a.archivedAt).getTime());

    const latestHistory = historyArray[0];
    const archivedAt = latestHistory ? formatDate(latestHistory.archivedAt) : t('common.unknown_time');
    const archiveCount = historyArray.length;
    const remark = t('common.archive_remark', { time: archivedAt, count: archiveCount });

    // 不做 RETURNING：members 的敏感欄位（equipment / records / ...）未授權
    // 給 anon/authenticated 做 SELECT，若 UPDATE 搭配 RETURNING * 會因需讀取
    // 所有欄位（含敏感）而回傳「permission denied for table members」。
    const { error: updateError } = await supabase
      .from('members')
      .update({
        status: 'active',
        guild_id: targetGuildId
      })
      .eq('id', memberId);

    if (updateError) throw updateError;

    Logger.info({ source: 'member_management', action: 'unarchive_member', message: '解除封存成員', details: { memberId, targetGuildId, name: archivedMember.name } });

    const { error: upsertNoteError } = await supabase
      .from('member_notes')
      .upsert({ member_id: memberId, archive_remark: remark }, { onConflict: 'member_id' });
    if (upsertNoteError) console.error('Error upserting archive_remark:', upsertNoteError);

    // Update local state if needed (optional, depends on if we want to immediately show them in the guild)
    // Usually fetchMembers will handle this when the view changes, but for addMember flow it's good to have.
    setDbState(prev => {
      const updatedMembers = { ...prev.members };
      // If the member was already in our local state (unlikely if they were archived, unless we fetched all)
      if (updatedMembers[memberId]) {
        updatedMembers[memberId] = {
          ...updatedMembers[memberId],
          status: 'active',
          guildId: targetGuildId,
          archiveRemark: remark
        };
      }
      return { ...prev, members: updatedMembers };
    });
  };

  const updateMemberExclusiveWeapon = async (memberId: string, characterId: string, hasWeapon: boolean) => {
    const currentWeapons = db.members[memberId]?.exclusiveWeapons || {};
    const updatedWeapons = {
      ...currentWeapons,
      [characterId]: hasWeapon
    };

    const now = Date.now();
    const { error } = await supabase
      .from('members')
      .update({
        exclusive_weapons: toSnake(updatedWeapons),
        updated_at: now,
        costumes_updated_at: now
      })
      .eq('id', memberId);

    if (error) {
      console.error('Error updating exclusive weapon:', error);
      Logger.error({ source: 'member_management', action: 'update_member_exclusive_weapon', message: '更新成員專武失敗', details: { memberId, characterId, hasWeapon, error: error.message } });
    } else {
      Logger.info({ source: 'member_management', action: 'update_member_exclusive_weapon', message: '更新成員專武', details: { memberId, characterId, hasWeapon } });
      setDbState(prev => ({
        ...prev,
        members: {
          ...prev.members,
          [memberId]: { ...prev.members[memberId], exclusiveWeapons: updatedWeapons, updatedAt: now, costumesUpdatedAt: now }
        }
      }));
    }
  };

  const updateMemberProfile = async (
    memberId: string,
    data: {
      equipment?: Equipment;
      playPreferences?: PlayPreferences;
      equipmentNote?: string;
      equipmentVisibility?: EquipmentVisibility;
      categoryVisibility?: CategoryVisibility;
      resourceVisibility?: ResourceVisibility;
      refiningTraces?: number;
      resources?: EquipmentResources;
    }
  ) => {
    const now = Date.now();
    const current = db.members[memberId];

    // 重要資源與裝備共用同一個 jsonb（equipment.__resources），
    // 這樣不需要額外資料表欄位，也能沿用 get_member_equipment 的隱私遮蔽。
    const nextResources: EquipmentResources | undefined = data.resources
      ?? (data.refiningTraces !== undefined
        ? { ...getEquipmentResources(current?.equipment, current?.refiningTraces), refiningTrace: Math.max(0, Math.floor(Number(data.refiningTraces) || 0)) }
        : undefined);

    const equipmentWithResources = (nextResources
      ? { ...(data.equipment ?? current?.equipment ?? getEmptyEquipment()), __resources: nextResources }
      : data.equipment) as Equipment | undefined;

    // resources 不是資料表欄位，寫入前要移除。
    const { resources: _resources, ...dataForPayload } = data;
    const payload: Record<string, any> = toSnake({ ...dataForPayload, updatedAt: now });
    if (equipmentWithResources !== undefined) {
      payload.equipment = equipmentWithResources;
    }
    if (nextResources) {
      // 同步舊欄位，讓仍在讀 refining_traces 的程式（例如通知/統計）維持正常。
      payload.refining_traces = nextResources.refiningTrace;
      payload.equipment_updated_at = now;
    } else if (data.equipment !== undefined) {
      payload.equipment_updated_at = now;
    }

    // 注意：updateMemberProfile 會寫入敏感欄位（equipment / refining_traces），
    // 這些欄位刻意未授權給 anon/authenticated 做 SELECT（只能走
    // get_member_equipment RPC 讀取）。因此這裡不做 RETURNING（不回傳整列），
    // 避免 PostgREST 因需要讀取未授權欄位而回傳「permission denied for table
    // members」。僅依 error 判斷成功與否。
    const { error } = await supabase
      .from('members')
      .update(payload)
      .eq('id', memberId);

    if (error) {
      console.error('Error updating member profile:', error);
      Logger.error({ source: 'member_management', action: 'update_member_profile', message: '更新成員個人資料失敗', details: { memberId, data, error: error.message } });
      showToast(t('common.save_failed'), 'error');
      return;
    }
    Logger.info({ source: 'member_management', action: 'update_member_profile', message: '更新成員個人資料', details: { memberId, data } });
    setDbState(prev => {
      const prevMember = prev.members[memberId];
      return {
        ...prev,
        members: {
          ...prev.members,
          [memberId]: {
            ...prevMember,
            ...data,
            resources: nextResources ?? prevMember?.resources,
            refiningTraces: nextResources?.refiningTrace ?? prevMember?.refiningTraces,
            equipment: equipmentWithResources ?? prevMember?.equipment,
            updatedAt: now,
            equipmentUpdatedAt: (equipmentWithResources !== undefined || nextResources) ? now : prevMember?.equipmentUpdatedAt
          }
        }
      };
    });
  };

  const addCharacter = async (name: string, order: number, nameE: string = '') => {
    const newChar = { id: uuidv4(), name, nameE, orderNum: order };
    const { data, error } = await supabaseInsert('characters', newChar);
    if (error) {
      console.error('Error adding character:', error);
      Logger.error({ source: 'character_management', action: 'add_character', message: '新增角色失敗', details: { name, nameE, order, error: error.message } });
    } else if (data) {
      const addedChar = data[0];
      Logger.info({ source: 'character_management', action: 'add_character', message: '新增角色', details: { characterId: addedChar.id, name, nameE, order } });
      setDbState(prev => ({
        ...prev,
        characters: { ...prev.characters, [addedChar.id]: addedChar }
      }));
    }
  };

  const updateCharacter = async (characterId: string, data: Partial<Character>) => {
    const { error } = await supabaseUpdate('characters', data, { id: characterId });
    if (error) {
      console.error('Error updating character:', error);
      Logger.error({ source: 'character_management', action: 'update_character', message: '更新角色失敗', details: { characterId, data, error: error.message } });
    } else {
      Logger.info({ source: 'character_management', action: 'update_character', message: '更新角色', details: { characterId, data } });
      setDbState(prev => ({
        ...prev,
        characters: {
          ...prev.characters,
          [characterId]: { ...prev.characters[characterId], ...data }
        }
      }));
    }
  };

  const deleteCharacter = async (characterId: string) => {
    const { error } = await supabase.from('characters').delete().eq('id', characterId);
    if (error) {
      console.error('Error deleting character:', error);
      Logger.error({ source: 'character_management', action: 'delete_character', message: '刪除角色失敗', details: { characterId, error: error.message } });
    } else {
      Logger.warn({ source: 'character_management', action: 'delete_character', message: '刪除角色', details: { characterId, name: db.characters[characterId]?.name } });
      setDbState(prev => {
        const { [characterId]: _, ...rest } = prev.characters;
        return { ...prev, characters: rest };
      });
    }
  };

  const updateCharactersOrder = async (newOrder: Character[]) => {
    const updates = newOrder.map((char, index) => ({
      id: char.id,
      orderNum: index + 1
    })).filter(u => db.characters[u.id]?.orderNum !== u.orderNum);

    if (updates.length === 0) return;

    // Optimistic update
    setDbState(prev => {
      const newCharacters = { ...prev.characters };
      updates.forEach(u => {
        if (newCharacters[u.id]) {
          newCharacters[u.id] = { ...newCharacters[u.id], orderNum: u.orderNum };
        }
      });
      return { ...prev, characters: newCharacters };
    });

    try {
      // 一次 RPC 更新整批順序；原本是 N 個單列 update 並行，
      // 瀏覽器同網域只有 ~6 條連線，第 7 筆開始就是排隊，拖一次要等好幾秒。
      const { error } = await writeQuery(() =>
        supabase.rpc('update_order', {
          p_table: 'characters',
          p_rows: updates.map(u => ({ id: u.id, order_num: u.orderNum })),
        })
      );
      if (error) throw error;
      Logger.info({ source: 'character_management', action: 'update_characters_order', message: '更新角色順序', details: { updates } });
    } catch (error) {
      console.error('Error updating characters order:', error);
      Logger.error({ source: 'character_management', action: 'update_characters_order', message: '更新角色順序失敗', details: { updates, error: (error as any).message } });
      // Revert by fetching fresh data
      const { data, error: fetchError } = await supabase.from('characters').select('id, name, name_e, order_num, atk_type, attribute');
      if (!fetchError && data) {
        const characters = data.reduce((acc, char) => ({ ...acc, [char.id]: toCamel(char) }), {});
        setDbState(prev => ({ ...prev, characters }));
      }
    }
  };

  const addCostume = async (characterId: string, name: string, order: number, nameE: string = '') => {
    const newCostume = { id: uuidv4(), characterId: characterId, name, nameE, orderNum: order, isNew: false };
    const { data, error } = await supabaseInsert('costumes', newCostume);
    if (error) {
      console.error('Error adding costume:', error);
      Logger.error({ source: 'costume_management', action: 'add_costume', message: '新增服裝失敗', details: { characterId, name, nameE, order, error: error.message } });
    } else if (data) {
      const addedCostume = data[0];
      Logger.info({ source: 'costume_management', action: 'add_costume', message: '新增服裝', details: { costumeId: addedCostume.id, characterId, name, nameE, order } });
      setDbState(prev => ({
        ...prev,
        costumes: { ...prev.costumes, [addedCostume.id]: addedCostume }
      }));
    }
  };

  const updateCostume = async (costumeId: string, data: Partial<Costume>) => {
    const { error } = await supabaseUpdate('costumes', data, { id: costumeId });
    if (error) {
      console.error('Error updating costume:', error);
      Logger.error({ source: 'costume_management', action: 'update_costume', message: '更新服裝失敗', details: { costumeId, data, error: error.message } });
    } else {
      Logger.info({ source: 'costume_management', action: 'update_costume', message: '更新服裝', details: { costumeId, data } });
      setDbState(prev => ({
        ...prev,
        costumes: {
          ...prev.costumes,
          [costumeId]: { ...prev.costumes[costumeId], ...data }
        }
      }));
    }
  };

  const deleteCostume = async (costumeId: string) => {
    const { error } = await supabase.from('costumes').delete().eq('id', costumeId);
    if (error) {
      console.error('Error deleting costume:', error);
      Logger.error({ source: 'costume_management', action: 'delete_costume', message: '刪除服裝失敗', details: { costumeId, error: error.message } });
    } else {
      Logger.warn({ source: 'costume_management', action: 'delete_costume', message: '刪除服裝', details: { costumeId, name: db.costumes[costumeId]?.name } });
      setDbState(prev => {
        const { [costumeId]: _, ...rest } = prev.costumes;
        return { ...prev, costumes: rest };
      });
    }
  };

  const updateCostumesOrder = async (newOrder: Costume[]) => {
    const updates = newOrder.map((costume, index) => ({
      id: costume.id,
      orderNum: index + 1
    })).filter(u => db.costumes[u.id]?.orderNum !== u.orderNum);

    if (updates.length === 0) return;

    // Optimistic update
    setDbState(prev => {
      const newCostumes = { ...prev.costumes };
      updates.forEach(u => {
        if (newCostumes[u.id]) {
          newCostumes[u.id] = { ...newCostumes[u.id], orderNum: u.orderNum };
        }
      });
      return { ...prev, costumes: newCostumes };
    });

    try {
      // 一次 RPC 更新整批順序（原因同 updateCharactersOrder）
      const { error } = await writeQuery(() =>
        supabase.rpc('update_order', {
          p_table: 'costumes',
          p_rows: updates.map(u => ({ id: u.id, order_num: u.orderNum })),
        })
      );
      if (error) throw error;
      Logger.info({ source: 'costume_management', action: 'update_costumes_order', message: '更新服裝順序', details: { updates } });
    } catch (error) {
      console.error('Error updating costumes order:', error);
      Logger.error({ source: 'costume_management', action: 'update_costumes_order', message: '更新服裝順序失敗', details: { updates, error: (error as any).message } });
      // Revert by fetching fresh data
      const { data, error: fetchError } = await supabase.from('costumes').select('id, name, name_e, character_id, image_name, order_num, is_new');
      if (!fetchError && data) {
        const costumes = data.reduce((acc, costume) => ({ ...acc, [costume.id]: toCamel(costume) }), {});
        setDbState(prev => ({ ...prev, costumes }));
      }
    }
  };










  const restoreData = async (data: Partial<Database>) => {
    try {
      if (data.guilds) {
        await supabaseUpsert('guilds', Object.values(data.guilds));
      }
      if (data.characters) {
        await supabaseUpsert('characters', Object.values(data.characters));
      }
      if (data.costumes) {
        await supabaseUpsert('costumes', Object.values(data.costumes));
      }
      if (data.members) {
        await supabaseUpsert('members', Object.values(data.members));
      }

      showToast(t('common.restore_success_msg'), 'success');
      Logger.warn({ source: 'data_management', action: 'restore_data', message: '還原備份資料', details: { tables: Object.keys(data) } });
      setTimeout(() => window.location.reload(), 2000);
    } catch (error) {
      console.error('Error restoring data:', error);
      Logger.error({ source: 'data_management', action: 'restore_data', message: '還原備份資料失敗', details: { error: (error as any).message } });
      throw error;
    }
  };



  const updateSetting = async (id: string, updates: Partial<Setting>) => {
    if (isOffline) return;

    const { error } = await supabaseUpsert('settings', { id, ...updates });
    if (error) throw error;

    Logger.info({ source: 'setting_management', action: 'update_setting', message: '更新系統設定', details: { id, updates } });

    setDbState(prev => ({
      ...prev,
      settings: {
        ...prev.settings,
        [id]: {
          ...prev.settings[id],
          ...updates
        }
      }
    }));
  };

  const fetchSettings = async () => {
    if (isOffline) return;

    const primary = await supabase.from('settings').select('id, bgm_url, bgm_default_volume, index_message, index_percent_type, application_pending_count, equipment_reminder_at');
    let data = primary.data;
    if (primary.error) {
      // equipment_reminder_at 尚未建立時，退回舊欄位清單
      const retry = await supabase.from('settings').select('id, bgm_url, bgm_default_volume, index_message, index_percent_type, application_pending_count');
      if (retry.error) {
        console.error('Error fetching settings:', retry.error);
        return;
      }
      data = retry.data;
    }

    if (data) {
      const settings = data.reduce((acc, setting) => ({ ...acc, [setting.id]: toCamel(setting) }), {});
      setDbState(prev => ({ ...prev, settings }));
    }
  };

  const fetchApplyMails = async () => {
    if (isOffline) return;
    const { data, error } = await supabase.from('apply_mail').select('id, subject, content, status, created_at').order('created_at', { ascending: false });
    if (error) {
      console.error('Error fetching apply mails:', error);
      return;
    }
    if (data) {
      const applyMails = data.reduce((acc, mail) => ({ ...acc, [mail.id]: toCamel(mail) }), {});
      setDbState(prev => ({ ...prev, applyMails }));
    }
  };

  const addApplyMail = async (subject: string, content: string) => {
    const newMail = {
      id: uuidv4(),
      subject,
      content,
      status: 'pending',
      loginId: currentUser || 'anonymous'
    };
    const { data, error } = await supabaseInsert('apply_mail', newMail);
    if (error) {
      console.error('Error adding apply mail:', error);
      Logger.error({ source: 'apply_mail', action: 'add_apply_mail', message: '新增申請信件失敗', details: { subject, error: error.message } });
      throw error;
    }
    if (data) {
      const addedMail = data[0] as ApplyMail;
      Logger.info({ source: 'apply_mail', action: 'add_apply_mail', message: '新增申請信件', details: { mailId: addedMail.id, subject } });
      setDbState(prev => ({
        ...prev,
        applyMails: { [addedMail.id]: addedMail, ...prev.applyMails }
      }));
    }
  };

  const updateApplyMail = async (id: string, data: Partial<ApplyMail>) => {
    const { error } = await supabaseUpdate('apply_mail', data, { id });
    if (error) {
      console.error('Error updating apply mail:', error);
      Logger.error({ source: 'apply_mail', action: 'update_apply_mail', message: '更新申請信件失敗', details: { id, data, error: error.message } });
      throw error;
    }
    Logger.info({ source: 'apply_mail', action: 'update_apply_mail', message: '更新申請信件', details: { id, data } });
    setDbState(prev => ({
      ...prev,
      applyMails: {
        ...prev.applyMails,
        [id]: { ...prev.applyMails[id], ...data }
      }
    }));
  };

  const deleteApplyMail = async (id: string) => {
    const { error } = await supabase.from('apply_mail').delete().eq('id', id);
    if (error) {
      console.error('Error deleting apply mail:', error);
      Logger.error({ source: 'apply_mail', action: 'delete_apply_mail', message: '刪除申請信件失敗', details: { id, error: error.message } });
      throw error;
    }
    Logger.warn({ source: 'apply_mail', action: 'delete_apply_mail', message: '刪除申請信件', details: { id, subject: db.applyMails[id]?.subject } });
    setDbState(prev => {
      const { [id]: _, ...rest } = prev.applyMails;
      return { ...prev, applyMails: rest };
    });
  };

  if (!isLoaded) {
    return <div className="min-h-screen flex items-center justify-center bg-stone-100 text-stone-500">{t('common.loading')}</div>;
  }

  return (
    <AppContext.Provider value={{
      db, setDb, currentView, setCurrentView, currentUser, setCurrentUser, currentAvatar, userGuildRoles, setuserGuildRoles, userRole, userProfileId, managedGuildIds, canManageGuild, access, refreshAccess,
      fetchMembers, fetchAllMembers, loadMembersByIds, searchMembers, addMember, updateMember, updateMembersNotes, deleteMember, archiveMember, unarchiveMember, updateMemberCostumeLevel, updateMemberExclusiveWeapon, updateMemberProfile,
      loadDiscordRoles,
      fetchInitialData,
      addGuild, updateGuild, deleteGuild,
      addCharacter, updateCharacter, deleteCharacter, updateCharactersOrder,
      addCostume, updateCostume, deleteCostume, updateCostumesOrder,
      updateSetting, fetchSettings,
      fetchApplyMails, addApplyMail, updateApplyMail, deleteApplyMail,
      updateAccessControl,
      restoreData, toasts, showToast, removeToast,
      userVolume, setUserVolume, handleLogout, isLoaded, isRoleLoading, isMembersLoading
    }}>
      {children}
    </AppContext.Provider>
  );
};

export const useAppContext = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useAppContext must be used within AppProvider');
  return context;
};
