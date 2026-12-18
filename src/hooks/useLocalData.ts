import { useCallback, useEffect, useState } from 'react';
import type { HistoryEntry, HistorySide, RecentFile } from '../types/history';
import { getDesktopAPI } from '../platform/desktop';

/** Recent files and comparison history, both kept by the Tauri Rust backend. Empty on the web. */
export function useLocalData() {
  const api = getDesktopAPI();
  const [recentFiles, setRecentFiles] = useState<RecentFile[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [saveHistory, setSaveHistoryState] = useState(false);
  const [preferencePending, setPreferencePending] = useState(true);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);

  useEffect(() => {
    if (!api) return;
    api.listRecentFiles().then(setRecentFiles);
    api.listHistory().then(setHistory);
    let active = true;
    void api.getSaveHistory().then(enabled => {
      if (active) setSaveHistoryState(enabled);
    }).catch(error => {
      if (active) setPreferenceError(`History paused. Could not load preferences. ${String(error)}`);
    }).finally(() => {
      if (active) setPreferencePending(false);
    });
    return () => { active = false; };
  }, [api]);

  const refreshRecentFiles = useCallback(async () => {
    if (api) setRecentFiles(await api.listRecentFiles());
  }, [api]);

  const recordComparison = useCallback(async (original: HistorySide, changed: HistorySide) => {
    if (!api || !saveHistory || preferencePending || preferenceError) return 'disabled' as const;
    const result = await api.addHistory({ original, changed });
    setHistory(result.entries);
    return result.status;
  }, [api, saveHistory, preferencePending, preferenceError]);

  const removeHistoryEntry = useCallback(async (id: string) => {
    if (api) setHistory(await api.removeHistory(id));
  }, [api]);

  const setSaveHistory = useCallback(async (enabled: boolean) => {
    if (!api || preferencePending) return;
    setPreferencePending(true);
    try {
      setSaveHistoryState(await api.setSaveHistory(enabled));
      setPreferenceError(null);
    } catch (error) {
      setPreferenceError(`History paused for this session. Could not save preferences. ${String(error)}`);
    } finally {
      setPreferencePending(false);
    }
  }, [api, preferencePending]);

  const clearHistory = useCallback(async () => {
    if (api) setHistory(await api.clearHistory());
  }, [api]);

  return {
    recentFiles,
    history,
    saveHistory,
    preferenceError,
    preferencePending,
    setSaveHistory,
    refreshRecentFiles,
    recordComparison,
    removeHistoryEntry,
    clearHistory,
  };
}
