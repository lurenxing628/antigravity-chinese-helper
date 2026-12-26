export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function formatTokens(value) {
  const n = safeNumber(value, 0);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e8 ? 1 : 2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(abs >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(n));
}

export function formatInt(value) {
  return Math.round(safeNumber(value, 0)).toLocaleString('zh-CN');
}

export function formatPercent(ratio, digits = 1) {
  const r = safeNumber(ratio, 0);
  const pct = Math.max(0, Math.min(100, r * 100));
  return `${pct.toFixed(digits)}%`;
}

export function formatMs(ms) {
  const v = safeNumber(ms, 0);
  if (v <= 0) return '—';
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60000) return `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}s`;
  const min = Math.floor(v / 60000);
  const sec = Math.round((v % 60000) / 1000);
  return `${min}m${sec}s`;
}

export function formatTps(tps) {
  const v = safeNumber(tps, 0);
  if (v <= 0) return '—';
  return `${v.toFixed(1)} tok/s`;
}

export const DEFAULT_PREFS = {
  currency: 'USD',
  usdToCny: 7.2,
  dailyBudgetTokens: 0,
  dailyBudgetUsd: 0,
  fiveHourBudgetTokens: 0,
};

export const MAX_BUDGET_USD = 1e12;
export const MAX_BUDGET_TOKENS_M = 1e9;

export function normalizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const currency = src.currency === 'CNY' ? 'CNY' : 'USD';
  const rate = safeNumber(src.usdToCny, DEFAULT_PREFS.usdToCny);
  const usdToCny = rate >= 0.01 && rate <= 1000 ? rate : DEFAULT_PREFS.usdToCny;
  const nonNeg = (val) => {
    const n = safeNumber(val, 0);
    return n > 0 ? n : 0;
  };
  return {
    currency,
    usdToCny,
    dailyBudgetTokens: nonNeg(src.dailyBudgetTokens),
    dailyBudgetUsd: nonNeg(src.dailyBudgetUsd),
    fiveHourBudgetTokens: nonNeg(src.fiveHourBudgetTokens),
  };
}

export function parseBudgetFormValues(fields = {}, prefs = DEFAULT_PREFS) {
  const p = normalizePrefs(prefs);
  const isCny = p.currency === 'CNY';

  const parseField = (raw, badInput, label) => {
    if (badInput === true) {
      return { error: `${label}格式无效，请输入有效数字` };
    }
    const str = String(raw ?? '').trim();
    if (str === '') {
      return { value: 0, wasPositive: false };
    }
    const n = Number(str);
    if (!Number.isFinite(n)) {
      return { error: `${label}格式无效，请输入有效数字` };
    }
    if (n < 0) {
      return { error: `${label}不能为负数` };
    }
    return { value: n, wasPositive: n > 0 };
  };

  const costRes = parseField(fields.costRaw, fields.costBadInput, '今日费用上限');
  if (costRes.error) return { ok: false, error: costRes.error };

  const rawUsd = isCny ? costRes.value / p.usdToCny : costRes.value;
  if (!Number.isFinite(rawUsd) || rawUsd > MAX_BUDGET_USD) {
    return { ok: false, error: '今日费用上限超出允许范围（最大 $1e12）' };
  }
  const dailyBudgetUsd = costRes.wasPositive ? Number(rawUsd.toFixed(4)) : 0;
  if (costRes.wasPositive && dailyBudgetUsd <= 0) {
    return { ok: false, error: '今日费用上限过小，换算美元后须 ≥ $0.0001' };
  }

  const dailyTokRes = parseField(fields.dailyTokensRaw, fields.dailyTokensBadInput, '今日 Token 上限');
  if (dailyTokRes.error) return { ok: false, error: dailyTokRes.error };
  if (dailyTokRes.value > MAX_BUDGET_TOKENS_M) {
    return { ok: false, error: '今日 Token 上限超出允许范围（最大 1e9 M）' };
  }
  const dailyBudgetTokens = dailyTokRes.wasPositive ? Math.round(dailyTokRes.value * 1e6) : 0;
  if (dailyTokRes.wasPositive && dailyBudgetTokens <= 0) {
    return { ok: false, error: '今日 Token 上限过小' };
  }

  const fiveHourRes = parseField(fields.fiveHourTokensRaw, fields.fiveHourTokensBadInput, '5 小时 Token 上限');
  if (fiveHourRes.error) return { ok: false, error: fiveHourRes.error };
  if (fiveHourRes.value > MAX_BUDGET_TOKENS_M) {
    return { ok: false, error: '5 小时 Token 上限超出允许范围（最大 1e9 M）' };
  }
  const fiveHourBudgetTokens = fiveHourRes.wasPositive ? Math.round(fiveHourRes.value * 1e6) : 0;
  if (fiveHourRes.wasPositive && fiveHourBudgetTokens <= 0) {
    return { ok: false, error: '5 小时 Token 上限过小' };
  }

  return {
    ok: true,
    patch: {
      dailyBudgetUsd,
      dailyBudgetTokens,
      fiveHourBudgetTokens,
    },
  };
}

export function formatCost(usd, prefs = DEFAULT_PREFS) {
  const p = normalizePrefs(prefs);
  const rawUsd = safeNumber(usd, 0);
  const amount = p.currency === 'CNY' ? rawUsd * p.usdToCny : rawUsd;
  const sym = p.currency === 'CNY' ? '¥' : '$';
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (abs === 0) return `${sym}0.00`;
  if (abs < 0.01) return `${sign}<${sym}0.01`;
  if (abs < 100) return `${sign}${sym}${abs.toFixed(2)}`;
  if (abs < 1000) {
    return `${sign}${sym}${abs.toLocaleString('en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    })}`;
  }
  return `${sign}${sym}${Math.round(abs).toLocaleString('en-US')}`;
}

export function evaluateBudgetStatus(budget = {}, prefs = DEFAULT_PREFS) {
  const p = normalizePrefs(prefs);
  const b = budget && typeof budget === 'object' ? budget : {};
  const todayTokens = Math.max(0, safeNumber(b.todayTokens, 0));
  const todayCostUsd = Math.max(0, safeNumber(b.todayCostUsd, 0));
  const fiveHourTokens = Math.max(0, safeNumber(b.fiveHourTokens, 0));
  const fiveHourCostUsd = Math.max(0, safeNumber(b.fiveHourCostUsd, 0));

  const buildItem = (id, label, current, limit, currentText, limitText) => {
    const ratio = limit > 0 ? current / limit : 0;
    const rawPct = ratio * 100;
    const pct = Math.max(0, Math.min(100, rawPct));
    const tone = ratio >= 1 ? 'danger' : ratio >= 0.8 ? 'warn' : 'good';
    const statusLabel = ratio >= 1 ? '已超限' : ratio >= 0.8 ? '接近上限' : '正常';
    return {
      id,
      label,
      current,
      limit,
      ratio,
      rawPct,
      pct,
      tone,
      statusLabel,
      currentText,
      limitText,
    };
  };

  const items = [];
  if (p.dailyBudgetUsd > 0) {
    items.push(
      buildItem(
        'daily-cost',
        '今日费用预算',
        todayCostUsd,
        p.dailyBudgetUsd,
        formatCost(todayCostUsd, p),
        formatCost(p.dailyBudgetUsd, p)
      )
    );
  }
  if (p.dailyBudgetTokens > 0) {
    items.push(
      buildItem(
        'daily-tokens',
        '今日 Token 预算',
        todayTokens,
        p.dailyBudgetTokens,
        formatTokens(todayTokens),
        formatTokens(p.dailyBudgetTokens)
      )
    );
  }
  if (p.fiveHourBudgetTokens > 0) {
    items.push(
      buildItem(
        'five-hour-tokens',
        '近 5 小时预算',
        fiveHourTokens,
        p.fiveHourBudgetTokens,
        formatTokens(fiveHourTokens),
        formatTokens(p.fiveHourBudgetTokens)
      )
    );
  }

  let worstTone = 'good';
  for (const item of items) {
    if (item.tone === 'danger') {
      worstTone = 'danger';
      break;
    }
    if (item.tone === 'warn') {
      worstTone = 'warn';
    }
  }

  return {
    hasBudget: items.length > 0,
    worstTone,
    todayTokens,
    todayCostUsd,
    fiveHourTokens,
    fiveHourCostUsd,
    items,
  };
}

export const CONTEXT_MIX_META = {
  toolOutputs: { label: '工具输出', color: 'var(--chart-blue)' },
  assistantReplies: { label: '助手回复', color: 'var(--chart-emerald)' },
  thinking: { label: '深度思考', color: 'var(--chart-purple)' },
  userMessages: { label: '用户输入', color: 'var(--chart-amber)' },
  systemAndTools: { label: '系统与工具定义', color: 'var(--chart-slate)' },
  compactionSummaries: { label: '压缩摘要', color: 'var(--chart-cyan)' },
  subagentNotices: { label: '子代理同步', color: 'var(--chart-rose)' },
};

export function contextMixInfo(key, fallbackLabel) {
  const meta = CONTEXT_MIX_META[key];
  if (meta) {
    return {
      label: fallbackLabel || meta.label,
      color: meta.color,
    };
  }
  return {
    label: fallbackLabel || key || '其他',
    color: 'var(--chart-slate)',
  };
}

export function formatDateTime(tsMs) {
  const n = safeNumber(tsMs, 0);
  if (n <= 0) return '—';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShortDate(dateStr) {
  if (!dateStr) return '';
  const parts = String(dateStr).split('-');
  if (parts.length === 3) return `${Number(parts[1])}/${Number(parts[2])}`;
  return String(dateStr);
}

export function formatRelativeTime(tsMs) {
  const n = safeNumber(tsMs, 0);
  if (n <= 0) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - n) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatDateTime(n).slice(0, 10);
}

export const RANGE_OPTIONS = [
  { id: 'today', label: '今天' },
  { id: '7d', label: '7天' },
  { id: '14d', label: '14天' },
  { id: '30d', label: '30天' },
  { id: '90d', label: '90天' },
  { id: 'all', label: '全部' },
];

export const SOURCE_OPTIONS = [
  { id: 'all', label: '全部' },
  { id: 'desktop', label: 'Desktop' },
  { id: 'cli', label: 'CLI' },
];

export const MISS_REASON_META = {
  'cold-start': {
    label: '冷启动',
    desc: '会话首次请求或新分支首次构建缓存前缀',
    tone: 'info',
    color: 'var(--chart-blue)',
  },
  'ttl-expired': {
    label: '超时过期',
    desc: '两轮间隔超过 Prompt 缓存保活窗口（约 5 分钟）',
    tone: 'warn',
    color: 'var(--chart-amber)',
  },
  'model-switch': {
    label: '切换模型',
    desc: '同会话中途切换模型导致无法复用原缓存前缀',
    tone: 'purple',
    color: 'var(--chart-purple)',
  },
  'compaction': {
    label: '上下文压缩',
    desc: '触发历史上下文压缩后重建前缀缓存',
    tone: 'cyan',
    color: 'var(--chart-cyan)',
  },
  'prefix-change': {
    label: '前缀变更',
    desc: '系统提示、工具声明或前部上下文变化引发未命中',
    tone: 'danger',
    color: 'var(--chart-rose)',
  },
};

export function missReasonInfo(code) {
  return MISS_REASON_META[code] || {
    label: code || '未命中',
    desc: '高输入低缓存命中',
    tone: 'danger',
    color: 'var(--chart-rose)',
  };
}

export function roleLabel(role) {
  if (role === 'main') return '主模型';
  if (role === 'subagent') return '子代理';
  if (role === 'background') return '后台调用';
  if (role === 'compaction') return '压缩调用';
  return role || '主模型';
}

export function roleTone(role) {
  if (role === 'main') return 'info';
  if (role === 'subagent') return 'purple';
  if (role === 'background' || role === 'compaction') return 'muted';
  return 'info';
}

export function requestRoleInfo(req) {
  if (!req) return { label: '主智能体', tone: 'info' };
  const kind = req.kind;
  const role = req.role;
  const rawAgent = typeof req.agentName === 'string' ? req.agentName.trim() : '';
  const hasRealAgentName = Boolean(rawAgent && rawAgent !== 'main' && rawAgent !== 'compaction');

  if (kind === 'compaction' || role === 'compaction') {
    return { label: '压缩调用', tone: 'cyan' };
  }
  if (kind === 'background' || role === 'background' || req.source === 'background') {
    return { label: '后台调用', tone: 'muted' };
  }
  if (role === 'subagent' || req.source === 'subagent' || (hasRealAgentName && role !== 'main')) {
    return { label: hasRealAgentName ? `子代理 · ${rawAgent}` : '子代理', tone: 'purple' };
  }
  if (req.source === 'cli') {
    return { label: '主智能体 · CLI', tone: 'info' };
  }
  if (req.source === 'desktop') {
    return { label: '主智能体 · Desktop', tone: 'info' };
  }
  return { label: '主智能体', tone: 'info' };
}

export function resolveHeatmapActiveDays(overview) {
  const explicit = overview?.kpis?.heatmapActiveDays;
  if (explicit !== undefined && explicit !== null && Number.isFinite(Number(explicit))) {
    return Number(explicit);
  }
  if (Array.isArray(overview?.heatmap)) {
    return overview.heatmap.filter(
      (d) => safeNumber(d?.requests, 0) > 0 || safeNumber(d?.totalTokens, 0) > 0
    ).length;
  }
  return safeNumber(overview?.kpis?.activeDays, 0);
}

export function sourceLabel(source) {
  if (source === 'desktop') return 'Desktop';
  if (source === 'cli') return 'CLI';
  return '全部';
}

export function rangeLabel(range) {
  const found = RANGE_OPTIONS.find((r) => r.id === range);
  return found ? found.label : range || '30天';
}

export function gradeTone(grade) {
  const g = String(grade || '').toUpperCase();
  if (g === 'S' || g === 'A') return 'good';
  if (g === 'B') return 'info';
  if (g === 'C') return 'warn';
  return 'danger';
}

export function buildOverviewMarkdown(overview, prefs) {
  if (!overview || !overview.kpis) return '# Antigravity 用量与缓存简报\n\n暂无统计数据。';
  const k = overview.kpis;
  const p = normalizePrefs(prefs || overview.prefs);
  const hasCost = k.estimatedCostUsd !== undefined || k.cacheSavedUsd !== undefined;
  const costNote = hasCost ? `（等效 API 费用约 ${formatCost(k.estimatedCostUsd, p)}）` : '';
  const savedCostNote = hasCost
    ? `，等效省下 ${formatCost(k.cacheSavedUsd, p)}${safeNumber(k.equivalentExtraTurns) > 0 ? `，相当于多聊约 ${formatInt(k.equivalentExtraTurns)} 轮` : ''}`
    : '';
  const lines = [
    `# Antigravity 用量与缓存简报`,
    '',
    `- **统计范围**：${rangeLabel(overview.range)} · 来源：${sourceLabel(overview.source)}`,
    `- **生成时间**：${formatDateTime(overview.generatedAt)}（扫描耗时 ${safeNumber(overview.scanMs, 0)}ms）`,
    '',
    `## 核心指标`,
    `- **总消耗 Token**：${formatTokens(k.totalTokens)}${costNote}（${formatInt(k.sessions)} 会话 / ${formatInt(k.requests)} 次请求）`,
    `- **Prompt 缓存命中率**：${formatPercent(k.cacheHitRate)}（评级 **${k.cacheGrade || '—'}**）`,
    `- **缓存省下输入**：${formatTokens(k.savedTokens)}${savedCostNote}（缓存读 ${formatTokens(k.cacheRead)} / 未命中输入 ${formatTokens(k.uncachedInput)} / 缓存写 ${formatTokens(k.cacheWrite)}）`,
    `- **响应速度**：平均首字 ${formatMs(k.avgTtftMs)} · 平均吞吐 ${formatTps(k.avgTps)}`,
    `- **思考与子代理**：思考 Token ${formatTokens(k.thinkingTokens)}（占输出 ${k.outputTokens > 0 ? formatPercent(k.thinkingTokens / k.outputTokens) : '0.0%'}）· 子代理占比 ${formatPercent(k.subagentShare)}`,
    `- **活跃节奏**：近 ${Array.isArray(overview.heatmap) && overview.heatmap.length > 0 ? Math.max(1, Math.ceil(overview.heatmap.length / 7)) : 52} 周活跃 ${formatInt(resolveHeatmapActiveDays(overview))} 天（本窗口 ${formatInt(k.activeDays)} 天）· 当前连续 ${formatInt(k.currentStreak)} 天 · 最长连续 ${formatInt(k.longestStreak)} 天`,
    '',
  ];

  const reasons = overview.cacheAudit?.coldMissByReason || {};
  lines.push('## 冷未命中根因分布');
  for (const key of Object.keys(MISS_REASON_META)) {
    const count = safeNumber(reasons[key], 0);
    lines.push(`- ${MISS_REASON_META[key].label}：${formatInt(count)} 次`);
  }

  const tips = overview.cacheAudit?.tips || [];
  if (tips.length > 0) {
    lines.push('', '## 优化建议');
    for (const tip of tips) {
      lines.push(`- ${tip}`);
    }
  }

  const models = (overview.models || []).slice(0, 8);
  if (models.length > 0) {
    lines.push('', '## 主要模型对比', '| 模型 | 角色 | 调用 | 总输入 | 缓存命中 | 思考/输出 | 平均首字 | 平均 TPS |', '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const m of models) {
      lines.push(`| ${m.model} | ${roleLabel(m.role)} | ${formatInt(m.calls)} | ${formatTokens(m.inputTokens)} | ${formatPercent(m.hitRate)} | ${formatTokens(m.thinkingTokens)} / ${formatTokens(m.outputTokens)} | ${formatMs(m.avgTtftMs)} | ${formatTps(m.avgTps)} |`);
    }
  }

  const projects = (overview.projects || []).slice(0, 8);
  if (projects.length > 0) {
    lines.push('', '## 项目归属 Top 8', '| 项目 | 会话 | 请求 | 总 Token | 缓存命中 |', '| --- | ---: | ---: | ---: | ---: |');
    for (const p of projects) {
      lines.push(`| ${p.project} | ${formatInt(p.sessions)} | ${formatInt(p.requests)} | ${formatTokens(p.totalTokens)} | ${formatPercent(p.hitRate)} |`);
    }
  }

  return lines.join('\n');
}
