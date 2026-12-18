import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import type { DiffLine, DiffResult, DiffOptions, FileContent } from '../types/diff';
import { runBrowser } from '../platform/browser';
import { DEFAULT_DIFF_OPTIONS } from '../types/diff';
import { MAX_INPUT_BYTES, getInputLimitError, validateInput } from '../utils/limits';
import { getDesktopAPI } from '../platform/desktop';
import { invoke, isTauri } from '@tauri-apps/api/core';

async function detectLanguage(path: string | null, content: string): Promise<string> {
  const api = getDesktopAPI();
  return api ? api.detectLanguage(path, content) : runBrowser('detectLanguage', path, content);
}

const EMPTY_LINES: DiffLine[] = [];

export function useDiff() {
  const [originalFile, setOriginalFile] = useState<FileContent>({
    path: null,
    content: '',
    language: 'plaintext',
  });
  const [changedFile, setChangedFile] = useState<FileContent>({
    path: null,
    content: '',
    language: 'plaintext',
  });
  const [options, setOptions] = useState<DiffOptions>(DEFAULT_DIFF_OPTIONS);
  const [comparison, setComparison] = useState<{ result: DiffResult; filteredLines: DiffLine[] } | null>(null);
  const diffResult = comparison?.result ?? null;
  const filteredLines = comparison?.filteredLines ?? EMPTY_LINES;
  const [isComputing, setIsComputing] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [comparisonWarning, setComparisonWarning] = useState<string | null>(null);
  // Diff only runs after the user explicitly asks for it, so pasting into one side doesn't trigger it
  const [isComparing, setIsComparing] = useState(false);
  // Picked by hand; null means use each side's detected language
  const [languageOverride, setLanguageOverride] = useState<string | null>(null);

  // Whether a diff is already showing, so later recomputes (typing in the editors under the diff) can be debounced
  const hasResultRef = useRef(false);
  const requestIdRef = useRef(0);
  const restoreRequestRef = useRef(0);
  const languageRequestRef = useRef({ original: 0, changed: 0 });

  const { precision, ignoreCase, ignoreWhitespace, customIgnoreRules, hideUnchangedLines } = options;
  // Keep presentation changes independent of alignment. The browser can return context indices in the same call.
  const inputs = useMemo(() => ({
    original: originalFile.content,
    changed: changedFile.content,
    options: { ...DEFAULT_DIFF_OPTIONS, precision, ignoreCase, ignoreWhitespace, customIgnoreRules, hideUnchangedLines: true },
  }), [originalFile.content, changedFile.content, precision, ignoreCase, ignoreWhitespace, customIgnoreRules]);
  const cached = useRef<{
    inputs: typeof inputs;
    comparison: Promise<{ result: DiffResult; indices: number[] | null }>;
  } | null>(null);

  // Compute diff while comparing, and recompute when content or options change
  useEffect(() => {
    // Use requestIdleCallback or setTimeout to avoid blocking UI
    // The first diff runs immediately; recomputes wait a beat so typing doesn't diff on every keystroke
    const delay = hasResultRef.current && cached.current?.inputs !== inputs ? 150 : 0;
    let cancelled = false;
    const timeoutId = setTimeout(async () => {
      if (!isComparing || (!inputs.original && !inputs.changed)) {
        cached.current = null;
        hasResultRef.current = false;
        setComparison(null);
        setIsComputing(false);
        setComparisonWarning(null);
        return;
      }

      setIsComputing(true);
      setInputError(null);
      setComparisonWarning(null);
      const requestId = ++requestIdRef.current;

      const finish = (comparison?: { result: DiffResult; filteredLines: DiffLine[] }, error?: string) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        if (comparison) {
          hasResultRef.current = true;
          setComparison(comparison);
          setComparisonWarning(comparison.result.warning ?? null);
        } else {
          setComparison(null);
          setComparisonWarning(null);
          setInputError(error ?? 'The comparison could not be completed.');
        }
        setIsComputing(false);
      };

      try {
        if (cached.current?.inputs !== inputs) {
          cached.current = {
            inputs,
            comparison: isTauri()
              ? invoke<DiffResult>('compute_diff_cmd', inputs).then(result => ({ result, indices: null }))
              : runBrowser('compare', inputs.original, inputs.changed, inputs.options),
          };
        }
        const comparison = await cached.current.comparison;
        if (cancelled) return;
        const { result } = comparison;
        if (hideUnchangedLines && !comparison.indices) {
          comparison.indices = await invoke<number[]>('filter_diff_indices_cmd', { lines: result.lines, options: inputs.options });
        }
        const filteredLines = hideUnchangedLines && comparison.indices
          ? comparison.indices.map(index => result.lines[index])
          : result.lines;
        finish({ result, filteredLines });
      } catch (error) {
        if (cancelled) return;
        cached.current = null;
        finish(undefined, error instanceof Error ? error.message : String(error));
      }
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [isComparing, inputs, hideUnchangedLines]);

  const updateSide = useCallback((side: 'original' | 'changed', content: string, path: string | null) => {
    setInputError(null);
    setComparisonWarning(null);
    const requestId = ++languageRequestRef.current[side];
    const setFile = side === 'original' ? setOriginalFile : setChangedFile;
    setFile(prev => ({ ...prev, content, path }));
    void detectLanguage(path, content).catch(() => 'plaintext').then(language => {
      if (requestId === languageRequestRef.current[side]) {
        setFile(prev => ({ ...prev, language }));
      }
    });
    return true;
  }, []);

  const updateEditor = useCallback((side: 'original' | 'changed', content: string, currentPath: string | null, droppedPath?: string) => {
    // Keep immediate feedback for typing. File drops have already been validated.
    if (droppedPath === undefined) {
      const error = getInputLimitError(content);
      if (error) { setInputError(error); return; }
    }
    updateSide(side, content, droppedPath ?? currentPath);
  }, [updateSide]);

  const updateOriginalContent = useCallback((content: string, path?: string) => {
    updateEditor('original', content, originalFile.path, path);
  }, [updateEditor, originalFile.path]);

  const updateChangedContent = useCallback((content: string, path?: string) => {
    updateEditor('changed', content, changedFile.path, path);
  }, [updateEditor, changedFile.path]);

  const setOption = useCallback((updates: Partial<DiffOptions>) => {
    setOptions(prev => ({ ...prev, ...updates }));
  }, []);

  const reportInputError = useCallback((message: string) => setInputError(message), []);

  const swapFiles = useCallback(() => {
    languageRequestRef.current.original++;
    languageRequestRef.current.changed++;
    setOriginalFile(prevOrig => {
      setChangedFile(prevChanged => ({ ...prevChanged, ...prevOrig }));
      return { ...prevOrig, ...changedFile };
    });
  }, [changedFile]);

  const compare = useCallback(() => setIsComparing(true), []);

  const setSideFile = useCallback((side: 'original' | 'changed', file: { path: string | null; content: string }) =>
    updateSide(side, file.content, file.path), [updateSide]);

  /** Reopens a file from the recent list. False if it couldn't be read (it may have moved). */
  const openRecent = useCallback(async (side: 'original' | 'changed', filePath: string) => {
    const result = await getDesktopAPI()?.openRecentFile(filePath);
    if (!result) return false;
    if ('error' in result) {
      setInputError(result.error);
      return false;
    }
    return setSideFile(side, result);
  }, [setSideFile]);

  /** Loads both sides from a saved comparison and shows its diff */
  const restoreComparison = useCallback(async (
    original: { path: string | null; content: string },
    changed: { path: string | null; content: string },
  ) => {
    const request = ++restoreRequestRef.current;
    const { original: originalRevision, changed: changedRevision } = languageRequestRef.current;
    const isCurrent = () => request === restoreRequestRef.current
      && originalRevision === languageRequestRef.current.original
      && changedRevision === languageRequestRef.current.changed;
    try {
      await Promise.all([validateInput(original.content), validateInput(changed.content)]);
      if (!isCurrent()) return;
      setSideFile('original', original);
      setSideFile('changed', changed);
      setLanguageOverride(null);
      setIsComparing(true);
    } catch (error) {
      if (isCurrent()) setInputError(error instanceof Error ? error.message : String(error));
    }
  }, [setSideFile]);

  const closeDiff = useCallback(() => {
    hasResultRef.current = false;
    setIsComparing(false);
  }, []);

  const clearFiles = useCallback(() => {
    languageRequestRef.current.original++;
    languageRequestRef.current.changed++;
    hasResultRef.current = false;
    setIsComparing(false);
    setLanguageOverride(null);
    setOriginalFile({ path: null, content: '', language: 'plaintext' });
    setChangedFile({ path: null, content: '', language: 'plaintext' });
    setComparison(null);
    setInputError(null);
    setComparisonWarning(null);
  }, []);

  const loadFile = useCallback(async (side: 'original' | 'changed') => {
    const desktopAPI = getDesktopAPI();
    if (desktopAPI) {
      const result = await desktopAPI.openFile();
      if (result) {
        if ('error' in result) {
          setInputError(result.error);
          return;
        }
        setSideFile(side, result);
      }
    } else {
      // Fallback for web - use file input
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.txt,.md,.json,.xml,.yaml,.yml,.toml,.csv,.tsv,.env,.log,.js,.ts,.jsx,.tsx,.py,.java,.cs,.go,.rs,.rb,.php,.swift,.kt,.sh,.sql,.html,.css,.scss,.less';
      input.onchange = (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) {
          if (file.size > MAX_INPUT_BYTES) {
            setInputError('Each input is limited to 5 MiB.');
            return;
          }
          void file.text().catch(() => {
            throw new Error(`Could not read ${file.name}.`);
          }).then(async content => {
            await validateInput(content);
            setSideFile(side, { path: file.name, content });
          }).catch((error: Error) => setInputError(error.message));
        }
      };
      input.click();
    }
  }, [setSideFile]);

  const originalFileView = useMemo(
    () => (languageOverride ? { ...originalFile, language: languageOverride } : originalFile),
    [originalFile, languageOverride],
  );
  const changedFileView = useMemo(
    () => (languageOverride ? { ...changedFile, language: languageOverride } : changedFile),
    [changedFile, languageOverride],
  );

  return {
    // State
    originalFile: originalFileView,
    changedFile: changedFileView,
    languageOverride,
    options,
    diffResult,
    filteredLines,
    isComputing,
    inputError,
    comparisonWarning,
    isComparing,
    
    // Actions
    updateOriginalContent,
    updateChangedContent,
    setOption,
    reportInputError,
    setLanguageOverride,
    swapFiles,
    compare,
    openRecent,
    restoreComparison,
    closeDiff,
    clearFiles,
    loadFile,
  };
}
