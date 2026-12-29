# 權限管理方案（單一來源）

> ✅ **Phase 1 已上線（2026-11-02）**：頁面權限已改由 DB 的 `role_grants` 決定
> （等價遷移，parity 驗證 0 差異）；元件內的其他角色判斷仍是本文件描述的舊規則，Phase 2 才會替換。
> 新方案見 [plans/2026-11-02-permissions-v2.md](plans/2026-11-02-permissions-v2.md)。

本專案的權限分成「**身分**」、「**頁面**」、「**公會級能力**」、「**資料可見性**」四層。
所有頁面層級的規則都集中在 `src/shared/lib/access.ts`，元件請使用 `src/shared/lib/usePermissions.ts`，不要各自重寫角色判斷。

---

## 1. 身分來源（`profiles.user_role`）

| 角色 | 來源 | 說明 |
|---|---|---|
| `creator` | `admin_users`（後台帳號） | 最高權限，一律放行所有頁面 |
| `admin` | `admin_users`（後台帳號） | 管理員，一律放行所有頁面 |
| `manager` | Discord 身分組 `1251021144144740372` | 可進入後台勾選的頁面，但**不是公會幹部** |
| `member` | Discord 身分組 `1404976598507323393` | 一般成員 |
| `''` | 未對到身分組 | 幾乎所有頁面都會被擋下 |

另外有一個**與角色無關**的身分：

- **公會正/副會長（officer）**：`profiles.id` 綁定的成員中，`members.role = 'leader' | 'coleader'`。
- 由 `store/index.tsx` 的 `managedGuildIds` / `canManageGuild()` 計算，**不看 Discord manager 身分組**。
- 只在「公會管理」頁面視同 `manager`；其他頁面與能力仍依 `user_role`。

> 因此：`manager ≠ 公會幹部`、`公會幹部 ≠ 全域 manager`。這兩件事在 UI 與文件上都應分開描述。

---

## 2. 頁面權限（`access_control`）

- 目錄：`src/shared/lib/access.ts` → `PAGE_DEFINITIONS`
- 每筆包含：`id`、`group`、`scope`、`defaultRoles`、i18n 標籤／說明
- 生效值：`getEffectiveRoles(pageId, accessControl)`（後台有設定就用設定，沒有才用預設）
- 判斷：
  - `canUserAccessPage(pageId, role, accessControl)` — 依角色
  - `canUserAccessGuildPage(pageId, role, accessControl, canManageGuild)` — 公會頁規則

### 規則

1. `creator` / `admin` 一律放行（不受 `access_control` 限制）。
2. 其他角色：`access_control[pageId].roles` 是否包含自己的 `user_role`。
3. `scope = 'guild'` 的頁面（`guild_raid_manager`、`member_board`）：
   - 先看自己的角色有沒有被勾選；
   - 沒有的話，**公會正/副會長在 MANAGER 有勾選時視同 manager 放行**。
4. Header 與路由使用同一支函式；Header 額外要求 `access_control` 已載入，避免規則還沒回來就先放行。

### 預設值

| 分組 | 頁面 | pageId | 預設角色 | 範圍 |
|---|---|---|---|---|
| 聯盟功能 | 裝備表 `/guild/:id` | `costume_list` | member / manager / admin / creator | 全站 |
| 聯盟功能 | 服裝表 `/costumes` | `my_costumes` | member / manager / admin / creator | 全站 |
| 聯盟功能 | 申請信箱 `/mailbox` | `application_mailbox` | member / manager / admin / creator | 全站 |
| 聯盟功能 | 小遊戲 `/arcade` | `arcade` | manager / admin / creator | 全站 |
| 聯盟功能 | 小工具 `/toolbox` | `toolbox` | manager / admin / creator | 全站 |
| 公會管理 | 公會聯合戰管理 `/raid-manager`、`/raid` | `guild_raid_manager` | manager / admin / creator | **公會級** |
| 公會管理 | Team Assign Board `/team` | `member_board` | **admin / creator（固定）** | 全站 |
| 系統設定 | 後台 `/admin` | `admin_settings` | admin / creator | 全站 |
| （隱藏） | 聯盟戰記舊頁面 | `alliance_raid_record` | creator | 全站 |

---

## 3. 公會級能力（`canManageGuild`）

| 能力 | 判斷 | 說明 |
|---|---|---|
| 管理某公會 | `canManageGuild(guildId)` | `creator/admin` 全部；其他人需綁定該公會 leader/coleader |
| 檢視所有公會 | `isManager`（manager/admin/creator） | 只影響「看得到哪些公會」 |
| 處理申請信箱 | `can('mailbox.process')`（前端）＋ `has_permission('mailbox.process')`（DB） | 有任一個公會幹部身分即可；2026-11-03 起前後端同一個 key |
| 請貝拉提醒 | `canManageGuild(guildId)` | 只限該公會幹部 |
| 聯合戰分數／賽季 | `canManageGuild()` + 頁面權限 | 幹部只會管理 `managedGuildIds` |
| 服裝表矩陣 | `isManager || canManageGuild()` | 幹部只看自己管理的公會 |
| Team Assign Board | `isGlobalAdmin`（admin/creator） | **固定 admin-only，不受 `access_control` 影響** |
| 後台管理 | `isGlobalAdmin`（admin/creator） | manager 需 `admin_settings` 勾選，且只看部分分頁 |

---

## 4. 資料可見性（裝備 / 服裝）

裝備與服裝共用同一組隱私設定（`members.equipment_visibility`）：

| 級別 | 可讀取者 |
|---|---|
| `guild_manager`（預設） | 該成員所屬公會的 leader/coleader、`creator` / `admin`、本人 |
| `all_manager` | `creator` / `admin` / `manager`、本人 |

- 讀取唯一管道：`get_member_equipment` RPC（DB 端遮罩）。
- 前端鏡像：`shared/lib/equipment.ts` 的 `canViewEquipmentForUI()` 等函式。
- `records`（服裝）與 `exclusive_weapons`（UR 專武）是**整包一起遮**，沒有單件服裝的隱私粒度。
- 服裝表儲存（`updateMember`）會同步更新 `costumes_updated_at`，與 `updateMemberCostumeLevel` / `updateMemberExclusiveWeapon` 一致。
- 服裝表矩陣對「被遮蔽」的成員顯示鎖頭，不再顯示成 `-`。

---

## 5. 後台管理介面

`/admin` → 系統設定 → **權限設定**（舊「存取控制」分頁已於 2026-11-02 移除）：

- **角色權限**：30 個權限 × member / manager / officer / admin 的矩陣，點擊即時寫入 `role_grants`；
  連續點擊會合併成一次 bulk upsert / delete（500ms 佇列），admin 欄固定鎖定。
- **例外授權**：使用者 × 權限 × allow/deny × 公會 × 到期時間 × 原因（`user_grants`）。
  使用者、權限、公會都是**可搜尋／可篩選的 modal 選擇器**（上千成員、上百帳號也不會卡），
  權限顯示中文名稱＋白話說明；公會用名稱挑選，不需要貼 guild id。
- **選擇器內的篩選器**（`src/shared/ui/FilterSelect.tsx`）：公會／角色／權限類別一律是可搜尋的
  popover，**不是原生 `<select>`**——公會數量會到上百個，原生下拉選單無法搜尋也很難定位；
  選項 ≥ 8 個時自動出現搜尋框、清單限高可滾動、已選值可一鍵清除（Esc 只收這一層）。
  面板以 portal 掛在 `<body>`（fixed 定位），因此表格的 `overflow-x-auto` 與 modal 的
  `overflow-hidden` 都不會把它裁掉；「成員移轉」「解除封存選公會」也共用這支元件。
- **帳號健檢**：把 `profiles`（登入帳號）與 `members`（遊戲成員）對照，標出
  ①殘留綁定（`profiles.id` 指向已刪除成員）②綁到已封存成員 ③未綁定成員 ④從未登入（`auth_id` 為空）。
  同步流程是「**抓一次名單 → 本機比對 → 套用差異**」：
  1. 按「抓取 Discord 名單」呼叫貝拉（`GSD_Bella`）的 `GET /api/discordMembers`，
     一次取回**有 profile 的成員**與其角色（伺服器 9000+ 人裡只回幾百筆，避免 2–3 MB 的巨型 JSON）；
     bot 端有 **DB 快照（`discord_member_snapshot`，單列）＋記憶體** 兩層快取（TTL 10 分鐘），
     強制刷新（`?refresh=1`）最短間隔 2 分鐘，超限會回快取並標 `throttled`；
     Discord 掛掉時回舊快照並標 `stale`。體量與取捨見
     [plans/2026-11-03-discord-member-snapshot.md](plans/2026-11-03-discord-member-snapshot.md)；
  2. 前端把 Discord 角色 id 換成 `manager` / `member` 與 `profiles.user_role` 比對；
     **公會一律以系統的成員綁定為準**（跨公會管理會持有多個 Discord 公會身分組，不能拿來覆寫），
     DB 也由 `trg_profiles_enforce_user_guilds` 強制，登入同步或手動寫入都蓋不掉；
  3. 只有在按下「套用差異」時才寫入 `profiles.user_role` / `user_guilds`（每批 10 筆並行），
     並**刪除已離開伺服器的 profile**：先刪 `profiles`（`profile_members` 由
     `trg_profiles_sync_members_delete` 自動清），成功後再清該帳號的 `user_grants`
     （此表沒有 FK，不主動清會留下永遠不會被套用的孤兒授權）。
     `creator` / `admin` 與**系統上仍是現役成員者**一律保留（即使已離開伺服器）；刪除前會列出名單並要求確認。
     「管理身分衝突」篩選＝Discord 仍有管理身分組、但系統上已無現役成員，需人工確認。
  4. 一般情況不需手動同步：使用者開啟網頁時，前端每 24 小時會在背景呼叫一次 `sync-discord-roles` 更新角色。
  列表的篩選分三層，可疊加：**關鍵字搜尋**（帳號、Discord 名稱、成員名稱、公會、auth/discord UUID）
  ＋**欄位篩選**（角色、Discord 狀態用 `FilterSelect`；**公會用可橫向捲動的 chips（帶筆數）**，
  表格內公會名稱也可點擊直接篩選，因為公會有幾十個，下拉很難掃）
  ＋**健檢 chips**（需處理、待同步、殘留綁定、已封存、未綁定、從未登入）。
  「解除殘留綁定」只從 `profiles.id` 移除不存在的 id（DB trigger 會同步 `profile_members`）。
  **刻意不提供刪除 profile**：`user_grants` 綁的是 `auth_id`，誤刪會連授權與稽核一起失去意義。
- **`GET /api/discordMembers`（GSD_Bella）**：唯讀端點，回傳
  `{ guildId, fetchedAt, cached, stale, throttled, cacheTtlSeconds, cacheAgeSeconds, memberCount, serverMemberCount,
  members: [{ id, username, displayName, roleIds, roleNames, … }] }`；
  `memberCount` 是「有 profile 的成員數」、`serverMemberCount` 是伺服器人類成員總數（用來檢查過濾比例）。
  需要 admin / creator 的 Supabase access token。程式在 `GSD_Bella/routes/discordMembers.ts`
  （可用 `DISCORD_MEMBERS_REQUIRE_AUTH=false` 暫時關閉驗證）。
  這支取代了原本「每個帳號打一次 `sync-discord-roles`」的做法（300 個帳號 = 600 次 Discord API）。
- **預覽視角**：`preview_access(auth_id)`，顯示該使用者實際的 roles / 公會 / 權限。
- **稽核**：`system_logs`（`source='permissions'`）最近 50 筆。列表直接寫成人話
  （「角色權限｜幹部 → 編輯戰記分數 · 更新 · 允許範圍：全站 → 只在自己管理的公會」），
  操作者以 `profiles` 的顯示名稱＋角色呈現（查到不 profile 才退回 uuid 前 8 碼）；
  點箭頭展開「欄位／變更前／變更後」對照表，原始 `details` JSON 收在「顯示原始紀錄」裡。

> 舊的 `access_control` 表仍在資料庫中（回滾用），但已沒有任何 UI 會寫它；
> `role_grants` 是唯一生效來源。

---

## 6. 新增頁面的步驟

1. 在 `PAGE_DEFINITIONS` 新增一筆（`id`、`group`、`scope`、`defaultRoles`、i18n key）。
2. 在 `public/locales/{zh-TW,en}/admin.json` 的 `access.pages.<id>` 補 `label` / `desc`。
3. 在 `src/app/routes.tsx` 用 `<ProtectedRoute pageId="<id>">` 包住路由。
4. 若需要出現在 Header，於 `src/shared/ui/Header.tsx` 的 `navItems` 加一筆（同樣用 `pageId`）。
5. 若為公會級頁面，將 `scope` 設為 `'guild'`，並在頁面內用 `canManageGuild()` 限制可操作的公會。
6. 若頁面固定只有 `creator / admin` 能進（例如 Team Assign Board），加上 `adminOnly: true`；`access_control` 與公會幹部規則都會被忽略。

---

## 7. 前後端一致性（2026-11-02）

| 項目 | 前端 | 資料庫 |
|---|---|---|
| Team Assign Board | `member_board` → `adminOnly`（只有 creator / admin） | `members_insert/delete` 只允許 admin/creator；`update` 允許 admin、本人、或 `member.edit.managed`；`archive_members_bulk()` 檢查 `member.archive` |
| `/raid` 聯盟戰記 | manager 唯讀；公會幹部只顯示 `managedGuildIds` | `can_edit_raid_record()` 與 `save_raid_records_bulk()` 都只允許 admin/creator 或公會幹部 |
| 成員身分欄位 | UI 只開放裝備／服裝／備註 | trigger 預設禁止非 admin 修改 `name / guild_id / role / status / color`；例外：`member.edit.managed`（managed）可改身分欄位、`member.archive`（global）可封存 |
| 申請信箱 | `can('mailbox.process')` 控制狀態／刪除按鈕 | `公會幹部可更新申請` / `公會幹部可刪除申請` policy 用 `has_permission('mailbox.process')` |
| 賽季異動 | 賽季分頁各自用 `raid.season.manage` / `raid.score.write` / `raid.roster.move` | `raid_seasons` 用 `has_permission('raid.season.manage')`；成員紀錄用 `raid.score.write` |
| 封存歷史 | 後台「封存成員」分頁用 `can('admin.archive.read')` | SELECT 用 `has_permission('admin.archive.read')`（manager / admin 預設可讀）、寫入仍限 admin |
| 裝備／服裝 | `canViewEquipmentForUI()` 鏡像；本人編輯另需 `equipment.write.self` | `get_member_equipment()` 依 `equipment.read.managed` / `equipment.read.staff` 過濾；`can_view_equipment()` 同步 |
| `/raid-manager`（2026-11-02 起） | `manager` 可進入，但**只顯示自己公會**（`access.memberGuildIds`）且表格 `readOnly` | 編輯需 `raid.score.write`（officer/admin）；寫入 policy 未變 |
| 成員簽到（2026-11-02 起） | `/raid-manager` 的簽到欄與重置按鈕用 `can('raid.checkin.write')`，與分數編輯分開 | `set_member_checkin_marks()` / `reset_guild_checkin_marks()` 內建 `has_permission('raid.checkin.write', guild_id)`；貝拉 `/api/checkinTags` 也用同一權限 |
| 裝備／服裝編輯（2026-11-02 決議） | 只有本人，且需 `equipment.write.self`（`GuildDashboard.handleEditClick` / `MyCostumes`） | `members_equipment_guard`：本人改內容需 `equipment.write.self`、改可見度需 `equipment.visibility.configure`；非本人 → `42501`；備份還原走 `restore_members_snapshot()` |

對應 migration：`supabase/migrations/20261102120000_member_board_admin_only_and_rls_alignment.sql`

---

## 8. 已知取捨

- `can_edit_raid_record()` 對「任一公會幹部」放行整季寫入（封存賽季會一次更新所有公會，逐公會限制會讓操作中斷）；前端已把幹部可見公會限制為 `managedGuildIds`。
- 申請信箱的 `SELECT` 仍對所有登入者開放（前端 `fetchApplyMails()` 也抓全表）；若要只讓幹部看，需再改 SELECT policy 與前端查詢。
- `manager` 在 `/raid` 可以看全部公會，但唯讀；這是刻意保留的檢視能力。
- Team Assign Board 的「讀取」在 DB 層無法只限 admin（`members` 的 SELECT 也供裝備表使用）；但頁面、寫入與封存 RPC 都已限制為 admin/creator。

---

## 9. 2026-11-02 決議

| # | 決定 | 實作 |
|---|---|---|
| D1 | `manager` 可以進 `/raid-manager`，但**只看自己公會**（成員綁定的 `my_guild_ids()`）且完全唯讀 | `get_my_access().memberGuildIds`；`GuildRaidManager` 用 `can('page.raid_manage.view')` 進入、`can('raid.score.write')` 編輯、`can('raid.checkin.write')` 簽到；`GuildRaidTable` 新增 `readOnly` |
| D2 | **任何人都不能編輯他人裝備／服裝**（含 admin） | `equipment.write.managed` 已從權限目錄移除；`members_equipment_guard` 擋下非本人寫入；備份還原改走 `restore_members_snapshot()` |
| 額外 | `guilds` / `costumes` 寫入收回 admin-only | policy 改用 `has_permission('admin.guild.manage')` / `admin.costume.manage` |
| 後台 | `/admin → 權限設定`：矩陣、例外授權、預覽、稽核 | `PermissionManager` + `preview_access()` + `role_grants`/`user_grants` 稽核 trigger |

---

## 10. 權限目錄重整（2026-11-03）

### 10.1 單一來源與規則

- 目錄唯一來源：`src/shared/lib/permissions.ts`（共 32 個 key）。後台只讀這份，不在 UI 另外寫清單或說明。
- 每個權限**只能是讀取（`read`）或操作（`write`）其中一種**；不會出現「一次控制讀＋寫」的模糊項目。
  - 讀取 = 看得到／進得去（`page.*.view`、`*.read.*`、`admin.logs.read`）。
  - 操作 = 會寫入資料或執行（`*.write`、`*.manage`、`*.process`、`*.move`、`*.run`、`*.use`）。
- 要讓某人有操作能力，仍需確認他有對應的讀取權限（例如：`raid.season.manage` + `page.raid_manage.view`）。

### 10.2 後台控制面

「後台 → 權限設定 → 角色權限」現在提供：

- **分類**：頁面進出／裝備服裝／成員資料／聯合戰／申請信箱／後台管理／小遊戲。
- **篩選**：分類、讀取或操作、接線狀態（已接線／尚未接線）、只看已開啟。
- **搜尋**：中文名稱、英文名稱、權限 key、功能說明（例：`賽季`、`簽到`、`mailbox`）。
- **每列直接顯示**：名稱、key、讀／寫標籤、是否需要指定公會、實際功能說明，以及「前端檢查／資料庫檢查／尚未接線」。
- 讀取與操作在每個分類下**分區塊顯示**，不會混在同一張表。

### 10.3 聯合戰的讀寫拆分（前端已接線）

| 動作 | 權限 key |
|---|---|
| 進入 `/raid-manager`（唯讀） | `page.raid_manage.view` |
| 編輯分數／擊殺／超殺／賽季備註 | `raid.score.write` |
| 清除賽季分數／備註／超殺 | `raid.score.write` |
| 開季／編輯賽季／封存賽季 | `raid.season.manage` |
| 成員變動名冊／產生公告 | `raid.roster.move` |
| 新增／刪除招魂紀錄 | `raid.ghost.manage` |
| 簽到／重置簽到 | `raid.checkin.write` |

- 賽季操作面板只顯示目前有 write 權限的分頁；`activeTab` 指到沒權限的分頁時會自動切到第一個可用分頁。
- 只有 `page.raid_manage.view`、沒有任何 write key ⇒ 可進入但完全唯讀。
- `raid.season.manage` 的預設授權由 officer=`managed` 改為 `global`：`raid_seasons` 沒有 `guild_id`，DB policy 也不帶公會，原本就是全站生效；改為 global 只是讓目錄與實際行為一致。
- `mailbox.process` 同理改為 `global`：`apply_mail` 是全聯盟共用、沒有公會欄位，policy 也不帶公會。
- `raid.ghost.manage` 前後端都已接線：前端控制「招魂／刪除」按鈕，DB 的 `ghost_records_write` 改用 `has_permission('raid.ghost.manage')`。

### 10.4 接線狀態（2026-11-03：全部已接線）

`enforcedBy` 會列出這個 key 目前真的被哪裡讀取：

- `frontend`：路由或畫面會用 `can(key)` 擋。
- `database`：RLS / RPC 會用 `has_permission(key, guild_id)` 擋。
- 空陣列 = 目錄有 key、但沒有任何檢查點（後台會標紅「尚未接線」）。

2026-11-03 已把原本標示「尚未接線」的 key 全部補上檢查點：

| 權限 | 前端 | 資料庫 |
|---|---|---|
| `equipment.read.managed`／`equipment.read.staff` | — | `get_member_equipment()` / `get_member_equipment_showcase()` 權限不足時只回 null 欄位；`can_view_equipment()` 同步 |
| `equipment.write.self` | `GuildDashboard` / `MyCostumes` 本人編輯 | `members_equipment_guard`（改內容） |
| `equipment.visibility.configure` | — | `members_equipment_guard`（改可見度） |
| `member.edit.managed` | — | `members_update` policy + `protect_member_identity_columns` trigger（managed） |
| `member.archive` | — | `archive_members_bulk()` + trigger（global） |
| `member.note.write.managed` | — | `member_notes` insert/update policy |
| `admin.identity.manage` | 後台「身分綁定」分頁 | `profiles` trigger（`id` / `discord_id`）+ UPDATE policy |
| `admin.role.assign` | 後台「角色設定」分頁 | `profiles` trigger（`user_role`）+ UPDATE policy |
| `admin.logs.read` | 後台「系統日誌」/ 權限稽核分頁 | `system_logs` SELECT policy |
| `admin.tools.run` | 後台「工具」分頁 | `restore_members_snapshot()`、`export_members_snapshot()` |
| `admin.settings.manage` | 後台「系統設定」分頁 | `settings` INSERT/UPDATE/DELETE policy |
| `admin.permission.manage` | 後台「權限設定」分頁 | `role_grants` / `user_grants` 寫入 policy |
| `admin.archive.read`（新增） | 後台「封存成員」分頁 | `members_archive_history` SELECT policy |
| `arcade.speed_refining.use` | `SpeedRefining` 元件 | `lb_speedrefining` 寫入 policy |

### 10.5 新增的權限

`admin.archive.read`（讀取，後台）是這次唯一新增的 key：

- 用途：讀取「封存成員」清單與封存原因（`members_archive_history`）。
- 預設：`manager` / `admin` 全站可讀（與原本後台分頁的可見度一致）。
- 封存／還原成員仍是 `member.archive`（操作），兩者分開。
- 既有環境由 `20261103140000_permission_wire_unwired.sql` 寫入，新環境由 `20261102130000` 的 generated seed 建立。
