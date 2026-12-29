import { useState } from 'react';
import { supabase } from '@/shared/api/supabase';
import { Logger } from '@/shared/utils/logger';
import { BACKUP_TABLES, fetchAllRows, getErrorMessage, isSameRow } from '../utils/backupTables';

export interface TableDiffSummary {
  tableName: string;
  primaryKey: string;
  addCount: number;
  updateCount: number;
  deleteCount: number;
  idsToDelete: any[];
  recordsToUpsert: any[];
}

export function useRestoreDiff() {
  const [isDiffing, setIsDiffing] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [diffSummary, setDiffSummary] = useState<TableDiffSummary[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const calculateDiff = async (jsonData: Record<string, any[]>) => {
    setIsDiffing(true);
    try {
      const summary: TableDiffSummary[] = [];

      const unsupported = Object.keys(jsonData).filter(name => !BACKUP_TABLES.some(table => table.name === name));
      if (unsupported.length > 0) throw new Error(`Unsupported table: ${unsupported.join(', ')}`);

      // 依外鍵順序處理；任何一張表讀取失敗就整個中止，不可略過後繼續還原
      for (const { name: tableName, primaryKey } of BACKUP_TABLES) {
        const importRecords = jsonData[tableName];
        if (importRecords === undefined) continue;
        if (!Array.isArray(importRecords) || importRecords.some(r => r?.[primaryKey] == null)) {
          throw new Error(`Invalid backup data: ${tableName}`);
        }

        const currentRecords = await fetchAllRows(tableName);

        const currentMap = new Map(currentRecords.map(r => [r[primaryKey], r]));
        const importMap = new Map(importRecords.map(r => [r[primaryKey], r]));

        const idsToDelete: any[] = [];
        const recordsToUpsert: any[] = [];
        let addCount = 0;
        let updateCount = 0;

        // Find deletes
        for (const [key, record] of currentMap.entries()) {
          if (!importMap.has(key)) {
            idsToDelete.push(key);
          }
        }

        // Find adds and updates
        for (const [key, record] of importMap.entries()) {
          if (!currentMap.has(key)) {
            addCount++;
            recordsToUpsert.push(record);
          } else {
            // 舊備份可能缺少後來新增的欄位：沿用現值，避免整列覆寫時被清空
            const currentRecord = currentMap.get(key);
            const mergedRecord = { ...currentRecord, ...record };
            if (!isSameRow(currentRecord, mergedRecord)) {
              updateCount++;
              recordsToUpsert.push(mergedRecord);
            }
          }
        }

        summary.push({
          tableName,
          primaryKey,
          addCount,
          updateCount,
          deleteCount: idsToDelete.length,
          idsToDelete,
          recordsToUpsert
        });
      }

      setDiffSummary(summary);
      setIsModalOpen(true);
    } catch (error) {
      console.error("Diff calculation failed:", error);
      throw error;
    } finally {
      setIsDiffing(false);
    }
  };

  const executeRestore = async () => {
    setIsRestoring(true);
    try {
      // 先刪子表再刪父表
      for (const { tableName, primaryKey, idsToDelete } of [...diffSummary].reverse()) {
        if (idsToDelete.length > 0) {
          const chunkSize = 100;
          for (let i = 0; i < idsToDelete.length; i += chunkSize) {
            const chunk = idsToDelete.slice(i, i + chunkSize);
            const { error } = await supabase.from(tableName).delete().in(primaryKey, chunk);
            if (error) throw new Error(`${tableName}: ${error.message}`);
          }
        }
      }

      // 先寫父表再寫子表
      for (const { tableName, recordsToUpsert } of diffSummary) {
        if (recordsToUpsert.length > 0) {
          const chunkSize = 100;
          for (let i = 0; i < recordsToUpsert.length; i += chunkSize) {
            const chunk = recordsToUpsert.slice(i, i + chunkSize);
            // members 走 SECURITY DEFINER RPC：裝備欄位有 guard，只有這條路徑能整列覆寫
            const { error } = tableName === 'members'
              ? await supabase.rpc('restore_members_snapshot', { p_rows: chunk })
              : await supabase.from(tableName).upsert(chunk);
            if (error) throw new Error(`${tableName}: ${error.message}`);
          }
        }
      }
      Logger.info({ source: 'data_management', action: 'restore_data', message: '還原備份資料', details: diffSummary.map(d => ({ table: d.tableName, add: d.addCount, update: d.updateCount, delete: d.deleteCount })) });
      setIsModalOpen(false);
      setDiffSummary([]);
    } catch (error) {
      console.error("Restore execution failed:", error);
      Logger.error({ source: 'data_management', action: 'restore_data', message: '還原備份資料失敗', details: { error: getErrorMessage(error) } });
      throw error;
    } finally {
      setIsRestoring(false);
    }
  };

  const cancelRestore = () => {
    setIsModalOpen(false);
    setDiffSummary([]);
  };

  return {
    isDiffing,
    isRestoring,
    diffSummary,
    isModalOpen,
    calculateDiff,
    executeRestore,
    cancelRestore
  };
}
