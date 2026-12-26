import { normalizePrefs } from './format.js';

/**
 * Overview cache & Stale-While-Revalidate (SWR) controller.
 * Keeps range/source switching at 0ms for cached views and silently
 * revalidates stale initial tool results without flashing or resetting tabs.
 */

export function overviewCacheKey(range, source) {
  return `${range || '30d'}:${source || 'all'}`;
}

export function createOverviewSyncController({ callTool, getState, onUpdate, onToast } = {}) {
  const cache = new Map();
  let reqSeq = 0;
  let bgSyncSeq = 0;
  let cacheEpoch = 0;

  function getCached(range, source) {
    return cache.get(overviewCacheKey(range, source)) || null;
  }

  function setCached(data) {
    if (!data || !data.kpis || data.stale === true) return;
    const key = overviewCacheKey(data.range, data.source);
    cache.set(key, data);
  }

  function clearCache() {
    cacheEpoch += 1;
    bgSyncSeq += 1;
    cache.clear();
    const st = getState();
    if (st) st.syncing = false;
  }

  async function revalidateInBackground(range, source) {
    const mySyncSeq = ++bgSyncSeq;
    const myEpoch = cacheEpoch;
    const targetKey = overviewCacheKey(range, source);
    const st = getState();
    st.syncing = true;
    onUpdate({ topbar: true });

    try {
      const fresh = await callTool('get_analytics_overview', { range, source, forceRefresh: false });
      if (myEpoch !== cacheEpoch) return null;
      if (fresh && fresh.kpis) {
        setCached(fresh);
        const cur = getState();
        const curKey = overviewCacheKey(cur.range, cur.source);
        // Only hot-swap visible overview if user is still viewing this range/source
        if (curKey === targetKey) {
          cur.overview = fresh;
          cur.error = null;
          if (mySyncSeq === bgSyncSeq) {
            cur.syncing = false;
          }
          onUpdate({ topbar: true, banner: true, content: true, silent: true });
          return fresh;
        }
      }
    } catch {
      // Silent background sync failure must not clobber already-rendered stale UI
    } finally {
      if (mySyncSeq === bgSyncSeq) {
        const cur = getState();
        if (cur.syncing) {
          cur.syncing = false;
          onUpdate({ topbar: true });
        }
      }
    }
    return null;
  }

  function applyToolResult(data) {
    if (!data || !data.kpis) return false;
    const st = getState();
    // Do not overwrite user-initiated filter selection if overview already exists
    if (st.userTriggeredOverview && st.overview) {
      if (data.stale !== true) setCached(data);
      return false;
    }

    reqSeq += 1;
    st.overview = data;
    if (typeof data.range === 'string') st.range = data.range;
    if (typeof data.source === 'string') st.source = data.source;
    st.initialResultReceived = true;
    st.cancelled = false;
    st.loadingOverview = false;
    st.error = null;

    if (data.stale === true) {
      // 0ms immediate render of cached/stale snapshot, followed by silent background refresh
      onUpdate({ topbar: true, banner: true, content: true });
      revalidateInBackground(st.range, st.source);
    } else {
      setCached(data);
      st.syncing = false;
      onUpdate({ topbar: true, banner: true, content: true });
    }
    return true;
  }

  async function loadOverview({ forceRefresh = false, useRefreshTool = false } = {}) {
    const st = getState();
    const key = overviewCacheKey(st.range, st.source);

    if (useRefreshTool || forceRefresh) {
      clearCache();
    } else {
      const hit = cache.get(key);
      if (hit) {
        reqSeq += 1;
        st.overview = hit;
        st.initialResultReceived = true;
        st.cancelled = false;
        st.loadingOverview = false;
        st.refreshing = false;
        st.error = null;
        onUpdate({ topbar: true, banner: true, content: true });
        return hit;
      }
    }

    const seq = ++reqSeq;
    st.cancelled = false;
    st.error = null;
    if (useRefreshTool) {
      st.refreshing = true;
      onUpdate({ topbar: true, banner: true });
    } else {
      st.loadingOverview = true;
      onUpdate({ topbar: true, banner: true, content: !st.overview });
    }

    try {
      const toolName = useRefreshTool ? 'refresh_analytics_cache' : 'get_analytics_overview';
      const args = useRefreshTool
        ? { range: st.range, source: st.source }
        : { range: st.range, source: st.source, forceRefresh };

      const data = await callTool(toolName, args);
      if (seq !== reqSeq) return null;
      if (data && data.kpis) {
        st.overview = data;
        st.initialResultReceived = true;
        if (data.stale === true) {
          revalidateInBackground(data.range || st.range, data.source || st.source);
        } else {
          setCached(data);
          st.syncing = false;
        }
        if (useRefreshTool && onToast) {
          const ms = Number.isFinite(Number(data.scanMs)) ? Number(data.scanMs) : 0;
          onToast(`已重扫本地账本（${ms}ms）`);
        }
        return data;
      }
    } catch (err) {
      if (seq !== reqSeq) return null;
      st.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === reqSeq) {
        st.loadingOverview = false;
        st.refreshing = false;
        onUpdate({ topbar: true, banner: true, content: true });
      }
    }
    return null;
  }

  return {
    cache,
    getCached,
    setCached,
    clearCache,
    applyToolResult,
    loadOverview,
    revalidateInBackground,
  };
}

/**
 * Optimistic preferences sync controller with partial patches and strict rollback on failure.
 */
export function createPrefsSyncController({
  callTool,
  getState,
  onPrefsChanged,
  onToast,
  saveCurrencyStorage,
  syncCachePrefs,
} = {}) {
  let reqSeq = 0;
  let hasUserEditedPrefs = false;
  let lastSyncedOverviewRef = null;
  let lastConfirmedPrefs = normalizePrefs(getState?.()?.prefs);

  function applyLocal(nextPrefs) {
    const st = getState();
    st.prefs = { ...nextPrefs };
    if (saveCurrencyStorage) saveCurrencyStorage(nextPrefs.currency);
    if (syncCachePrefs) syncCachePrefs(nextPrefs);
  }

  function syncFromOverview() {
    const st = getState();
    const ov = st?.overview;
    if (!ov || ov === lastSyncedOverviewRef) return false;
    lastSyncedOverviewRef = ov;
    if (hasUserEditedPrefs || st.budgetSaving) return false;
    if (ov.prefs && typeof ov.prefs === 'object') {
      const normalized = normalizePrefs(ov.prefs);
      lastConfirmedPrefs = { ...normalized };
      applyLocal(normalized);
      return true;
    }
    return false;
  }

  async function savePatch(
    patch,
    { isBudget = false, toastMsg = '', errPrefix = '保存偏好失败' } = {}
  ) {
    const st = getState();
    const seq = ++reqSeq;
    hasUserEditedPrefs = true;

    const optimistic = normalizePrefs({ ...st.prefs, ...patch });
    applyLocal(optimistic);
    if (isBudget) {
      st.budgetSaving = true;
    }
    onPrefsChanged?.({ isBudget, phase: 'optimistic' });

    try {
      const saved = await callTool('save_usage_prefs', patch);
      const serverPrefs =
        saved && typeof saved === 'object'
          ? normalizePrefs(saved.prefs || saved)
          : optimistic;
      lastConfirmedPrefs = { ...serverPrefs };
      if (seq === reqSeq) {
        applyLocal(serverPrefs);
        if (isBudget) {
          st.budgetSaving = false;
          st.budgetEditorOpen = false;
        }
        onPrefsChanged?.({ isBudget, phase: 'saved' });
        if (toastMsg && onToast) onToast(toastMsg);
      }
      return { ok: true, prefs: serverPrefs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (seq === reqSeq) {
        applyLocal(lastConfirmedPrefs);
        if (isBudget) {
          st.budgetSaving = false;
        }
        onPrefsChanged?.({ isBudget, phase: 'rollback' });
        if (onToast) onToast(`${errPrefix}：${msg}`);
      }
      return { ok: false, error: msg };
    }
  }

  return {
    syncFromOverview,
    savePatch,
    getConfirmedPrefs: () => ({ ...lastConfirmedPrefs }),
  };
}
