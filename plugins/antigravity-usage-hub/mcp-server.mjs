#!/usr/bin/env node
import { realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const APP_RESOURCE_URI = 'ui://usage-hub/app.html';
export const APP_RESOURCE_MIME = 'text/html;profile=mcp-app';
export const SERVER_NAME = 'antigravity-usage-hub';
export const SERVER_VERSION = '1.0.0';
export const IDLE_EVICT_MS = 5 * 60_000;
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_DASHBOARD_RESULT_BYTES = 900 * 1024;
const FALLBACK_USAGE_PREFS = Object.freeze({
  currency: 'USD',
  usdToCny: 7.2,
  dailyBudgetTokens: 0,
  dailyBudgetUsd: 0,
  fiveHourBudgetTokens: 0,
});

function realpathAncestry(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const phys = realpathSync(cur);
      return tail.length ? join(phys, ...tail.reverse()) : phys;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1));
      cur = parent;
    }
  }
}

function isPathWithinDir(targetPath, rootDir) {
  const normTarget = resolve(targetPath);
  const normRoot = resolve(rootDir);
  if (normTarget === normRoot || normTarget.startsWith(`${normRoot}${sep}`)) {
    return true;
  }
  const physTarget = realpathAncestry(normTarget);
  const physRoot = realpathAncestry(normRoot);
  return physTarget === physRoot || physTarget.startsWith(`${physRoot}${sep}`);
}

export function resolveEffectiveCacheDir(dataDir, explicitCacheDir = null, homeDir = homedir()) {
  if (typeof explicitCacheDir === 'string' && explicitCacheDir.trim()) {
    return explicitCacheDir.trim();
  }
  if (!dataDir || typeof dataDir !== 'string') return dataDir;
  const desktopPluginDataRoot = resolve(homeDir, '.gemini', 'antigravity', 'plugin_data');
  const cliPluginDataRoot = resolve(homeDir, '.gemini', 'antigravity-cli', 'plugin_data');
  if (
    isPathWithinDir(dataDir, desktopPluginDataRoot) ||
    isPathWithinDir(dataDir, cliPluginDataRoot)
  ) {
    return join(desktopPluginDataRoot, 'antigravity-usage-hub');
  }
  return dataDir;
}

function truncateStr(value, maxLen = 120) {
  if (typeof value !== 'string' || value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1)}…`;
}

function enforceDashboardBudget(result, maxBytes = MAX_DASHBOARD_RESULT_BYTES) {
  const byteSize = obj => Buffer.byteLength(JSON.stringify(obj), 'utf8');
  if (byteSize(result) <= maxBytes) return result;

  const trimmed = structuredClone(result);
  const sc = trimmed.structuredContent;
  if (!sc || typeof sc !== 'object') return trimmed;

  // Stage 1: cap long strings in worstSessions / models / projects
  if (Array.isArray(sc.cacheAudit?.worstSessions)) {
    for (const item of sc.cacheAudit.worstSessions) {
      item.title = truncateStr(item.title, 120);
      item.project = truncateStr(item.project, 80);
    }
  }
  if (Array.isArray(sc.models)) {
    for (const m of sc.models) m.model = truncateStr(m.model, 100);
  }
  if (Array.isArray(sc.projects)) {
    for (const p of sc.projects) p.project = truncateStr(p.project, 80);
  }
  if (Array.isArray(sc.cacheAudit?.tips)) {
    sc.cacheAudit.tips = sc.cacheAudit.tips.slice(0, 6).map(tip => truncateStr(tip, 240));
  }
  if (Array.isArray(sc.insights?.retryLoops?.sessions)) {
    for (const s of sc.insights.retryLoops.sessions) {
      s.title = truncateStr(s.title, 100);
      s.tool = truncateStr(s.tool, 60);
    }
  }
  if (Array.isArray(sc.insights?.timing?.slowestTools)) {
    for (const t of sc.insights.timing.slowestTools) {
      t.tool = truncateStr(t.tool, 60);
    }
  }

  let truncated = false;
  if (byteSize(trimmed) > maxBytes) {
    // Stage 2: cap daily / models / projects / worstSessions / insights lists
    if (Array.isArray(sc.daily) && sc.daily.length > 90) {
      sc.daily = sc.daily.slice(-90);
      truncated = true;
    }
    if (Array.isArray(sc.models) && sc.models.length > 30) {
      sc.models = sc.models.slice(0, 30);
      truncated = true;
    }
    if (Array.isArray(sc.projects) && sc.projects.length > 20) {
      sc.projects = sc.projects.slice(0, 20);
      truncated = true;
    }
    if (Array.isArray(sc.cacheAudit?.worstSessions) && sc.cacheAudit.worstSessions.length > 5) {
      sc.cacheAudit.worstSessions = sc.cacheAudit.worstSessions.slice(0, 5);
      truncated = true;
    }
    if (Array.isArray(sc.insights?.retryLoops?.sessions) && sc.insights.retryLoops.sessions.length > 5) {
      sc.insights.retryLoops.sessions = sc.insights.retryLoops.sessions.slice(0, 5);
      truncated = true;
    }
    if (Array.isArray(sc.insights?.thinkingRoi?.byModel) && sc.insights.thinkingRoi.byModel.length > 10) {
      sc.insights.thinkingRoi.byModel = sc.insights.thinkingRoi.byModel.slice(0, 10);
      truncated = true;
    }
  }

  if (byteSize(trimmed) > maxBytes) {
    // Stage 3: aggressive cap to guarantee < 1 MiB host trajectory ceiling
    if (Array.isArray(sc.daily) && sc.daily.length > 30) {
      sc.daily = sc.daily.slice(-30);
      truncated = true;
    }
    if (Array.isArray(sc.models) && sc.models.length > 15) {
      sc.models = sc.models.slice(0, 15);
      truncated = true;
    }
    if (Array.isArray(sc.projects) && sc.projects.length > 10) {
      sc.projects = sc.projects.slice(0, 10);
      truncated = true;
    }
    if (Array.isArray(sc.insights?.timing?.slowestTools) && sc.insights.timing.slowestTools.length > 5) {
      sc.insights.timing.slowestTools = sc.insights.timing.slowestTools.slice(0, 5);
      truncated = true;
    }
  }

  if (truncated && Array.isArray(trimmed.content) && trimmed.content[0]?.type === 'text') {
    trimmed.content[0].text += '\n（注：为满足 MCP App 1 MiB 载荷上限，部分明细数组已按最新/高占比裁剪。）';
  }
  return trimmed;
}

async function loadAnalyticsLedgerModule() {
  const candidates = [
    join(__dirname, 'lib', 'analytics-ledger.mjs'),
    resolve(__dirname, '..', '..', 'runtime', 'analytics-ledger.mjs'),
  ];
  let lastError;
  for (const candidate of candidates) {
    try {
      return await import(pathToFileURL(candidate).href);
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Unable to load analytics-ledger.mjs: ${lastError?.message || lastError}`);
}

export function parseCliArgs(argv = process.argv.slice(2), env = process.env, homeDir = homedir()) {
  const opts = {
    dataDir: env.USAGE_HUB_DATA_DIR || null,
    cacheDir: env.USAGE_HUB_CACHE_DIR || null,
    desktopDir: env.USAGE_HUB_DESKTOP_DIR || null,
    cliDir: env.USAGE_HUB_CLI_DIR || null,
    appHtmlPath: env.USAGE_HUB_APP_HTML || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) opts.dataDir = arg.slice('--data_dir='.length);
    else if (arg === '--data_dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (arg.startsWith('--cache_dir=')) opts.cacheDir = arg.slice('--cache_dir='.length);
    else if (arg === '--cache_dir' && argv[i + 1]) opts.cacheDir = argv[++i];
    else if (arg.startsWith('--desktop_dir=')) opts.desktopDir = arg.slice('--desktop_dir='.length);
    else if (arg === '--desktop_dir' && argv[i + 1]) opts.desktopDir = argv[++i];
    else if (arg.startsWith('--cli_dir=')) opts.cliDir = arg.slice('--cli_dir='.length);
    else if (arg === '--cli_dir' && argv[i + 1]) opts.cliDir = argv[++i];
    else if (arg.startsWith('--app_html=')) opts.appHtmlPath = arg.slice('--app_html='.length);
    else if (arg === '--app_html' && argv[i + 1]) opts.appHtmlPath = argv[++i];
  }
  if (!opts.dataDir) {
    opts.dataDir = join(homeDir, '.gemini', 'config', 'plugins', 'antigravity-usage-hub', 'data');
  }
  opts.cacheDir = resolveEffectiveCacheDir(opts.dataDir, opts.cacheDir, homeDir);
  if (!opts.desktopDir) {
    opts.desktopDir = join(homeDir, '.gemini', 'antigravity');
  }
  if (!opts.cliDir) {
    opts.cliDir = join(homeDir, '.gemini', 'antigravity-cli');
  }
  if (!opts.appHtmlPath) {
    opts.appHtmlPath = join(__dirname, 'dist', 'app.html');
  }
  return opts;
}

function formatTokensCompact(n) {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatMoney(usd, prefs = FALLBACK_USAGE_PREFS) {
  const safeUsd = Number.isFinite(usd) ? usd : 0;
  if (prefs?.currency === 'CNY') {
    const rate = Number.isFinite(prefs.usdToCny) && prefs.usdToCny > 0 ? prefs.usdToCny : 7.2;
    return `¥${(safeUsd * rate).toFixed(2)}`;
  }
  return `$${safeUsd.toFixed(2)}`;
}

function formatOverviewSummary(overview) {
  const k = overview.kpis;
  const prefs = overview.prefs || FALLBACK_USAGE_PREFS;
  const rangeLabels = {
    today: '今天',
    '7d': '最近 7 天',
    '14d': '最近 14 天',
    '30d': '最近 30 天',
    '90d': '最近 90 天',
    all: '全部历史',
  };
  const sourceLabels = { all: 'Desktop + CLI', desktop: 'Desktop', cli: 'CLI' };
  const topModel = overview.models?.[0]?.model || '无';
  const costLine = Number.isFinite(k.estimatedCostUsd)
    ? `，等效费用 ${formatMoney(k.estimatedCostUsd, prefs)}（缓存省下 ${formatMoney(k.cacheSavedUsd, prefs)} / 相当于多聊约 ${k.equivalentExtraTurns || 0} 轮）`
    : '';
  return [
    `Antigravity 本地用量与缓存概览（${rangeLabels[overview.range] || overview.range} · ${sourceLabels[overview.source] || overview.source}，扫描耗时 ${overview.scanMs}ms）`,
    `- 会话 ${k.sessions} 个 / 请求 ${k.requests} 次 / 总消耗 ${formatTokensCompact(k.totalTokens)} Token（输出 ${formatTokensCompact(k.outputTokens)}，思考 ${formatTokensCompact(k.thinkingTokens)}）${costLine}`,
    `- Prompt 缓存命中率 ${(k.cacheHitRate * 100).toFixed(1)}%（${k.cacheGrade} 级），缓存节省 ${formatTokensCompact(k.savedTokens)} 输入 Token，冷未命中 ${k.coldMissCount} 次`,
    `- 性能均值：首字 ${k.avgTtftMs}ms / 吞吐 ${k.avgTps} tok/s；子代理占比 ${(k.subagentShare * 100).toFixed(1)}%；主力模型：${topModel}`,
    `- 活跃天数 ${k.activeDays} 天（当前连续 ${k.currentStreak} 天，最长连续 ${k.longestStreak} 天）`,
  ].join('\n');
}

export const TOOL_DEFINITIONS = [
  {
    name: 'open_usage_dashboard',
    title: '用量与缓存驾驶舱',
    description: '打开 Antigravity 本地历史用量、后台模型与 Prompt 缓存深度分析驾驶舱（纯本地只读，零外联）。所有参数可选，空参数默认展示最近 30 天全量概览。',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['today', '7d', '14d', '30d', '90d', 'all'],
          description: '统计时间窗口，默认 30d',
        },
        source: {
          type: 'string',
          enum: ['all', 'desktop', 'cli'],
          description: '数据来源筛选，默认 all',
        },
        forceRefresh: {
          type: 'boolean',
          description: '是否跳过磁盘增量缓存强制全量重扫',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '用量与缓存驾驶舱', hideFloatingComposer: true },
          { type: 'global', title: '用量与缓存大盘' },
        ],
      },
    },
  },
  {
    name: 'get_analytics_overview',
    title: '获取用量与缓存概览',
    description: '按时间窗口与来源获取本地用量 KPI、每日趋势、52 周热力图、24 小时节律、缓存诊断、模型与项目排行（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '14d', '30d', '90d', 'all'] },
        source: { type: 'string', enum: ['all', 'desktop', 'cli'] },
        forceRefresh: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'list_analytics_sessions',
    title: '分页查询会话列表',
    description: '按时间窗口、来源、搜索词与筛选条件分页获取会话汇总列表（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '14d', '30d', '90d', 'all'] },
        source: { type: 'string', enum: ['all', 'desktop', 'cli'] },
        query: { type: 'string' },
        filter: { type: 'string', enum: ['all', 'cold-miss', 'has-subagents'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'get_session_detail',
    title: '获取会话逐轮明细',
    description: '按 conversationId 下钻查看会话概览、子代理汇总、逐轮请求明细及 Markdown 复盘报告（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        source: { type: 'string', enum: ['all', 'desktop', 'cli'] },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'refresh_analytics_cache',
    title: '强制刷新本地统计缓存',
    description: '忽略磁盘增量缓存并强制全量重扫本地数据库，返回最新概览（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: ['today', '7d', '14d', '30d', '90d', 'all'] },
        source: { type: 'string', enum: ['all', 'desktop', 'cli'] },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'get_usage_prefs',
    title: '读取币种与软预算偏好',
    description: '读取用户本地保存的币种（USD/CNY）、汇率与每日/5小时软预算偏好（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'save_usage_prefs',
    title: '保存币种与软预算偏好',
    description: '校验并持久化保存用户的币种（USD/CNY）、汇率与每日/5小时软预算偏好（仅 UI App 调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        currency: { type: 'string', enum: ['USD', 'CNY'] },
        usdToCny: { type: 'number', minimum: 0.01, maximum: 1000 },
        dailyBudgetTokens: { type: 'number', minimum: 0 },
        dailyBudgetUsd: { type: 'number', minimum: 0 },
        fiveHourBudgetTokens: { type: 'number', minimum: 0 },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

export const RESOURCE_DEFINITIONS = [
  {
    uri: APP_RESOURCE_URI,
    name: 'Antigravity 用量与缓存驾驶舱',
    description: '本地历史用量、后台模型与 Prompt 缓存深度分析交互式 MCP App',
    mimeType: APP_RESOURCE_MIME,
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

export function createMcpServer({
  ledger,
  appHtmlPath,
  serverName = SERVER_NAME,
  serverVersion = SERVER_VERSION,
  maxDashboardBytes = MAX_DASHBOARD_RESULT_BYTES,
  idleEvictMs = IDLE_EVICT_MS,
} = {}) {
  if (!ledger) throw new Error('createMcpServer requires a ledger instance');

  const hasExplicitAppHtmlPath = typeof appHtmlPath === 'string' && appHtmlPath.length > 0;
  function resolveAppHtmlPath() {
    if (hasExplicitAppHtmlPath) return appHtmlPath;
    return process.env.USAGE_HUB_APP_HTML || join(__dirname, 'dist', 'app.html');
  }

  let htmlCache = null; // { path, ino, mtimeMs, mtimeNs, size, text }
  let inFlightHtmlRead = null; // { key, promise }
  let warmUpScheduled = false;
  let idleTimer = null;

  function evictIdleMemory() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    htmlCache = null;
    ledger.evictIdleMemory?.();
  }

  function scheduleIdleEviction() {
    if (!(idleEvictMs > 0)) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      htmlCache = null;
    }, idleEvictMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function getMemoryStats() {
    return {
      hasHtmlCache: htmlCache !== null,
      ledger: ledger.getMemoryStats?.() ?? null,
    };
  }

  async function readAppHtmlCached() {
    scheduleIdleEviction();
    const htmlPath = resolveAppHtmlPath();
    const st = statSync(htmlPath, { bigint: true });
    const mtimeMs = Number(st.mtimeNs / 1000000n);
    if (
      htmlCache &&
      htmlCache.path === htmlPath &&
      htmlCache.ino === st.ino &&
      htmlCache.size === st.size &&
      htmlCache.mtimeNs === st.mtimeNs &&
      htmlCache.mtimeMs === mtimeMs
    ) {
      return htmlCache.text;
    }
    const readKey = `${htmlPath}|${st.ino}|${st.size}|${st.mtimeNs}`;
    if (inFlightHtmlRead && inFlightHtmlRead.key === readKey) {
      return inFlightHtmlRead.promise;
    }
    const promise = readFile(htmlPath, 'utf8').then(text => {
      htmlCache = {
        path: htmlPath,
        ino: st.ino,
        mtimeMs,
        mtimeNs: st.mtimeNs,
        size: st.size,
        text,
      };
      scheduleIdleEviction();
      return text;
    });
    const token = { key: readKey, promise };
    inFlightHtmlRead = token;
    try {
      return await promise;
    } finally {
      if (inFlightHtmlRead === token) inFlightHtmlRead = null;
    }
  }

  async function ensureOverviewPrefs(overview) {
    if (overview && overview.prefs && typeof overview.prefs === 'object') {
      return overview;
    }
    const prefs = typeof ledger.getPrefs === 'function'
      ? await ledger.getPrefs()
      : { ...FALLBACK_USAGE_PREFS };
    return { ...overview, prefs };
  }

  async function callTool(name, args = {}) {
    scheduleIdleEviction();
    try {
      return await callToolInner(name, args);
    } finally {
      scheduleIdleEviction();
    }
  }

  async function callToolInner(name, args = {}) {
    const safeArgs = args && typeof args === 'object' ? args : {};
    if (name === 'open_usage_dashboard' || name === 'get_analytics_overview') {
      const forceRefresh = Boolean(safeArgs.forceRefresh);
      const rawOverview = await ledger.getOverview({
        range: safeArgs.range || '30d',
        source: safeArgs.source || 'all',
        forceRefresh,
        fastFirst: name === 'open_usage_dashboard' && !forceRefresh,
      });
      const overview = await ensureOverviewPrefs(rawOverview);
      const result = {
        content: [{ type: 'text', text: formatOverviewSummary(overview) }],
        structuredContent: overview,
      };
      return name === 'open_usage_dashboard'
        ? enforceDashboardBudget(result, maxDashboardBytes)
        : result;
    }
    if (name === 'refresh_analytics_cache') {
      const rawOverview = await ledger.getOverview({
        range: safeArgs.range || '30d',
        source: safeArgs.source || 'all',
        forceRefresh: true,
      });
      const overview = await ensureOverviewPrefs(rawOverview);
      return {
        content: [{ type: 'text', text: `已完成全量重扫。\n${formatOverviewSummary(overview)}` }],
        structuredContent: overview,
      };
    }
    if (name === 'get_usage_prefs') {
      const prefs = typeof ledger.getPrefs === 'function'
        ? await ledger.getPrefs()
        : { ...FALLBACK_USAGE_PREFS };
      return {
        content: [{ type: 'text', text: `当前偏好：币种 ${prefs.currency}（汇率 ${prefs.usdToCny}）。` }],
        structuredContent: prefs,
      };
    }
    if (name === 'save_usage_prefs') {
      if (typeof ledger.savePrefs !== 'function') {
        throw new Error('Ledger does not support saving usage preferences');
      }
      const updated = await ledger.savePrefs(safeArgs);
      return {
        content: [{ type: 'text', text: `已保存偏好：币种 ${updated.currency}（汇率 ${updated.usdToCny}）。` }],
        structuredContent: updated,
      };
    }
    if (name === 'list_analytics_sessions') {
      const result = await ledger.listSessions({
        range: safeArgs.range || '30d',
        source: safeArgs.source || 'all',
        query: safeArgs.query || '',
        filter: safeArgs.filter || 'all',
        limit: safeArgs.limit ?? 50,
        offset: safeArgs.offset ?? 0,
      });
      return {
        content: [{ type: 'text', text: `共匹配 ${result.total} 个会话，本次返回 ${result.items.length} 条。` }],
        structuredContent: result,
      };
    }
    if (name === 'get_session_detail') {
      const detail = await ledger.getSessionDetail({
        conversationId: safeArgs.conversationId,
        source: safeArgs.source,
      });
      return {
        content: [{ type: 'text', text: detail.markdown }],
        structuredContent: detail,
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  }

  async function handleRequest(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.hasOwn(message, 'id');
    const { id, method, params } = message;

    if (typeof method !== 'string' || !method) {
      return {
        jsonrpc: '2.0',
        id: hasId ? id : null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    // Per JSON-RPC 2.0, notifications (messages without an `id` member) MUST NOT receive a response.
    if (!hasId) {
      return null;
    }

    try {
      if (method === 'initialize') {
        const protocolVersion =
          typeof params?.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        if (!warmUpScheduled) {
          warmUpScheduled = true;
          setImmediate(() => {
            try {
              Promise.resolve(ledger.warmUp?.()).catch(() => {});
            } catch {
              // Background warm-up is best-effort.
            }
            readAppHtmlCached().catch(() => {});
          });
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: serverName,
              version: serverVersion,
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: RESOURCE_DEFINITIONS,
          },
        };
      }

      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== APP_RESOURCE_URI) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          };
        }
        const htmlPath = resolveAppHtmlPath();
        let htmlText;
        try {
          htmlText = await readAppHtmlCached();
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32002,
              message: `UI HTML bundle not found at ${htmlPath}: ${err.message}`,
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: APP_RESOURCE_MIME,
                text: htmlText,
                _meta: {
                  ui: { prefersBorder: false },
                },
              },
            ],
          },
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: TOOL_DEFINITIONS,
          },
        };
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments;
        try {
          const result = await callTool(toolName, toolArgs);
          return { jsonrpc: '2.0', id, result };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err?.message || String(err) }],
            },
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || 'Internal error' },
      };
    }
  }

  return { handleRequest, evictIdleMemory, getMemoryStats };
}

export async function startStdioServer(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  const { createAnalyticsLedger } = await loadAnalyticsLedgerModule();
  const ledger = createAnalyticsLedger({
    dataDir: opts.dataDir,
    cacheDir: opts.cacheDir,
    desktopDir: opts.desktopDir,
    cliDir: opts.cliDir,
  });
  const server = createMcpServer({
    ledger,
    appHtmlPath: opts.appHtmlPath,
  });

  // Never emit non-JSON-RPC output to stdout; handle stream backpressure cleanly.
  const writeMessage = obj => {
    if (!obj) return Promise.resolve();
    const line = `${JSON.stringify(obj)}\n`;
    return new Promise((resolveWrite, rejectWrite) => {
      if (process.stdout.writableEnded || process.stdout.destroyed) {
        resolveWrite();
        return;
      }
      const ok = process.stdout.write(line, 'utf8');
      if (ok) {
        resolveWrite();
        return;
      }
      const onDrain = () => { cleanup(); resolveWrite(); };
      const onError = err => { cleanup(); rejectWrite(err); };
      const onClose = () => { cleanup(); resolveWrite(); };
      const cleanup = () => {
        process.stdout.off('drain', onDrain);
        process.stdout.off('error', onError);
        process.stdout.off('close', onClose);
      };
      process.stdout.once('drain', onDrain);
      process.stdout.once('error', onError);
      process.stdout.once('close', onClose);
    });
  };

  let buffer = '';
  let pendingQueue = Promise.resolve();

  const processLine = line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    pendingQueue = pendingQueue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        await writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      const response = await server.handleRequest(msg);
      if (response) await writeMessage(response);
    }).catch(err => {
      process.stderr.write(`[antigravity-usage-hub] unhandled error: ${err?.stack || err}\n`);
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      processLine(line);
    }
  });
  process.stdin.on('end', () => {
    if (buffer.trim()) {
      processLine(buffer);
      buffer = '';
    }
    // End stdout gracefully after all queued responses finish writing AND background disk cache
    // writes settle (never process.exit(0) early, which would truncate >64 KiB buffered writes
    // or leave temp cache files behind).
    pendingQueue
      .finally(() => Promise.resolve(ledger.flush?.()).catch(() => {}))
      .finally(() => {
        if (!process.stdout.writableEnded) {
          process.stdout.end();
        }
      });
  });
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) && safeRealpath(process.argv[1]) === safeRealpath(__filename);
if (isDirectEntry) {
  startStdioServer().catch(err => {
    process.stderr.write(`[antigravity-usage-hub] fatal startup error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
