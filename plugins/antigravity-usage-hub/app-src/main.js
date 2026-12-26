import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from './sep1865-client.js';
import {
  buildOverviewMarkdown,
  escapeHtml,
  formatCost,
  formatDateTime,
  formatInt,
  formatMs,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatTps,
  gradeTone,
  MISS_REASON_META,
  missReasonInfo,
  normalizePrefs,
  parseBudgetFormValues,
  RANGE_OPTIONS,
  rangeLabel,
  requestRoleInfo,
  resolveHeatmapActiveDays,
  roleLabel,
  roleTone,
  safeNumber,
  SOURCE_OPTIONS,
  sourceLabel,
} from './format.js';
import {
  computeHeatmapLayout,
  getTip,
  releaseTipIds,
  renderDailyChartSvg,
  renderHeatmapSvg,
  renderHourlyChartSvg,
  renderModelDonutSvg,
  renderSessionTurnChartSvg,
  resetTipStore,
} from './charts.js';
import {
  renderBudgetBarHtml,
  renderInsightsTabHtml,
} from './insights.js';
import {
  createOverviewSyncController,
  createPrefsSyncController,
} from './state-sync.js';

const TABS = [
  { id: 'overview', label: '总览与热力图' },
  { id: 'cache', label: '缓存诊断' },
  { id: 'insights', label: '效能体检' },
  { id: 'models', label: '模型与后台' },
  { id: 'projects', label: '项目归属' },
  { id: 'sessions', label: '会话与逐轮请求' },
];

const MODEL_ROLES = [
  { id: 'all', label: '全部角色' },
  { id: 'main', label: '主模型' },
  { id: 'subagent', label: '子代理' },
  { id: 'background', label: '后台调用' },
];

const SESSION_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'cold-miss', label: '含冷未命中' },
  { id: 'has-subagents', label: '含子代理' },
];

const PAGE_SIZE = 25;

// Safe storage helpers (isolated iframe opaque origin may block localStorage)
function safeStorageGet(key, fallback = null) {
  try {
    const val = window.localStorage?.getItem(key);
    return val === null || val === undefined ? fallback : val;
  } catch {
    return fallback;
  }
}

function safeStorageSet(key, value) {
  try {
    window.localStorage?.setItem(key, String(value));
  } catch {
    // Ignore storage failures in sandboxed iframes
  }
}

const state = {
  connected: false,
  connecting: true,
  toolInputReceived: false,
  initialResultReceived: false,
  userTriggeredOverview: false,
  cancelled: false,
  loadingOverview: false,
  refreshing: false,
  syncing: false,
  error: null,

  range: '30d',
  source: 'all',
  activeTab: safeStorageGet('usage_hub_tab', 'overview'),

  prefs: normalizePrefs({
    currency: safeStorageGet('usage_hub_currency', 'USD'),
  }),
  budgetEditorOpen: false,
  budgetSaving: false,

  overview: null,

  // Tab 3: Models
  modelRoleFilter: 'all',

  // Tab 5: Sessions list
  sessionsQuery: '',
  sessionsFilter: 'all',
  sessionsOffset: 0,
  sessionsLoading: false,
  sessionsLoadedKey: '',
  sessionsData: null,

  // Session drill-down
  selectedSession: null, // { id, source, returnTab }
  detailLoading: false,
  detailData: null,
  detailChartMode: 'hitRate', // 'hitRate' | 'context'
  detailOnlyMiss: false,
  detailReqLimit: 100,

  // Modal
  modal: null, // { title, note, text }
};

if (!TABS.some((t) => t.id === state.activeTab)) {
  state.activeTab = 'overview';
}

let sessionsReqSeq = 0;
let detailReqSeq = 0;
let searchDebounceTimer = null;
let fallbackInitTimer = null;
let overviewResizeObserver = null;
let overviewResizeRaf = 0;
let lastMeasuredHmW = 0;
let lastMeasuredDailyW = 0;
let lastMeasuredHourlyW = 0;

// Stable shell DOM handles (never wipe #app.innerHTML after shell mount)
let shellMounted = false;
let topbarEl = null;
let tabsEl = null;
let bannerEl = null;
let contentEl = null;

const appEl = document.getElementById('app');
const tipEl = document.getElementById('chart-tooltip');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

const app = new App({ name: 'antigravity-usage-hub', version: '1.0.0' }, {});

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function extractStructuredResult(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        const trimmed = block.text.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            return JSON.parse(trimmed);
          } catch {
            // Ignore non-JSON text
          }
        }
      }
    }
  }
  return null;
}

function showToast(message) {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = 'toast-item';
  el.textContent = message;
  toastRoot.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 2400);
}

async function copyTextWithFallback(text, title) {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (copied) {
    showToast('已复制到剪贴板');
    return;
  }

  state.modal = {
    title,
    note: '当前沙箱环境限制直接写入剪贴板，请按 Cmd+C / Ctrl+C 复制下方完整 Markdown 内容：',
    text,
  };
  renderModal();
}

function openExportModal(text, title) {
  state.modal = {
    title,
    note: '可点击「复制内容」或直接在下方文本框全选复制：',
    text,
  };
  renderModal();
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText =
      res.content?.find((c) => c?.type === 'text')?.text || `工具调用失败：${name}`;
    throw new Error(errText);
  }
  return extractStructuredResult(res);
}

function patchCachedOverviewPrefs(nextPrefs) {
  const copy = { ...nextPrefs };
  if (state.overview && typeof state.overview === 'object') {
    state.overview.prefs = copy;
  }
  for (const ov of syncCtrl.cache.values()) {
    if (ov && typeof ov === 'object') {
      ov.prefs = { ...copy };
    }
  }
}

function updateBudgetBarPartial() {
  const host = document.getElementById('budget-bar-host');
  if (!host) return;
  host.innerHTML = renderBudgetBarHtml(state.overview?.insights?.budget, state.prefs, {
    editorOpen: state.budgetEditorOpen,
    saving: state.budgetSaving,
  });
}

function renderAfterCurrencyChange() {
  ensureShell();
  renderTopbar();
  if (state.activeTab === 'sessions' && !state.selectedSession) {
    updateSessionsListBody();
  } else {
    renderContent();
  }
}

const prefsCtrl = createPrefsSyncController({
  callTool,
  getState: () => state,
  onToast: showToast,
  saveCurrencyStorage: (cur) => safeStorageSet('usage_hub_currency', cur),
  syncCachePrefs: patchCachedOverviewPrefs,
  onPrefsChanged: ({ isBudget }) => {
    if (isBudget) {
      updateBudgetBarPartial();
    } else {
      renderAfterCurrencyChange();
    }
  },
});

function setCurrency(nextCurrency) {
  const cur = nextCurrency === 'CNY' ? 'CNY' : 'USD';
  if (state.prefs.currency === cur) return;
  prefsCtrl.savePatch(
    { currency: cur },
    { isBudget: false, errPrefix: '切换币种失败' }
  );
}

const syncCtrl = createOverviewSyncController({
  callTool,
  getState: () => state,
  onToast: showToast,
  onUpdate: ({ topbar, banner, content, silent } = {}) => {
    prefsCtrl.syncFromOverview();
    ensureShell();
    if (topbar) renderTopbar();
    if (banner) renderBanner();
    if (content) {
      if (state.activeTab === 'sessions') {
        if (!state.selectedSession) {
          if (silent) {
            state.sessionsLoadedKey = '';
            loadSessions({ force: true });
          } else if (!document.getElementById('sessions-list-body')) {
            renderContent();
          }
        }
        return;
      }
      renderContent();
    }
  },
});

async function loadOverview(opts = {}) {
  if (fallbackInitTimer) {
    window.clearTimeout(fallbackInitTimer);
    fallbackInitTimer = null;
  }
  return syncCtrl.loadOverview(opts);
}

function currentSessionsKey() {
  return `${state.range}|${state.source}|${state.sessionsFilter}|${state.sessionsQuery}|${state.sessionsOffset}`;
}

async function loadSessions({ force = false } = {}) {
  const key = currentSessionsKey();
  if (!force && state.sessionsLoadedKey === key && state.sessionsData) return;

  const seq = ++sessionsReqSeq;
  state.sessionsLoading = true;
  state.error = null;
  renderBanner();
  updateSessionsListBody();

  try {
    const data = await callTool('list_analytics_sessions', {
      range: state.range,
      source: state.source,
      query: state.sessionsQuery,
      filter: state.sessionsFilter,
      limit: PAGE_SIZE,
      offset: state.sessionsOffset,
    });
    if (seq !== sessionsReqSeq) return;
    state.sessionsData = data || { total: 0, offset: 0, limit: PAGE_SIZE, items: [] };
    state.sessionsLoadedKey = key;
  } catch (err) {
    if (seq !== sessionsReqSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
    renderBanner();
  } finally {
    if (seq === sessionsReqSeq) {
      state.sessionsLoading = false;
      updateSessionsListBody();
    }
  }
}

async function openSessionDetail(conversationId, source, returnTab = state.activeTab) {
  if (!conversationId) return;
  const seq = ++detailReqSeq;
  state.selectedSession = { id: conversationId, source: source || 'desktop', returnTab };
  state.activeTab = 'sessions';
  state.detailLoading = true;
  state.detailData = null;
  state.detailOnlyMiss = false;
  state.detailReqLimit = 100;
  state.error = null;
  ensureShell();
  renderTabs();
  renderBanner();
  renderContent();

  try {
    const data = await callTool('get_session_detail', {
      conversationId,
      source: source || undefined,
    });
    if (seq !== detailReqSeq) return;
    state.detailData = data;
  } catch (err) {
    if (seq !== detailReqSeq) return;
    state.error = err instanceof Error ? err.message : String(err);
    renderBanner();
  } finally {
    if (seq === detailReqSeq) {
      state.detailLoading = false;
      renderContent();
    }
  }
}

function closeSessionDetail() {
  const prevTab = state.selectedSession?.returnTab || 'sessions';
  state.selectedSession = null;
  state.detailData = null;
  state.activeTab = prevTab;
  ensureShell();
  renderTabs();
  renderContent();
  if (prevTab === 'sessions') {
    loadSessions();
  }
}

function setRange(nextRange) {
  if (state.range === nextRange) return;
  state.range = nextRange;
  state.userTriggeredOverview = true;
  state.sessionsOffset = 0;
  state.sessionsLoadedKey = '';
  ensureShell();
  renderTopbar();
  loadOverview();
  if (state.activeTab === 'sessions' && !state.selectedSession) {
    loadSessions({ force: true });
  }
}

function setSource(nextSource) {
  if (state.source === nextSource) return;
  state.source = nextSource;
  state.userTriggeredOverview = true;
  state.sessionsOffset = 0;
  state.sessionsLoadedKey = '';
  ensureShell();
  renderTopbar();
  loadOverview();
  if (state.activeTab === 'sessions' && !state.selectedSession) {
    loadSessions({ force: true });
  }
}

function setTab(tabId) {
  if (state.activeTab === tabId && !state.selectedSession) return;
  state.activeTab = tabId;
  state.selectedSession = null;
  safeStorageSet('usage_hub_tab', tabId);
  ensureShell();
  renderTabs();
  renderContent();
  if (tabId === 'sessions') {
    loadSessions();
  }
}

// ---------- Stable Shell & Partial DOM Helpers ----------

function ensureShell() {
  if (shellMounted || !appEl) return;
  appEl.innerHTML =
    '<div id="hub-topbar"></div><div id="hub-tabs"></div><div id="hub-banner"></div><main id="hub-content"></main>';
  topbarEl = document.getElementById('hub-topbar');
  tabsEl = document.getElementById('hub-tabs');
  bannerEl = document.getElementById('hub-banner');
  contentEl = document.getElementById('hub-content');
  shellMounted = true;
  renderTopbar();
  renderTabs();
  renderBanner();
}

function collectTipIds(rootEl) {
  if (!rootEl) return [];
  const nodes = rootEl.querySelectorAll('[data-tip-id]');
  const ids = [];
  for (let i = 0; i < nodes.length; i += 1) {
    ids.push(nodes[i].getAttribute('data-tip-id'));
  }
  return ids;
}

function disconnectOverviewObservers() {
  if (overviewResizeObserver) {
    overviewResizeObserver.disconnect();
    overviewResizeObserver = null;
  }
  if (overviewResizeRaf) {
    window.cancelAnimationFrame(overviewResizeRaf);
    overviewResizeRaf = 0;
  }
}

function measureInitialWidth(fallback = 720) {
  const base = contentEl?.clientWidth || appEl?.clientWidth || window.innerWidth || fallback;
  return Math.max(260, Math.floor(base - 32));
}

function resolveVisibleHeatmapActiveDays(overview, layout) {
  const fullLen = Array.isArray(overview?.heatmap) ? overview.heatmap.length : 0;
  if (fullLen > 0 && layout.items.length >= fullLen) {
    return resolveHeatmapActiveDays(overview);
  }
  return layout.activeDays;
}

function redrawHeatmapForWidth(widthPx) {
  const ov = state.overview;
  const hmHost = contentEl?.querySelector('.heatmap-host');
  if (!ov || !hmHost || !Array.isArray(ov.heatmap) || ov.heatmap.length === 0) return;

  const w = Math.max(240, Math.floor(widthPx));
  if (Math.abs(w - lastMeasuredHmW) < 4) return;
  lastMeasuredHmW = w;

  hideTooltip();
  releaseTipIds(collectTipIds(hmHost));
  const layout = computeHeatmapLayout(ov.heatmap, w);
  hmHost.innerHTML = renderHeatmapSvg(ov.heatmap, w);

  const titleEl = contentEl.querySelector('.hm-title');
  if (titleEl) {
    titleEl.textContent = `近 ${layout.numCols} 周编码活跃热力图`;
  }
  const activeStatEl = contentEl.querySelector('.hm-active-stat');
  if (activeStatEl) {
    const activeDays = resolveVisibleHeatmapActiveDays(ov, layout);
    activeStatEl.innerHTML = `近 ${layout.numCols} 周活跃 <strong>${formatInt(activeDays)}</strong> 天`;
  }
}

function redrawOverviewChartsForWidth() {
  const ov = state.overview;
  if (!ov || !contentEl) return;

  const dailyHost = contentEl.querySelector('.daily-chart-host');
  if (dailyHost && Array.isArray(ov.daily) && ov.daily.length > 0) {
    const dw = Math.floor(dailyHost.clientWidth || 0);
    if (dw >= 220 && Math.abs(dw - lastMeasuredDailyW) >= 36) {
      lastMeasuredDailyW = dw;
      hideTooltip();
      releaseTipIds(collectTipIds(dailyHost));
      dailyHost.innerHTML = renderDailyChartSvg(ov.daily, dw);
    }
  }

  const hourlyHost = contentEl.querySelector('.hourly-chart-host');
  if (hourlyHost) {
    const hw = Math.floor(hourlyHost.clientWidth || 0);
    if (hw >= 220 && Math.abs(hw - lastMeasuredHourlyW) >= 36) {
      lastMeasuredHourlyW = hw;
      hideTooltip();
      releaseTipIds(collectTipIds(hourlyHost));
      hourlyHost.innerHTML = renderHourlyChartSvg(ov.hourly, hw);
    }
  }
}

function attachOverviewObservers() {
  disconnectOverviewObservers();
  if (typeof window.ResizeObserver !== 'function' || !contentEl) return;
  const hmHost = contentEl.querySelector('.heatmap-host');
  if (!hmHost) return;

  const scheduleMeasure = () => {
    if (overviewResizeRaf) return;
    overviewResizeRaf = window.requestAnimationFrame(() => {
      overviewResizeRaf = 0;
      const curHmHost = contentEl?.querySelector('.heatmap-host');
      if (curHmHost && curHmHost.clientWidth > 0) {
        redrawHeatmapForWidth(curHmHost.clientWidth);
      }
      redrawOverviewChartsForWidth();
    });
  };

  overviewResizeObserver = new window.ResizeObserver(scheduleMeasure);
  overviewResizeObserver.observe(hmHost);

  const dailyHost = contentEl.querySelector('.daily-chart-host');
  const hourlyHost = contentEl.querySelector('.hourly-chart-host');
  if (dailyHost) overviewResizeObserver.observe(dailyHost);
  if (hourlyHost) overviewResizeObserver.observe(hourlyHost);

  // Run one immediate post-paint check so exact container width is locked in
  scheduleMeasure();
}

// ---------- Icons & Rendering ----------

function iconSvg(name) {
  if (name === 'brand') {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.2-8.55"/><path d="M9 15v-3"/><path d="M12 15V9"/><path d="M15 15v-5"/></svg>';
  }
  if (name === 'refresh') {
    return `<svg class="${state.refreshing ? 'spin-icon' : ''}" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;
  }
  if (name === 'export') {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>';
  }
  if (name === 'search') {
    return '<svg class="search-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
  }
  if (name === 'back') {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>';
  }
  if (name === 'copy') {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  }
  return '';
}

function renderTopbar() {
  if (!topbarEl) return;
  const scanMs = state.overview ? safeNumber(state.overview.scanMs, 0) : null;
  const sourceBtns = SOURCE_OPTIONS.map(
    (opt) =>
      `<button type="button" class="seg-btn ${state.source === opt.id ? 'active' : ''}" data-action="source" data-value="${opt.id}">${opt.label}</button>`
  ).join('');
  const rangeBtns = RANGE_OPTIONS.map(
    (opt) =>
      `<button type="button" class="seg-btn ${state.range === opt.id ? 'active' : ''}" data-action="range" data-value="${opt.id}">${opt.label}</button>`
  ).join('');
  const syncBadge = state.syncing
    ? '<span class="sync-pill" aria-live="polite"><span class="sync-dot"></span>同步中…</span>'
    : '';

  topbarEl.innerHTML = `
    <header class="topbar">
      <div class="topbar-row">
        <div class="brand">
          <span class="brand-mark" style="color:var(--good)">${iconSvg('brand')}</span>
          <div>
            <div class="brand-title">用量与缓存驾驶舱</div>
            <div class="brand-sub">纯本地只读账本 · Desktop &amp; CLI</div>
          </div>
        </div>
        <div class="seg-group" role="group" aria-label="数据来源">${sourceBtns}</div>
      </div>

      <div class="topbar-row">
        <div class="seg-group" role="group" aria-label="时间窗口">${rangeBtns}</div>
        <div class="toolbar-controls">
          ${syncBadge}
          <div class="seg-group currency-toggle" role="group" aria-label="币种切换">
            <button type="button" class="seg-btn ${state.prefs.currency === 'USD' ? 'active' : ''}" data-action="currency" data-value="USD" title="美元 (USD) 估算费用">$</button>
            <button type="button" class="seg-btn ${state.prefs.currency === 'CNY' ? 'active' : ''}" data-action="currency" data-value="CNY" title="人民币 (CNY) 估算费用">¥</button>
          </div>
          <button type="button" class="action-btn" data-action="refresh" ${state.refreshing ? 'disabled' : ''}>
            ${iconSvg('refresh')}
            <span>刷新</span>
            ${scanMs !== null ? `<span class="scan-pill num">${scanMs}ms</span>` : ''}
          </button>
          <button type="button" class="action-btn" data-action="export-overview" ${!state.overview ? 'disabled' : ''}>
            ${iconSvg('export')}
            <span>导出简报</span>
          </button>
        </div>
      </div>
    </header>
  `;
}

function renderTabs() {
  if (!tabsEl) return;
  const existing = tabsEl.querySelectorAll('.nav-tab');
  if (existing.length === TABS.length) {
    for (let i = 0; i < existing.length; i += 1) {
      const btn = existing[i];
      const isActive = btn.getAttribute('data-value') === state.activeTab;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    }
    return;
  }
  tabsEl.innerHTML = `
    <nav class="nav-tabs" role="tablist" aria-label="主功能导航">
      ${TABS.map(
        (t) =>
          `<button type="button" role="tab" aria-selected="${state.activeTab === t.id}" class="nav-tab ${state.activeTab === t.id ? 'active' : ''}" data-action="tab" data-value="${t.id}">${t.label}</button>`
      ).join('')}
    </nav>
  `;
}

function renderBanner() {
  if (!bannerEl) return;
  bannerEl.innerHTML = state.error
    ? `<div class="banner-error"><span>加载失败：${escapeHtml(state.error)}</span><button type="button" class="action-btn" data-action="retry">重试</button></div>`
    : '';
}

function renderOverviewSkeleton() {
  return `
    <div class="skel-page" aria-busy="true">
      <div class="kpi-grid">
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
        <div class="kpi-card"><div class="skel-bar skel-w-sm"></div><div class="skel-bar skel-w-md skel-h-xl"></div><div class="skel-bar skel-w-lg"></div></div>
      </div>
      <div class="panel">
        <div class="skel-bar skel-w-md skel-h-md" style="margin-bottom:12px"></div>
        <div class="skel-block skel-h-hm"></div>
      </div>
      <div class="grid-overview-charts">
        <div class="panel"><div class="skel-bar skel-w-sm skel-h-md" style="margin-bottom:10px"></div><div class="skel-block skel-h-chart"></div></div>
        <div class="panel"><div class="skel-bar skel-w-sm skel-h-md" style="margin-bottom:10px"></div><div class="skel-block skel-h-chart"></div></div>
      </div>
    </div>
  `;
}

function renderOverviewTab() {
  const ov = state.overview;
  if (!ov || !ov.kpis) {
    if (state.cancelled) {
      return '<div class="empty-state">已取消本次统计加载。<div style="margin-top:10px"><button type="button" class="action-btn primary" data-action="retry">重新加载</button></div></div>';
    }
    return state.loadingOverview
      ? renderOverviewSkeleton()
      : '<div class="empty-state">暂无本地统计数据</div>';
  }
  const k = ov.kpis;
  const thinkingShare = k.outputTokens > 0 ? k.thinkingTokens / k.outputTokens : 0;
  const grade = k.cacheGrade || '—';
  const estCostText = formatCost(k.estimatedCostUsd, state.prefs);
  const savedCostText = formatCost(k.cacheSavedUsd, state.prefs);
  const noCacheCostUsd = Math.max(0, safeNumber(k.costWithoutCacheUsd, 0));
  const estCostUsd = Math.max(0, safeNumber(k.estimatedCostUsd, 0));
  const noCacheCostText = formatCost(noCacheCostUsd, state.prefs);
  const activeDaysInRange = Math.max(0, safeNumber(k.activeDays, 0));
  const avgDailyCostText = activeDaysInRange > 0 ? formatCost(estCostUsd / activeDaysInRange, state.prefs) : null;
  const paidRatioText = noCacheCostUsd > 0 ? formatPercent(estCostUsd / noCacheCostUsd) : null;
  const costSubParts = [];
  if (avgDailyCostText) costSubParts.push(`日均 ${avgDailyCostText}`);
  if (paidRatioText) costSubParts.push(`实付占比 ${paidRatioText}`);
  const costSubText = costSubParts.length > 0 ? costSubParts.join(' · ') : '按公开 API 单价参考估算';
  const extraTurns = Math.max(0, safeNumber(k.equivalentExtraTurns, 0));

  const initHmW = measureInitialWidth(720);
  lastMeasuredHmW = initHmW;
  const hmLayout = computeHeatmapLayout(ov.heatmap, initHmW);
  const hmWeeks = hmLayout.numCols || Math.max(1, Math.ceil((ov.heatmap?.length || 112) / 7));
  const hmActiveDays = resolveVisibleHeatmapActiveDays(ov, hmLayout);

  const isSplitCharts = (window.innerWidth || initHmW) >= 900;
  const initDailyW = isSplitCharts ? Math.floor(initHmW * 0.56) : initHmW;
  const initHourlyW = isSplitCharts ? Math.floor(initHmW * 0.38) : initHmW;
  lastMeasuredDailyW = initDailyW;
  lastMeasuredHourlyW = initHourlyW;

  return `
    <section class="kpi-grid" aria-label="核心指标">
      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">等效 API 花费</span>
          <span class="badge badge-info num" title="若无 Prompt 缓存的等效原价">${noCacheCostUsd > 0 ? `原价 ${escapeHtml(noCacheCostText)}` : '参考估算'}</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num" style="color:var(--accent)">${escapeHtml(estCostText)}</span>
        </div>
        <div class="kpi-sub num" title="按公开 API 单价参考估算，非订阅实扣">${escapeHtml(costSubText)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">缓存节省</span>
          <span class="badge badge-good num">${formatTokens(k.savedTokens)}</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num" style="color:var(--good)">省 ${escapeHtml(savedCostText)}</span>
        </div>
        <div class="kpi-sub num" title="未命中 ${formatTokens(k.uncachedInput)} · 缓存读 ${formatTokens(k.cacheRead)}">相当于多聊约 ${formatInt(extraTurns)} 轮</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">总消耗 Token</span>
          <span class="badge badge-muted num">${formatInt(k.sessions)} 会话</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num">${formatTokens(k.totalTokens)}</span>
        </div>
        <div class="kpi-sub num">输出 ${formatTokens(k.outputTokens)} · ${formatInt(k.requests)} 次请求</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">Prompt 缓存命中率</span>
          <span class="badge badge-grade badge-${gradeTone(grade)}">${escapeHtml(grade)} 级</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num" style="color:var(--good)">${formatPercent(k.cacheHitRate)}</span>
        </div>
        <div class="kpi-sub num">冷未命中 ${formatInt(k.coldMissCount)} 次 · ${formatInt(k.requests)} 次请求</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">平均首字 &amp; 吞吐</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num">${formatMs(k.avgTtftMs)}</span>
        </div>
        <div class="kpi-sub num">平均速度 ${formatTps(k.avgTps)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span class="kpi-label">思考占比 &amp; 子代理</span>
        </div>
        <div class="kpi-value-row">
          <span class="kpi-value num">${formatPercent(thinkingShare)}</span>
        </div>
        <div class="kpi-sub num">思考 ${formatTokens(k.thinkingTokens)} · 子代理 ${formatPercent(k.subagentShare)}</div>
      </div>
    </section>

    <div id="budget-bar-host">${renderBudgetBarHtml(ov.insights?.budget, state.prefs, { editorOpen: state.budgetEditorOpen, saving: state.budgetSaving })}</div>

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title hm-title">近 ${hmWeeks} 周编码活跃热力图</div>
          <div class="panel-sub">按每日 Token 消耗强度着色，悬停查看单日明细</div>
        </div>
        <div class="heatmap-meta num">
          <span class="heatmap-stat hm-active-stat">近 ${hmWeeks} 周活跃 <strong>${formatInt(hmActiveDays)}</strong> 天</span>
          <span class="heatmap-stat">当前连续 <strong>${formatInt(k.currentStreak)}</strong> 天</span>
          <span class="heatmap-stat">最长连续 <strong>${formatInt(k.longestStreak)}</strong> 天</span>
        </div>
      </div>
      <div class="heatmap-host">${renderHeatmapSvg(ov.heatmap, initHmW)}</div>
      <div class="heatmap-footer">
        <span>统计来源：${escapeHtml(sourceLabel(ov.source))}</span>
        <span class="hm-scale">
          <span>少</span>
          <span class="hm-swatch hm-l0"></span>
          <span class="hm-swatch hm-l1"></span>
          <span class="hm-swatch hm-l2"></span>
          <span class="hm-swatch hm-l3"></span>
          <span class="hm-swatch hm-l4"></span>
          <span>多</span>
        </span>
      </div>
    </section>

    <div class="grid-overview-charts">
      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">每日消耗趋势</div>
            <div class="panel-sub">${escapeHtml(rangeLabel(ov.range))}内每日堆叠 Token 构成</div>
          </div>
          <div class="legend-row">
            <span class="legend-item"><span class="dot-sq" style="background:var(--chart-emerald)"></span>缓存读</span>
            <span class="legend-item"><span class="dot-sq" style="background:var(--chart-blue)"></span>未命中输入</span>
            <span class="legend-item"><span class="dot-sq" style="background:var(--chart-amber)"></span>输出</span>
          </div>
        </div>
        <div class="chart-host daily-chart-host">${renderDailyChartSvg(ov.daily, initDailyW)}</div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">24 小时编码节律</div>
            <div class="panel-sub">按本地小时分布的请求频次</div>
          </div>
        </div>
        <div class="chart-host hourly-chart-host">${renderHourlyChartSvg(ov.hourly, initHourlyW)}</div>
      </section>
    </div>
  `;
}

function renderCacheTab() {
  const ov = state.overview;
  if (!ov || !ov.kpis) {
    return '<div class="empty-state">暂无缓存诊断数据</div>';
  }
  const k = ov.kpis;
  const cacheRead = Math.max(0, safeNumber(k.cacheRead));
  const uncached = Math.max(0, safeNumber(k.uncachedInput));
  const cacheWrite = Math.max(0, safeNumber(k.cacheWrite));
  const denom = Math.max(1, cacheRead + uncached + cacheWrite);

  const pRead = (cacheRead / denom) * 100;
  const pUncached = (uncached / denom) * 100;
  const pWrite = (cacheWrite / denom) * 100;

  const reasonsObj = ov.cacheAudit?.coldMissByReason || {};
  const reasonKeys = Object.keys(MISS_REASON_META);
  const rawTotalMisses = reasonKeys.reduce((acc, key) => acc + safeNumber(reasonsObj[key], 0), 0);
  const totalMisses = Math.max(1, rawTotalMisses);

  const reasonBars = reasonKeys
    .map((key) => {
      const meta = MISS_REASON_META[key];
      const count = safeNumber(reasonsObj[key], 0);
      const pct = rawTotalMisses > 0 ? (count / totalMisses) * 100 : 0;
      return `
        <div class="hbar-item">
          <div class="hbar-top">
            <span class="hbar-name">
              <span class="dot" style="background:${meta.color}"></span>
              <span>${meta.label}</span>
              <span class="hbar-desc">${meta.desc}</span>
            </span>
            <span class="hbar-val num"><strong>${formatInt(count)}</strong> 次 (${pct.toFixed(1)}%)</span>
          </div>
          <div class="hbar-track">
            <div class="hbar-fill" style="width:${pct.toFixed(1)}%;background:${meta.color}"></div>
          </div>
        </div>
      `;
    })
    .join('');

  const tips = Array.isArray(ov.cacheAudit?.tips) ? ov.cacheAudit.tips : [];
  const tipsHtml =
    tips.length > 0
      ? `<div class="tips-list">${tips
          .map(
            (tip, i) => `
          <div class="tip-card">
            <span class="tip-index num">${i + 1}</span>
            <div>${escapeHtml(tip)}</div>
          </div>`
          )
          .join('')}</div>`
      : '<div class="empty-inline">当前缓存表现优异，暂无高优先级优化项</div>';

  const worst = Array.isArray(ov.cacheAudit?.worstSessions) ? ov.cacheAudit.worstSessions.slice(0, 10) : [];
  const worstHtml =
    worst.length > 0
      ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>会话标题</th>
                <th>来源</th>
                <th>项目</th>
                <th class="r">请求</th>
                <th class="r">命中率</th>
                <th class="r">未命中输入</th>
                <th class="r">冷未命中</th>
                <th class="r">最近活跃</th>
              </tr>
            </thead>
            <tbody>
              ${worst
                .map((s) => {
                  const hitPct = formatPercent(s.hitRate);
                  const hitTone = s.hitRate < 0.4 ? 'danger' : s.hitRate < 0.7 ? 'warn' : 'good';
                  return `
                    <tr class="clickable" data-action="open-session" data-id="${escapeHtml(s.id)}" data-source="${escapeHtml(s.source || 'desktop')}">
                      <td><span class="cell-title" title="${escapeHtml(s.title || s.id)}">${escapeHtml(s.title || s.id)}</span></td>
                      <td><span class="badge badge-muted">${escapeHtml(sourceLabel(s.source))}</span></td>
                      <td><span class="cell-sub">${escapeHtml(s.project || '—')}</span></td>
                      <td class="r num">${formatInt(s.requests)}</td>
                      <td class="r num"><span class="badge badge-${hitTone}">${hitPct}</span></td>
                      <td class="r num">${formatTokens(s.uncachedInput)}</td>
                      <td class="r num">${formatInt(s.coldMisses)}</td>
                      <td class="r cell-sub">${formatRelativeTime(s.lastModifiedMs)}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : '<div class="empty-inline">当前范围暂无低命中异常会话</div>';

  return `
    <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">输入缓存构成</div>
            <div class="panel-sub">综合命中率 ${formatPercent(k.cacheHitRate)} · 评级 ${escapeHtml(k.cacheGrade || '—')}${safeNumber(k.costWithoutCacheUsd) > 0 ? ` · 无缓存原价 ${escapeHtml(formatCost(k.costWithoutCacheUsd, state.prefs))}` : ''}</div>
          </div>
          <div class="legend-row" style="gap:6px">
            <span class="badge badge-info num">等效花费 ${escapeHtml(formatCost(k.estimatedCostUsd, state.prefs))}</span>
            <span class="badge badge-${gradeTone(k.cacheGrade)} num">省下 ${escapeHtml(formatCost(k.cacheSavedUsd, state.prefs))} · 多聊约 ${formatInt(k.equivalentExtraTurns)} 轮</span>
          </div>
        </div>
      <div class="seg-bar" role="img" aria-label="缓存读取、未命中输入与缓存写入占比">
        ${cacheRead > 0 ? `<div class="seg-bar-part" style="width:${pRead.toFixed(2)}%;background:var(--chart-emerald)"></div>` : ''}
        ${uncached > 0 ? `<div class="seg-bar-part" style="width:${pUncached.toFixed(2)}%;background:var(--chart-blue)"></div>` : ''}
        ${cacheWrite > 0 ? `<div class="seg-bar-part" style="width:${pWrite.toFixed(2)}%;background:var(--chart-amber)"></div>` : ''}
      </div>
      <div class="seg-metrics">
        <div class="seg-metric-item">
          <div class="seg-metric-label"><span class="dot-sq" style="background:var(--chart-emerald)"></span>缓存读取</div>
          <div class="seg-metric-val num">${formatTokens(cacheRead)} <span class="cell-sub">(${pRead.toFixed(1)}%)</span></div>
        </div>
        <div class="seg-metric-item">
          <div class="seg-metric-label"><span class="dot-sq" style="background:var(--chart-blue)"></span>未命中输入</div>
          <div class="seg-metric-val num">${formatTokens(uncached)} <span class="cell-sub">(${pUncached.toFixed(1)}%)</span></div>
        </div>
        <div class="seg-metric-item">
          <div class="seg-metric-label"><span class="dot-sq" style="background:var(--chart-amber)"></span>缓存写入</div>
          <div class="seg-metric-val num">${formatTokens(cacheWrite)} <span class="cell-sub">(${pWrite.toFixed(1)}%)</span></div>
        </div>
      </div>
    </section>

    <div class="grid-2">
      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">5 类冷未命中根因分布</div>
            <div class="panel-sub">共捕获 ${formatInt(rawTotalMisses)} 次冷未命中事件</div>
          </div>
        </div>
        <div class="hbar-list">${reasonBars}</div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">可行动优化建议</div>
            <div class="panel-sub">基于本机真实会话与未命中特征自动生成</div>
          </div>
        </div>
        ${tipsHtml}
      </section>
    </div>

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">最值得优化的会话 Top 10</div>
          <div class="panel-sub">按高未命中消耗与低命中率排序，点击任意行直达逐轮详情</div>
        </div>
      </div>
      ${worstHtml}
    </section>
  `;
}

function renderModelsBodyParts() {
  const ov = state.overview;
  const allModels = Array.isArray(ov?.models) ? ov.models : [];
  const filtered =
    state.modelRoleFilter === 'all'
      ? allModels
      : allModels.filter((m) => m.role === state.modelRoleFilter);

  const tableHtml =
    filtered.length > 0
      ? `
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>模型名称</th>
                <th>角色</th>
                <th class="r">调用次数</th>
                <th class="r">总输入</th>
                <th class="r">缓存命中</th>
                <th class="r">思考 / 输出</th>
                <th class="r col-hide-narrow">等效费用</th>
                <th class="r">平均首字</th>
                <th class="r">平均 TPS</th>
                <th class="r">重试</th>
              </tr>
            </thead>
            <tbody>
              ${filtered
                .map(
                  (m) => `
                <tr>
                  <td><span class="cell-title" title="${escapeHtml(m.model)}">${escapeHtml(m.model)}</span></td>
                  <td><span class="badge badge-${roleTone(m.role)}">${escapeHtml(roleLabel(m.role))}</span></td>
                  <td class="r num">${formatInt(m.calls)}</td>
                  <td class="r num">${formatTokens(m.inputTokens)}</td>
                  <td class="r num">
                    <span class="mini-bar"><span style="width:${Math.min(100, safeNumber(m.hitRate) * 100).toFixed(0)}%;background:var(--chart-emerald)"></span></span>
                    ${formatPercent(m.hitRate)}
                  </td>
                  <td class="r num">${formatTokens(m.thinkingTokens)} <span class="cell-sub">/</span> ${formatTokens(m.outputTokens)}</td>
                  <td class="r num col-hide-narrow" title="缓存省下 ${escapeHtml(formatCost(m.cacheSavedUsd, state.prefs))}">${escapeHtml(formatCost(m.estimatedCostUsd, state.prefs))}</td>
                  <td class="r num">${formatMs(m.avgTtftMs)}</td>
                  <td class="r num">${formatTps(m.avgTps)}</td>
                  <td class="r num">${safeNumber(m.retries) > 0 ? `<span class="badge badge-warn">${formatInt(m.retries)}</span>` : '0'}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : '<div class="empty-inline">当前角色筛选下暂无模型调用记录</div>';

  return {
    count: filtered.length,
    donutHtml: renderModelDonutSvg(filtered, state.prefs),
    tableHtml,
  };
}

function renderModelsTab() {
  const roleBtns = MODEL_ROLES.map(
    (r) =>
      `<button type="button" class="seg-btn ${state.modelRoleFilter === r.id ? 'active' : ''}" data-action="model-role" data-value="${r.id}">${r.label}</button>`
  ).join('');
  const parts = renderModelsBodyParts();

  return `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">模型用量占比</div>
          <div class="panel-sub">按 Token 消耗权重展示主模型、子代理与后台调用分布</div>
        </div>
        <div class="seg-group" role="group" aria-label="模型角色筛选">${roleBtns}</div>
      </div>
      <div id="models-donut-host">${parts.donutHtml}</div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">模型性能与缓存对比</div>
          <div class="panel-sub" id="models-count-sub">共 ${formatInt(parts.count)} 个模型角色分组</div>
        </div>
      </div>
      <div id="models-table-host">${parts.tableHtml}</div>
    </section>
  `;
}

function updateModelsViewPartial() {
  if (!contentEl) return;
  const donutHost = document.getElementById('models-donut-host');
  const tableHost = document.getElementById('models-table-host');
  const countSub = document.getElementById('models-count-sub');
  if (!donutHost || !tableHost) {
    renderContent();
    return;
  }
  const roleBtns = contentEl.querySelectorAll('[data-action="model-role"]');
  for (let i = 0; i < roleBtns.length; i += 1) {
    roleBtns[i].classList.toggle('active', roleBtns[i].getAttribute('data-value') === state.modelRoleFilter);
  }
  hideTooltip();
  releaseTipIds(collectTipIds(donutHost));
  const parts = renderModelsBodyParts();
  donutHost.innerHTML = parts.donutHtml;
  tableHost.innerHTML = parts.tableHtml;
  if (countSub) countSub.textContent = `共 ${formatInt(parts.count)} 个模型角色分组`;
}

function renderProjectsTab() {
  const projects = Array.isArray(state.overview?.projects) ? state.overview.projects : [];
  if (projects.length === 0) {
    return '<section class="panel"><div class="empty-state">当前范围暂无项目归属统计</div></section>';
  }

  const maxTokens = Math.max(1, ...projects.map((p) => safeNumber(p.totalTokens)));
  const totalTokens = Math.max(1, projects.reduce((s, p) => s + safeNumber(p.totalTokens), 0));

  const topBars = projects
    .slice(0, 12)
    .map((p) => {
      const share = (safeNumber(p.totalTokens) / totalTokens) * 100;
      const barPct = (safeNumber(p.totalTokens) / maxTokens) * 100;
      return `
        <div class="hbar-item">
          <div class="hbar-top">
            <span class="hbar-name" title="${escapeHtml(p.project)}">
              <span>${escapeHtml(p.project || '未归类工作区')}</span>
              <span class="hbar-desc">${formatInt(p.sessions)} 会话 · ${formatInt(p.requests)} 请求</span>
            </span>
            <span class="hbar-val num"><strong>${formatTokens(p.totalTokens)}</strong> (${share.toFixed(1)}%) · ${escapeHtml(formatCost(p.estimatedCostUsd, state.prefs))} · 命中 ${formatPercent(p.hitRate)}</span>
          </div>
          <div class="hbar-track">
            <div class="hbar-fill" style="width:${barPct.toFixed(1)}%;background:var(--chart-blue)"></div>
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">项目 / 工作区 Token 排行</div>
          <div class="panel-sub">Top ${Math.min(12, projects.length)} 活跃工作区消耗占比</div>
        </div>
      </div>
      <div class="hbar-list">${topBars}</div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">全部项目明细</div>
          <div class="panel-sub">共 ${formatInt(projects.length)} 个工作区</div>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>项目 / 工作区</th>
              <th class="r">会话数</th>
              <th class="r">请求数</th>
              <th class="r">总 Token</th>
              <th class="r col-hide-narrow">等效费用</th>
              <th class="r">缓存读取</th>
              <th class="r">未命中输入</th>
              <th class="r">缓存命中率</th>
            </tr>
          </thead>
          <tbody>
            ${projects
              .map(
                (p) => `
              <tr>
                <td><span class="cell-title" title="${escapeHtml(p.project)}">${escapeHtml(p.project || '未归类')}</span></td>
                <td class="r num">${formatInt(p.sessions)}</td>
                <td class="r num">${formatInt(p.requests)}</td>
                <td class="r num"><strong>${formatTokens(p.totalTokens)}</strong></td>
                <td class="r num col-hide-narrow">${escapeHtml(formatCost(p.estimatedCostUsd, state.prefs))}</td>
                <td class="r num">${formatTokens(p.cacheRead)}</td>
                <td class="r num">${formatTokens(p.uncachedInput)}</td>
                <td class="r num">
                  <span class="mini-bar"><span style="width:${Math.min(100, safeNumber(p.hitRate) * 100).toFixed(0)}%;background:var(--chart-emerald)"></span></span>
                  ${formatPercent(p.hitRate)}
                </td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderDetailRequestsHtml(requests) {
  const filteredReqs = state.detailOnlyMiss ? requests.filter((r) => Boolean(r.coldMiss)) : requests;
  const visibleReqs = filteredReqs.slice(0, state.detailReqLimit);
  if (filteredReqs.length === 0) {
    return '<div class="empty-inline">当前筛选下暂无请求明细</div>';
  }
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>#</th>
            <th>来源</th>
            <th>模型</th>
            <th class="r">首字</th>
            <th class="r">TPS</th>
            <th class="r">未命中</th>
            <th class="r">缓存读</th>
            <th class="r">思考/输出</th>
            <th class="r">命中%</th>
            <th>状态标签</th>
          </tr>
        </thead>
        <tbody>
          ${visibleReqs
            .map((r, idx) => {
              const turnNo = safeNumber(r.index, idx + 1);
              const isMiss = Boolean(r.coldMiss);
              const info = isMiss ? missReasonInfo(r.missReason) : null;
              const statusBadge = isMiss
                ? `<span class="badge badge-${info.tone}">${escapeHtml(info.label)}</span>`
                : safeNumber(r.cacheRead) > 0
                  ? '<span class="badge badge-good">缓存命中</span>'
                  : '<span class="badge badge-muted">低输入</span>';
              const roleInfo = requestRoleInfo(r);
              return `
                <tr class="${isMiss ? 'row-miss' : ''}">
                  <td class="num">#${turnNo}</td>
                  <td><span class="badge badge-${roleInfo.tone}">${escapeHtml(roleInfo.label)}</span></td>
                  <td><span class="cell-title" style="max-width:170px" title="${escapeHtml(r.model)}">${escapeHtml(r.model || '—')}</span></td>
                  <td class="r num">${formatMs(r.ttftMs)}</td>
                  <td class="r num">${formatTps(r.tps)}</td>
                  <td class="r num">${formatTokens(r.uncachedInput)}</td>
                  <td class="r num">${formatTokens(r.cacheRead)}</td>
                  <td class="r num">${formatTokens(r.thinkingTokens)}<span class="cell-sub">/</span>${formatTokens(r.outputTokens)}</td>
                  <td class="r num">${formatPercent(r.hitRate)}</td>
                  <td>${statusBadge}${safeNumber(r.retries) > 0 ? ` <span class="badge badge-warn">重试 ${formatInt(r.retries)}</span>` : ''}</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    ${
      filteredReqs.length > visibleReqs.length
        ? `<div class="pager">
            <span class="num">已显示前 ${formatInt(visibleReqs.length)} / ${formatInt(filteredReqs.length)} 条</span>
            <button type="button" class="action-btn" data-action="detail-more-reqs">加载更多 (+100)</button>
          </div>`
        : ''
    }
  `;
}

function updateDetailChartPartial() {
  const host = document.getElementById('detail-turn-chart-host');
  const requests = Array.isArray(state.detailData?.requests) ? state.detailData.requests : [];
  if (!host) {
    renderContent();
    return;
  }
  const btns = contentEl?.querySelectorAll('[data-action="detail-mode"]') || [];
  for (let i = 0; i < btns.length; i += 1) {
    btns[i].classList.toggle('active', btns[i].getAttribute('data-value') === state.detailChartMode);
  }
  hideTooltip();
  releaseTipIds(collectTipIds(host));
  host.innerHTML = renderSessionTurnChartSvg(requests, state.detailChartMode);
}

function updateDetailRequestsPartial() {
  const body = document.getElementById('detail-requests-body');
  const sub = document.getElementById('detail-requests-sub');
  const requests = Array.isArray(state.detailData?.requests) ? state.detailData.requests : [];
  if (!body) {
    renderContent();
    return;
  }
  const btns = contentEl?.querySelectorAll('[data-action="detail-miss-filter"]') || [];
  for (let i = 0; i < btns.length; i += 1) {
    const val = btns[i].getAttribute('data-value');
    btns[i].classList.toggle('active', state.detailOnlyMiss ? val === 'miss' : val === 'all');
  }
  if (sub) {
    sub.textContent = `共 ${formatInt(requests.length)} 条请求记录${state.detailOnlyMiss ? '（已筛选冷未命中）' : ''}`;
  }
  body.innerHTML = renderDetailRequestsHtml(requests);
}

function renderSessionDetailView() {
  if (state.detailLoading) {
    return `
      <div class="detail-header">
        <button type="button" class="action-btn" data-action="back-sessions">${iconSvg('back')}<span>返回</span></button>
      </div>
      <section class="panel">
        <div class="loading-inline"><div class="boot-spinner"></div><span>正在加载会话逐轮请求明细…</span></div>
      </section>
    `;
  }

  const data = state.detailData;
  if (!data || !data.session) {
    return `
      <div class="detail-header">
        <button type="button" class="action-btn" data-action="back-sessions">${iconSvg('back')}<span>返回</span></button>
      </div>
      <section class="panel"><div class="empty-state">未能加载该会话明细</div></section>
    `;
  }

  const s = data.session;
  const subagents = Array.isArray(data.subagents) ? data.subagents : [];
  const requests = Array.isArray(data.requests) ? data.requests : [];
  const canSendMessage = Boolean(app.getHostCapabilities?.()?.message);

  const subagentsSection =
    subagents.length > 0
      ? `
        <section class="panel">
          <div class="panel-head">
            <div class="panel-title-wrap">
              <div class="panel-title">子智能体 / Swarm 成员汇总</div>
              <div class="panel-sub">共 ${formatInt(subagents.length)} 个协作成员</div>
            </div>
          </div>
          <div class="subagent-grid">
            ${subagents
              .map(
                (sa) => `
              <div class="subagent-card">
                <div class="subagent-name" title="${escapeHtml(sa.agentName || sa.title || sa.id)}">${escapeHtml(sa.agentName || sa.title || sa.id)}</div>
                <div class="subagent-stats num">
                  <span>${formatInt(sa.requests)} 轮</span>
                  <span>总计 ${formatTokens(sa.totalTokens)}</span>
                  <span style="color:var(--good)">命中 ${formatPercent(sa.hitRate)}</span>
                </div>
                <div class="subagent-stats num">
                  <span>思考/输出 ${formatTokens(sa.thinkingTokens)}/${formatTokens(sa.outputTokens)}</span>
                  <span>${formatTps(sa.avgTps)}</span>
                </div>
              </div>`
              )
              .join('')}
          </div>
        </section>
      `
      : '';

  return `
    <div class="detail-header">
      <div style="display:flex;align-items:flex-start;gap:10px;min-width:0;flex:1 1 240px">
        <button type="button" class="action-btn" data-action="back-sessions">${iconSvg('back')}<span>返回</span></button>
        <div class="detail-title-group">
          <div class="detail-title">${escapeHtml(s.title || s.id)}</div>
          <div class="detail-meta">
            <span class="badge badge-muted">${escapeHtml(sourceLabel(s.source))}</span>
            ${s.project ? `<span class="badge badge-info">${escapeHtml(s.project)}</span>` : ''}
            <span>最近活跃：${formatDateTime(s.lastModifiedMs)}</span>
          </div>
        </div>
      </div>
      <div class="toolbar-controls">
        ${canSendMessage ? '<button type="button" class="action-btn" data-action="send-session-md"><span>发送到对话</span></button>' : ''}
        <button type="button" class="action-btn primary" data-action="copy-session-md">
          ${iconSvg('copy')}
          <span>复制 Markdown 复盘</span>
        </button>
      </div>
    </div>

    <div class="detail-kpis num">
      <div class="detail-kpi">
        <div class="detail-kpi-label">总请求轮次</div>
        <div class="detail-kpi-val">${formatInt(s.requests || requests.length)}</div>
      </div>
      <div class="detail-kpi">
        <div class="detail-kpi-label">总消耗 Token</div>
        <div class="detail-kpi-val">${formatTokens(s.totalTokens)}</div>
      </div>
      <div class="detail-kpi">
        <div class="detail-kpi-label">等效 API 费用</div>
        <div class="detail-kpi-val">${escapeHtml(formatCost(s.estimatedCostUsd, state.prefs))}</div>
        <div class="cell-sub">缓存省 ${escapeHtml(formatCost(s.cacheSavedUsd, state.prefs))}</div>
      </div>
      <div class="detail-kpi">
        <div class="detail-kpi-label">缓存命中率</div>
        <div class="detail-kpi-val" style="color:var(--good)">${formatPercent(s.hitRate)}</div>
      </div>
      <div class="detail-kpi">
        <div class="detail-kpi-label">冷未命中次数</div>
        <div class="detail-kpi-val" style="color:${safeNumber(s.coldMisses) > 0 ? 'var(--bad)' : 'var(--ink-1)'}">${formatInt(s.coldMisses)}</div>
      </div>
      <div class="detail-kpi">
        <div class="detail-kpi-label">首字 / 吞吐</div>
        <div class="detail-kpi-val">${formatMs(s.avgTtftMs)}</div>
        <div class="cell-sub">${formatTps(s.avgTps)}</div>
      </div>
    </div>

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">逐轮趋势图</div>
          <div class="panel-sub">红点标示冷未命中轮次，悬停查看单轮完整指标</div>
        </div>
        <div class="seg-group" role="group" aria-label="逐轮图表模式">
          <button type="button" class="seg-btn ${state.detailChartMode === 'hitRate' ? 'active' : ''}" data-action="detail-mode" data-value="hitRate">缓存命中率 %</button>
          <button type="button" class="seg-btn ${state.detailChartMode === 'context' ? 'active' : ''}" data-action="detail-mode" data-value="context">上下文增长</button>
        </div>
      </div>
      <div id="detail-turn-chart-host" class="chart-host">${renderSessionTurnChartSvg(requests, state.detailChartMode)}</div>
    </section>

    ${subagentsSection}

    <section class="panel">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">逐轮请求明细</div>
          <div class="panel-sub" id="detail-requests-sub">共 ${formatInt(requests.length)} 条请求记录${state.detailOnlyMiss ? '（已筛选冷未命中）' : ''}</div>
        </div>
        <div class="seg-group" role="group" aria-label="请求筛选">
          <button type="button" class="seg-btn ${!state.detailOnlyMiss ? 'active' : ''}" data-action="detail-miss-filter" data-value="all">全部 (${formatInt(requests.length)})</button>
          <button type="button" class="seg-btn ${state.detailOnlyMiss ? 'active' : ''}" data-action="detail-miss-filter" data-value="miss">仅冷未命中</button>
        </div>
      </div>
      <div id="detail-requests-body">${renderDetailRequestsHtml(requests)}</div>
    </section>
  `;
}

function renderSessionsListBodyHtml() {
  const data = state.sessionsData;
  const items = Array.isArray(data?.items) ? data.items : [];
  const total = safeNumber(data?.total, 0);
  const offset = safeNumber(data?.offset, state.sessionsOffset);
  const startNum = total === 0 ? 0 : offset + 1;
  const endNum = Math.min(total, offset + items.length);

  if (state.sessionsLoading && items.length === 0) {
    return '<div class="loading-inline"><div class="boot-spinner"></div><span>正在检索会话列表…</span></div>';
  }
  if (items.length === 0) {
    return '<div class="empty-state">没有匹配的会话记录，请调整关键词或时间窗口</div>';
  }
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>会话标题</th>
            <th>来源</th>
            <th>项目</th>
            <th class="r">请求</th>
            <th class="r">总 Token</th>
            <th class="r col-hide-narrow">等效费用</th>
            <th class="r">缓存命中</th>
            <th class="r">冷未命中</th>
            <th class="r">子代理</th>
            <th class="r">最近活跃</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((s) => {
              const hitTone = s.hitRate >= 0.8 ? 'good' : s.hitRate >= 0.5 ? 'info' : 'warn';
              return `
                <tr class="clickable" data-action="open-session" data-id="${escapeHtml(s.id)}" data-source="${escapeHtml(s.source || 'desktop')}">
                  <td><span class="cell-title" title="${escapeHtml(s.title || s.id)}">${escapeHtml(s.title || s.id)}</span></td>
                  <td><span class="badge badge-muted">${sourceLabel(s.source)}</span></td>
                  <td><span class="cell-sub">${escapeHtml(s.project || '—')}</span></td>
                  <td class="r num">${formatInt(s.requests)}</td>
                  <td class="r num"><strong>${formatTokens(s.totalTokens)}</strong></td>
                  <td class="r num col-hide-narrow" title="缓存省下 ${escapeHtml(formatCost(s.cacheSavedUsd, state.prefs))}">${escapeHtml(formatCost(s.estimatedCostUsd, state.prefs))}</td>
                  <td class="r num"><span class="badge badge-${hitTone}">${formatPercent(s.hitRate)}</span></td>
                  <td class="r num">${safeNumber(s.coldMisses) > 0 ? `<span class="badge badge-danger">${formatInt(s.coldMisses)}</span>` : '0'}</td>
                  <td class="r num">${safeNumber(s.subagentCount) > 0 ? `<span class="badge badge-purple">+${formatInt(s.subagentCount)}</span>` : '—'}</td>
                  <td class="r cell-sub">${formatRelativeTime(s.lastModifiedMs)}</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="pager">
      <span class="num">显示第 ${startNum}–${endNum} 条，共 ${formatInt(total)} 条</span>
      <div class="pager-btns">
        <button type="button" class="action-btn" data-action="page-prev" ${offset <= 0 || state.sessionsLoading ? 'disabled' : ''}>上一页</button>
        <button type="button" class="action-btn" data-action="page-next" ${offset + PAGE_SIZE >= total || state.sessionsLoading ? 'disabled' : ''}>下一页</button>
      </div>
    </div>
  `;
}

function updateSessionsListBody() {
  if (state.activeTab !== 'sessions' || state.selectedSession) return;
  const listEl = document.getElementById('sessions-list-body');
  if (!listEl) {
    renderContent();
    return;
  }
  const btns = contentEl?.querySelectorAll('[data-action="session-filter"]') || [];
  for (let i = 0; i < btns.length; i += 1) {
    btns[i].classList.toggle('active', btns[i].getAttribute('data-value') === state.sessionsFilter);
  }
  listEl.innerHTML = renderSessionsListBodyHtml();
}

function renderSessionsTab() {
  if (state.selectedSession) {
    return renderSessionDetailView();
  }

  const filterBtns = SESSION_FILTERS.map(
    (f) =>
      `<button type="button" class="seg-btn ${state.sessionsFilter === f.id ? 'active' : ''}" data-action="session-filter" data-value="${f.id}">${f.label}</button>`
  ).join('');

  return `
    <section class="panel">
      <div class="search-bar-row">
        <div class="search-input-wrap">
          ${iconSvg('search')}
          <input id="session-search-input" class="search-input" type="search" placeholder="搜索会话标题、项目名或模型…" value="${escapeHtml(state.sessionsQuery)}" />
        </div>
        <div class="seg-group" role="group" aria-label="会话筛选">${filterBtns}</div>
      </div>
      <div id="sessions-list-body">${renderSessionsListBodyHtml()}</div>
    </section>
  `;
}

function renderInsightsTab() {
  if (!state.overview) {
    return state.loadingOverview
      ? renderOverviewSkeleton()
      : '<div class="empty-state">暂无效能体检数据</div>';
  }
  return renderInsightsTabHtml(state.overview.insights);
}

function renderActiveTabContent() {
  if (state.activeTab === 'overview') return renderOverviewTab();
  if (state.activeTab === 'cache') return renderCacheTab();
  if (state.activeTab === 'insights') return renderInsightsTab();
  if (state.activeTab === 'models') return renderModelsTab();
  if (state.activeTab === 'projects') return renderProjectsTab();
  if (state.activeTab === 'sessions') return renderSessionsTab();
  return renderOverviewTab();
}

function renderModal() {
  if (!modalRoot) return;
  if (!state.modal) {
    modalRoot.innerHTML = '';
    return;
  }
  const { title, note, text } = state.modal;
  modalRoot.innerHTML = `
    <div class="modal-backdrop" data-action="close-modal">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
        <div class="modal-head">
          <div class="modal-title">${escapeHtml(title)}</div>
          <button type="button" class="action-btn" data-action="close-modal">关闭</button>
        </div>
        <div class="modal-note">${escapeHtml(note)}</div>
        <textarea id="modal-md-textarea" class="modal-textarea" readonly>${escapeHtml(text)}</textarea>
        <div class="modal-foot">
          <button type="button" class="action-btn" data-action="select-modal-text">全选文本</button>
          <button type="button" class="action-btn primary" data-action="copy-modal-text">${iconSvg('copy')}<span>复制内容</span></button>
        </div>
      </div>
    </div>
  `;
}

function renderContent() {
  ensureShell();
  if (!contentEl) return;
  hideTooltip();
  disconnectOverviewObservers();
  resetTipStore();
  contentEl.innerHTML = renderActiveTabContent();
  if (state.activeTab === 'overview' && state.overview?.kpis) {
    attachOverviewObservers();
  }
}

// ---------- Event Delegation & Floating Tooltip (zero JSON.parse) ----------

let activeTipId = null;

function hideTooltip() {
  if (!tipEl || tipEl.hidden) return;
  tipEl.hidden = true;
  activeTipId = null;
}

function showTooltipById(idStr, clientX, clientY) {
  if (!tipEl) return;
  const data = getTip(idStr);
  if (!data) {
    hideTooltip();
    return;
  }
  if (activeTipId !== idStr || tipEl.hidden) {
    activeTipId = idStr;
    const rowsHtml = (data.rows || [])
      .map(
        ([k, v]) =>
          `<div class="floating-tip-row"><span class="floating-tip-k">${escapeHtml(k)}</span><span class="floating-tip-v">${escapeHtml(v)}</span></div>`
      )
      .join('');
    tipEl.innerHTML = `<div class="floating-tip-title">${escapeHtml(data.title || '')}</div>${rowsHtml}`;
    tipEl.hidden = false;
  }

  const pad = 12;
  const vw = window.innerWidth || 400;
  const vh = window.innerHeight || 600;
  const rect = tipEl.getBoundingClientRect();
  let left = clientX + 12;
  let top = clientY + 12;
  if (left + rect.width + pad > vw) {
    left = Math.max(pad, clientX - rect.width - 12);
  }
  if (top + rect.height + pad > vh) {
    top = Math.max(pad, clientY - rect.height - 12);
  }
  tipEl.style.left = `${Math.round(left)}px`;
  tipEl.style.top = `${Math.round(top)}px`;
}

document.addEventListener('pointermove', (e) => {
  const target = e.target?.closest?.('[data-tip-id]');
  if (!target) {
    hideTooltip();
    return;
  }
  showTooltipById(target.getAttribute('data-tip-id'), e.clientX, e.clientY);
});

document.addEventListener('pointerdown', () => hideTooltip());
window.addEventListener('scroll', hideTooltip, { passive: true });

appEl?.addEventListener('click', (e) => {
  const el = e.target?.closest?.('[data-action]');
  if (!el) return;
  const action = el.getAttribute('data-action');
  const value = el.getAttribute('data-value');

  if (action === 'range' && value) {
    setRange(value);
  } else if (action === 'source' && value) {
    setSource(value);
  } else if (action === 'currency' && value) {
    setCurrency(value);
  } else if (action === 'tab' && value) {
    setTab(value);
  } else if (action === 'toggle-budget-editor') {
    state.budgetEditorOpen = !state.budgetEditorOpen;
    updateBudgetBarPartial();
  } else if (action === 'save-budget') {
    const costInput = document.getElementById('budget-daily-cost');
    const dailyTokInput = document.getElementById('budget-daily-tokens');
    const fiveHourTokInput = document.getElementById('budget-5h-tokens');
    const parsed = parseBudgetFormValues(
      {
        costRaw: costInput?.value ?? '',
        costBadInput: Boolean(costInput?.validity?.badInput),
        dailyTokensRaw: dailyTokInput?.value ?? '',
        dailyTokensBadInput: Boolean(dailyTokInput?.validity?.badInput),
        fiveHourTokensRaw: fiveHourTokInput?.value ?? '',
        fiveHourTokensBadInput: Boolean(fiveHourTokInput?.validity?.badInput),
      },
      state.prefs
    );
    if (!parsed.ok) {
      showToast(parsed.error);
      return;
    }
    prefsCtrl.savePatch(parsed.patch, {
      isBudget: true,
      toastMsg: '已保存软预算设置',
      errPrefix: '保存预算失败',
    });
  } else if (action === 'clear-budget') {
    prefsCtrl.savePatch(
      {
        dailyBudgetUsd: 0,
        dailyBudgetTokens: 0,
        fiveHourBudgetTokens: 0,
      },
      { isBudget: true, toastMsg: '已清空软预算提醒', errPrefix: '清空预算失败' }
    );
  } else if (action === 'refresh') {
    state.userTriggeredOverview = true;
    state.sessionsLoadedKey = '';
    loadOverview({ useRefreshTool: true });
    if (state.activeTab === 'sessions' && !state.selectedSession) {
      loadSessions({ force: true });
    }
  } else if (action === 'retry') {
    state.userTriggeredOverview = true;
    state.cancelled = false;
    if (state.selectedSession) {
      openSessionDetail(state.selectedSession.id, state.selectedSession.source, state.selectedSession.returnTab);
    } else if (state.activeTab === 'sessions') {
      loadSessions({ force: true });
    } else {
      loadOverview({ forceRefresh: false });
    }
  } else if (action === 'export-overview') {
    const md = buildOverviewMarkdown(state.overview, state.prefs);
    openExportModal(md, '导出 Markdown 统计简报');
  } else if (action === 'model-role' && value) {
    state.modelRoleFilter = value;
    updateModelsViewPartial();
  } else if (action === 'session-filter' && value) {
    state.sessionsFilter = value;
    state.sessionsOffset = 0;
    loadSessions({ force: true });
  } else if (action === 'page-prev') {
    state.sessionsOffset = Math.max(0, state.sessionsOffset - PAGE_SIZE);
    loadSessions({ force: true });
  } else if (action === 'page-next') {
    state.sessionsOffset += PAGE_SIZE;
    loadSessions({ force: true });
  } else if (action === 'open-session') {
    const id = el.getAttribute('data-id');
    const src = el.getAttribute('data-source');
    openSessionDetail(id, src, state.activeTab);
  } else if (action === 'back-sessions') {
    closeSessionDetail();
  } else if (action === 'detail-mode' && value) {
    state.detailChartMode = value;
    updateDetailChartPartial();
  } else if (action === 'detail-miss-filter' && value) {
    state.detailOnlyMiss = value === 'miss';
    state.detailReqLimit = 100;
    updateDetailRequestsPartial();
  } else if (action === 'detail-more-reqs') {
    state.detailReqLimit += 100;
    updateDetailRequestsPartial();
  } else if (action === 'copy-session-md') {
    const md = state.detailData?.markdown || '# 会话复盘\n\n暂无内容';
    copyTextWithFallback(md, '会话 Markdown 复盘报告');
  } else if (action === 'send-session-md') {
    const md = state.detailData?.markdown || '';
    if (md && app.getHostCapabilities?.()?.message) {
      app
        .sendMessage({
          role: 'user',
          content: [{ type: 'text', text: `请帮我分析这份会话的缓存命中率与性能瓶颈：\n\n${md}` }],
        })
        .then((res) => {
          if (res?.isError) {
            showToast('宿主拒绝发送，可改用复制 Markdown');
          } else {
            showToast('已发送到当前对话');
          }
        })
        .catch(() => showToast('发送失败，可改用复制 Markdown'));
    }
  }
});

appEl?.addEventListener('submit', (e) => {
  if (e.target?.getAttribute?.('data-action') !== 'budget-form') return;
  e.preventDefault();
  const saveBtn = e.target.querySelector('[data-action="save-budget"]');
  if (saveBtn) saveBtn.click();
});

appEl?.addEventListener('input', (e) => {
  if (e.target?.id !== 'session-search-input') return;
  state.sessionsQuery = e.target.value || '';
  state.sessionsOffset = 0;
  if (searchDebounceTimer) window.clearTimeout(searchDebounceTimer);
  searchDebounceTimer = window.setTimeout(() => {
    loadSessions({ force: true });
  }, 240);
});

modalRoot?.addEventListener('click', (e) => {
  const el = e.target?.closest?.('[data-action]');
  if (!el) return;
  const action = el.getAttribute('data-action');
  if (action === 'close-modal') {
    if (e.target === el || el.tagName === 'BUTTON') {
      state.modal = null;
      renderModal();
    }
  } else if (action === 'select-modal-text') {
    const ta = document.getElementById('modal-md-textarea');
    if (ta) {
      ta.focus();
      ta.select();
    }
  } else if (action === 'copy-modal-text') {
    const text = state.modal?.text || '';
    const ta = document.getElementById('modal-md-textarea');
    if (ta) {
      ta.focus();
      ta.select();
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(() => showToast('已复制到剪贴板'))
        .catch(() => {
          try {
            document.execCommand('copy');
            showToast('已复制到剪贴板');
          } catch {
            showToast('请按 Cmd+C / Ctrl+C 复制选中内容');
          }
        });
    } else {
      try {
        document.execCommand('copy');
        showToast('已复制到剪贴板');
      } catch {
        showToast('请按 Cmd+C / Ctrl+C 复制选中内容');
      }
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.modal) {
    state.modal = null;
    renderModal();
  }
});

// ---------- SEP-1865 MCP App Lifecycle ----------
// Register all handlers BEFORE app.connect() so no initial notification is missed!

app.ontoolinput = ({ arguments: args } = {}) => {
  state.toolInputReceived = true;
  state.cancelled = false;
  if (fallbackInitTimer) {
    window.clearTimeout(fallbackInitTimer);
    fallbackInitTimer = null;
  }
  if (args && typeof args === 'object') {
    if (typeof args.range === 'string') state.range = args.range;
    if (typeof args.source === 'string') state.source = args.source;
  }
  if (!state.overview) {
    state.loadingOverview = true;
    ensureShell();
    renderTopbar();
    renderContent();
  }
};

app.ontoolresult = (result) => {
  const data = extractStructuredResult(result);
  if (data && data.kpis) {
    if (fallbackInitTimer) {
      window.clearTimeout(fallbackInitTimer);
      fallbackInitTimer = null;
    }
    const applied = syncCtrl.applyToolResult(data);
    if (applied && state.activeTab === 'sessions') {
      loadSessions();
    }
  }
};

app.ontoolcancelled = () => {
  if (fallbackInitTimer) {
    window.clearTimeout(fallbackInitTimer);
    fallbackInitTimer = null;
  }
  state.cancelled = true;
  state.loadingOverview = false;
  state.refreshing = false;
  state.syncing = false;
  ensureShell();
  renderTopbar();
  renderContent();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function bootstrap() {
  try {
    await app.connect();
    state.connected = true;
    state.connecting = false;
    applyHostContext(app.getHostContext());

    // Fast 80ms fallback if host did not deliver tool-input, tool-result, or cancellation
    if (!state.initialResultReceived && !state.toolInputReceived && !state.cancelled) {
      fallbackInitTimer = window.setTimeout(() => {
        fallbackInitTimer = null;
        if (
          !state.initialResultReceived &&
          !state.toolInputReceived &&
          !state.cancelled &&
          !state.loadingOverview
        ) {
          loadOverview().finally(() => {
            if (state.activeTab === 'sessions' && !state.selectedSession && !state.sessionsLoadedKey) {
              loadSessions();
            }
          });
        }
      }, 80);
    }
  } catch (err) {
    state.connecting = false;
    state.error = `未能连接到 Antigravity MCP App 宿主：${err instanceof Error ? err.message : String(err)}`;
    ensureShell();
    renderBanner();
    renderContent();
  }
}

bootstrap();
