import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { supabase, fetchAllPaginated } from '@/shared/api/supabase';
import { writeQuery } from '@/shared/api/http';
import { invalidateLatestSeasonId } from '@/shared/api/latestSeason';
import { useAppContext } from '@/store';
import { Logger } from '@/shared/utils/logger';
import type { RaidSeason, MemberRaidRecord, GuildRaidRecord } from '../types';

interface Options {
  selectedSeasonId: string;
  seasons: RaidSeason[];
  setSeasons: React.Dispatch<React.SetStateAction<RaidSeason[]>>;
  setSelectedSeasonId: React.Dispatch<React.SetStateAction<string>>;
  setRecords: React.Dispatch<React.SetStateAction<Record<string, MemberRaidRecord>>>;
  fetchRecords: (isBackground?: boolean) => Promise<void>;
}

export function useSeasonManager({
  selectedSeasonId,
  seasons,
  setSeasons,
  setSelectedSeasonId,
  setRecords,
  fetchRecords,
}: Options) {
  const { showToast } = useAppContext();
  const { t } = useTranslation(['raid', 'translation']);

  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState('');

  const [isSeasonPanelOpen, setIsSeasonPanelOpen] = useState(false);
  const [activeSeasonTab, setActiveSeasonTab] = useState<'add' | 'edit' | 'archive' | 'delete' | 'memberMove'>('add');
  const [newSeason, setNewSeason] = useState({ season_number: 1, period_text: '', score_threshold: null as number | null, description: '', even_rounds: false });
  const [keepScores, setKeepScores] = useState(true);
  const [keepSeasonNotes, setKeepSeasonNotes] = useState(true);
  const [keepOverkill, setKeepOverkill] = useState(true);
  const [editSeason, setEditSeason] = useState({ season_number: 1, period_text: '', score_threshold: null as number | null, description: '', even_rounds: false });
  const [editSaving, setEditSaving] = useState(false);

  // Keep newSeason.season_number in sync with latest season
  useEffect(() => {
    if (seasons.length > 0) {
      const maxSeason = Math.max(...seasons.map(s => s.season_number));
      setNewSeason(prev => ({ ...prev, season_number: maxSeason + 1 }));
    }
  }, [seasons]);

  // Sync editSeason with selected season
  useEffect(() => {
    const selected = seasons.find(s => String(s.id) === String(selectedSeasonId));
    if (selected) {
      setEditSeason({
        season_number: selected.season_number,
        period_text: selected.period_text || '',
        score_threshold: selected.score_threshold ?? null,
        description: selected.description || '',
        even_rounds: selected.even_rounds ?? false,
      });
    }
  }, [selectedSeasonId, seasons]);

  const handleSaveSeason = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data, error } = await supabase
        .from('raid_seasons')
        .insert([newSeason])
        .select('id, season_number, period_text, score_threshold, description, even_rounds, is_archived');

      if (error) throw error;

      if (data && data.length > 0) {
        const createdSeason = data[0];
        setSeasons(prev => [createdSeason, ...prev].sort((a, b) => b.season_number - a.season_number));
        setSelectedSeasonId(String(createdSeason.id));
        // 新賽季＝新的「最新賽季」，讓 getLatestSeasonId() 的快取立即失效
        invalidateLatestSeasonId();
        // Copy previous season's guild notes
        const previousSeason = seasons.length > 0 ? seasons[0] : null;
        if (previousSeason) {
          const { data: prevGuildRecords, error: prevRecordsError } = await supabase
            .from('guild_raid_records')
            .select('guild_id, note')
            .eq('season_id', previousSeason.id);

          if (!prevRecordsError && prevGuildRecords && prevGuildRecords.length > 0) {
            const newGuildRecords = prevGuildRecords
              .filter((r: { guild_id: string; note: string | null }) => r.note !== null && r.note !== '')
              .map((r: { guild_id: string; note: string | null }) => ({ season_id: createdSeason.id, guild_id: r.guild_id, note: r.note }));

            if (newGuildRecords.length > 0) {
              const { error: upsertError } = await supabase
                .from('guild_raid_records')
                .upsert(newGuildRecords, { onConflict: 'season_id,guild_id' });
              if (upsertError) console.error('Error copying previous season guild notes:', upsertError);
            }
          }

          // Copy previous season's member records if requested
          if (keepScores || keepSeasonNotes || keepOverkill) {
            const { data: prevMemberRecords, error: prevMemberRecordsError } = await supabase
              .from('member_raid_records')
              .select('member_id, score, season_note, overkill')
              .eq('season_id', previousSeason.id);

            if (!prevMemberRecordsError && prevMemberRecords && prevMemberRecords.length > 0) {
              const newMemberRecords = prevMemberRecords
                .filter((r: { member_id: string; score: number; season_note: string; overkill: number | null }) => (keepScores && r.score) || (keepSeasonNotes && r.season_note) || (keepOverkill && r.overkill != null))
                .map((r: { member_id: string; score: number; season_note: string; overkill: number | null }) => ({
                  season_id: createdSeason.id,
                  member_id: r.member_id,
                  score: keepScores ? r.score : 0,
                  season_note: keepSeasonNotes ? r.season_note : '',
                  overkill: keepOverkill ? r.overkill : null,
                }));

              if (newMemberRecords.length > 0) {
                const { error: upsertMemberError } = await supabase
                  .from('member_raid_records')
                  .upsert(newMemberRecords, { onConflict: 'season_id,member_id' });
                if (upsertMemberError) console.error('Error copying previous season member records:', upsertMemberError);
              }
            }
          }
        }

        setIsSeasonPanelOpen(false);
        setNewSeason({ season_number: createdSeason.season_number + 1, period_text: '', score_threshold: null, description: '', even_rounds: false });
        setKeepScores(true);
        setKeepSeasonNotes(true);
        setKeepOverkill(true);

        Logger.info({
          source: 'raid_manager',
          action: 'create_season',
          message: '建立新賽季',
          details: { seasonId: createdSeason.id, seasonNumber: createdSeason.season_number, periodText: createdSeason.period_text, keepScores, keepSeasonNotes, keepOverkill },
        });
      }
    } catch (err: any) {
      console.error('Error saving season:', err);
      setError(`Error saving season: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveSeason = async () => {
    if (!selectedSeasonId) return;
    setArchiving(true);
    try {
      // 成員與紀錄都直接從 DB 讀「全部公會」：db.members 只有使用者點選過的公會，
      // 用它封存會漏掉沒載入的公會（season_guild 空白、中位數被覆蓋成 0）。
      const [allMembers, seasonRecords] = await Promise.all([
        fetchAllPaginated<{ id: string; guild_id: string | null; status: string | null }>('members', 'id, guild_id, status'),
        fetchAllPaginated<MemberRaidRecord>(
          'member_raid_records',
          'id, member_id, season_id, score, season_note, overkill, season_guild',
          q => q.eq('season_id', selectedSeasonId),
        ),
      ]);

      const latestRecords: Record<string, MemberRaidRecord> = {};
      seasonRecords.forEach(r => { latestRecords[r.member_id] = r; });

      // 戰記紀錄全員可讀，但 members 受 RLS 限制（幹部只看得到自己公會）。
      // 有紀錄卻看不到成員 → 名單不完整，中止封存，避免其他公會漏寫 season_guild。
      const visibleIds = new Set(allMembers.map(m => m.id));
      if (seasonRecords.some(r => !visibleIds.has(r.member_id))) {
        const message = t('raid.archive_incomplete_members');
        showToast(message, 'error');
        throw new Error(message);
      }

      // 只快照目前有公會的成員；已離開（無公會）的人保留原紀錄不動
      const recordsToUpsert = allMembers
        .filter(m => m.guild_id && (m.status !== 'archived' || latestRecords[m.id] !== undefined))
        .map(m => ({
          season_id: selectedSeasonId,
          member_id: m.id,
          season_guild: m.guild_id!,
          score: latestRecords[m.id]?.score ?? 0,
          season_note: latestRecords[m.id]?.season_note ?? '',
          overkill: latestRecords[m.id]?.overkill ?? null,
        }));

      if (recordsToUpsert.length === 0) throw new Error('No members to archive');

      // 快照與各公會中位數在同一個 transaction 內完成
      const { error: snapshotError } = await writeQuery(() =>
        supabase.rpc('save_raid_records_bulk', {
          p_season_id: Number(selectedSeasonId),
          p_rows: recordsToUpsert,
        })
      );
      if (snapshotError) throw snapshotError;

      const nextRecords = { ...latestRecords };
      recordsToUpsert.forEach(r => {
        nextRecords[r.member_id] = { ...latestRecords[r.member_id], ...r } as MemberRaidRecord;
      });

      const { error } = await supabase
        .from('raid_seasons')
        .update({ is_archived: true })
        .eq('id', selectedSeasonId);

      if (error) throw error;

      setRecords(nextRecords);
      setSeasons(prev =>
        prev.map(s => String(s.id) === String(selectedSeasonId).trim() ? { ...s, is_archived: true } : s)
      );
      setIsSeasonPanelOpen(false);

      fetchRecords();

      Logger.warn({ source: 'raid_manager', action: 'archive_season', message: '封存賽季', details: { seasonId: selectedSeasonId, recordCount: recordsToUpsert.length } });
    } catch (err: any) {
      console.error('Error archiving season:', err);
      Logger.error({ source: 'raid_manager', action: 'archive_season', message: '封存賽季失敗', details: { seasonId: selectedSeasonId, error: err.message } });
      setError(err.message);
    } finally {
      setArchiving(false);
    }
  };

  const handleEditSeason = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSeasonId) return;
    setEditSaving(true);
    try {
      const { error } = await supabase
        .from('raid_seasons')
        .update({
          season_number: editSeason.season_number,
          period_text: editSeason.period_text,
          score_threshold: editSeason.score_threshold,
          description: editSeason.description,
          even_rounds: editSeason.even_rounds,
        })
        .eq('id', selectedSeasonId);

      if (error) throw error;

      setSeasons(prev =>
        prev.map(s =>
          String(s.id) === String(selectedSeasonId)
            ? { ...s, ...editSeason }
            : s
        ).sort((a, b) => b.season_number - a.season_number)
      );
      setIsSeasonPanelOpen(false);

      Logger.info({ source: 'raid_manager', action: 'edit_season', message: '編輯賽季', details: { seasonId: selectedSeasonId, ...editSeason } });
    } catch (err: any) {
      console.error('Error editing season:', err);
      Logger.error({ source: 'raid_manager', action: 'edit_season', message: '編輯賽季失敗', details: { seasonId: selectedSeasonId, error: err.message } });
      setError(`Error editing season: ${err.message}`);
    } finally {
      setEditSaving(false);
    }
  };

  const handleDeleteRecords = async (type: 'score' | 'season_note' | 'overkill') => {
    if (!selectedSeasonId) return;
    setIsDeleting(true);
    try {
      const updateData = type === 'score' ? { score: 0 } : type === 'season_note' ? { season_note: '' } : { overkill: null };
      const { error } = await supabase
        .from('member_raid_records')
        .update(updateData)
        .eq('season_id', selectedSeasonId);

      if (error) throw error;

      fetchRecords();

      Logger.warn({ source: 'raid_manager', action: 'delete_season_records', message: '清除賽季紀錄', details: { seasonId: selectedSeasonId, type, updateData } });
    } catch (err: any) {
      console.error('Error deleting records:', err);
      Logger.error({ source: 'raid_manager', action: 'delete_season_records', message: '清除賽季紀錄失敗', details: { seasonId: selectedSeasonId, type, error: err.message } });
      setError(`Error deleting records: ${err.message}`);
    } finally {
      setIsDeleting(false);
    }
  };

  return {
    saving,
    archiving,
    isDeleting,
    editSaving,
    error,
    isSeasonPanelOpen,
    setIsSeasonPanelOpen,
    activeSeasonTab,
    setActiveSeasonTab,
    newSeason,
    setNewSeason,
    keepScores,
    setKeepScores,
    keepSeasonNotes,
    setKeepSeasonNotes,
    keepOverkill,
    setKeepOverkill,
    editSeason,
    setEditSeason,
    handleSaveSeason,
    handleEditSeason,
    handleArchiveSeason,
    handleDeleteRecords,
  };
}
