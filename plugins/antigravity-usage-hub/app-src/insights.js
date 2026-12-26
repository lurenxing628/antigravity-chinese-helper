import {
  CONTEXT_MIX_META,
  contextMixInfo,
  escapeHtml,
  evaluateBudgetStatus,
  formatCost,
  formatInt,
  formatMs,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  normalizePrefs,
  safeNumber,
  sourceLabel,
} from './format.js';
import {
  registerTip,
  renderContextMixSvg,
  renderTimingSplitSvg,
} from './charts.js';

function formatBudgetInputVal(v) {
  const n = safeNumber(v, 0);
  if (n <= 0) return '';
  return Number(n.toFixed(2)).toString();
}

/**
 * Overview Soft Budget Bar (unconfigured prompt, active progress meters, inline editor)
 */
export function renderBudgetBarHtml(budget = null, prefs = null, { editorOpen = false, saving = false } = {}) {
  const p = normalizePrefs(prefs);
  const status = evaluateBudgetStatus(budget, p);
  const isCny = p.currency === 'CNY';
  const costLimitDisplay = isCny ? p.dailyBudgetUsd * p.usdToCny : p.dailyBudgetUsd;
  const dailyTokM = p.dailyBudgetTokens > 0 ? p.dailyBudgetTokens / 1e6 : 0;
  const fiveHourTokM = p.fiveHourBudgetTokens > 0 ? p.fiveHourBudgetTokens / 1e6 : 0;

  const editorHtml = editorOpen
    ? `
      <form class="budget-editor" data-action="budget-form" novalidate>
        <div class="budget-fields">
          <label class="budget-field">
            <span>今日费用上限 (${isCny ? '¥ CNY' : '$ USD'})</span>
            <input id="budget-daily-cost" class="budget-input num" type="number" min="0" max="${isCny ? '1000000000000000' : '1000000000000'}" step="any" placeholder="${isCny ? '如 50（0=关闭）' : '如 10（0=关闭）'}" value="${escapeHtml(formatBudgetInputVal(costLimitDisplay))}" />
          </label>
          <label class="budget-field">
            <span>今日 Token 上限 (百万 M)</span>
            <input id="budget-daily-tokens" class="budget-input num" type="number" min="0" max="1000000000" step="any" placeholder="如 20（0=关闭）" value="${escapeHtml(formatBudgetInputVal(dailyTokM))}" />
          </label>
          <label class="budget-field">
            <span>5 小时 Token 上限 (百万 M)</span>
            <input id="budget-5h-tokens" class="budget-input num" type="number" min="0" max="1000000000" step="any" placeholder="如 5（0=关闭）" value="${escapeHtml(formatBudgetInputVal(fiveHourTokM))}" />
          </label>
        </div>
        <div class="budget-editor-actions">
          <span class="cell-sub">软提醒仅在本地显示，不拦截实际请求</span>
          <div class="toolbar-controls">
            ${status.hasBudget ? `<button type="button" class="action-btn" data-action="clear-budget" ${saving ? 'disabled' : ''}>清空预算</button>` : ''}
            <button type="button" class="action-btn" data-action="toggle-budget-editor" ${saving ? 'disabled' : ''}>取消</button>
            <button type="button" class="action-btn primary" data-action="save-budget" ${saving ? 'disabled' : ''}>${saving ? '保存中…' : '保存预算'}</button>
          </div>
        </div>
      </form>
    `
    : '';

  if (!status.hasBudget) {
    return `
      <section class="budget-bar budget-bar-compact" aria-label="预算与提醒">
        <div class="budget-bar-head">
          <div class="budget-summary-line num">
            <span class="dot" style="background:var(--good)"></span>
            <span class="budget-label-strong">预算与提醒</span>
            <span class="cell-sub">今日已用 ${formatTokens(status.todayTokens)} (${formatCost(status.todayCostUsd, p)}) · 近 5h ${formatTokens(status.fiveHourTokens)}</span>
          </div>
          <button type="button" class="action-btn" data-action="toggle-budget-editor">
            ${editorOpen ? '收起设置' : '设置每日 / 5 小时软预算'}
          </button>
        </div>
        ${editorHtml}
      </section>
    `;
  }

  const overallBadge =
    status.worstTone === 'danger'
      ? '<span class="badge badge-danger">已超限</span>'
      : status.worstTone === 'warn'
        ? '<span class="badge badge-warn">接近上限</span>'
        : '<span class="badge badge-good">预算正常</span>';

  const metersHtml = status.items
    .map(
      (m) => `
        <div class="budget-meter" data-budget-id="${escapeHtml(m.id)}" data-budget-tone="${m.tone}">
          <div class="budget-meter-top">
            <span class="budget-meter-name">${escapeHtml(m.label)}</span>
            <span class="budget-meter-val num">
              <strong>${escapeHtml(m.currentText)}</strong>
              <span class="cell-sub">/ ${escapeHtml(m.limitText)}</span>
              <span class="badge badge-${m.tone}">${m.rawPct.toFixed(0)}%</span>
            </span>
          </div>
          <div class="budget-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(m.pct)}">
            <div class="budget-fill budget-fill-${m.tone}" style="width:${m.pct.toFixed(1)}%"></div>
          </div>
        </div>
      `
    )
    .join('');

  return `
    <section class="budget-bar budget-tone-${status.worstTone}" aria-label="预算与提醒">
      <div class="budget-bar-head">
        <div class="budget-summary-line">
          <span class="budget-label-strong">预算与提醒</span>
          ${overallBadge}
          <span class="cell-sub num">今日 ${formatCost(status.todayCostUsd, p)} · 5h ${formatCost(status.fiveHourCostUsd, p)}</span>
        </div>
        <button type="button" class="action-btn" data-action="toggle-budget-editor">
          ${editorOpen ? '收起编辑' : '编辑预算'}
        </button>
      </div>
      <div class="budget-meters">${metersHtml}</div>
      ${editorHtml}
    </section>
  `;
}

function renderTimingCard(timing) {
  const modelWaitMs = Math.max(0, safeNumber(timing?.modelWaitMs, 0));
  const toolExecMs = Math.max(0, safeNumber(timing?.toolExecMs, 0));
  const totalMs = modelWaitMs + toolExecMs;
  const modelShare = totalMs > 0
    ? safeNumber(timing?.modelShare, modelWaitMs / totalMs)
    : 0;
  const toolShare = totalMs > 0
    ? safeNumber(timing?.toolShare, toolExecMs / totalMs)
    : 0;

  const slowest = Array.isArray(timing?.slowestTools) ? timing.slowestTools.slice(0, 10) : [];
  const tableHtml =
    slowest.length > 0
      ? `
        <div class="table-wrap" style="margin-top:12px">
          <table class="data-table">
            <thead>
              <tr>
                <th>最慢工具 Top ${slowest.length}</th>
                <th class="r">调用</th>
                <th class="r">均耗时</th>
                <th class="r">P90</th>
                <th class="r">总耗时</th>
                <th class="r">报错率</th>
              </tr>
            </thead>
            <tbody>
              ${slowest
                .map((t) => {
                  const errRate = Math.max(0, safeNumber(t.errorRate, 0));
                  const errs = safeNumber(t.errors, 0);
                  const errBadge =
                    errRate >= 0.15
                      ? `<span class="badge badge-danger">${formatPercent(errRate)}</span>`
                      : errs > 0
                        ? `<span class="badge badge-warn">${formatPercent(errRate)}</span>`
                        : `<span class="cell-sub">0.0%</span>`;
                  return `
                    <tr>
                      <td><span class="cell-title mono-cell" title="${escapeHtml(t.tool)}">${escapeHtml(t.tool || 'unknown')}</span></td>
                      <td class="r num">${formatInt(t.calls)}</td>
                      <td class="r num">${formatMs(t.avgMs)}</td>
                      <td class="r num">${formatMs(t.p90Ms)}</td>
                      <td class="r num"><strong>${formatMs(t.totalMs)}</strong></td>
                      <td class="r num" title="报错 ${formatInt(errs)} 次">${errBadge}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : '<div class="empty-inline">当前窗口暂无工具调用耗时排行</div>';

  return `
    <section class="panel insights-card" data-insight-card="timing">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">模型等待 vs 工具执行耗时</div>
          <div class="panel-sub">已剔除异步等待类工具，识别响应延迟主瓶颈</div>
        </div>
        <span class="badge badge-muted num">累计 ${totalMs > 0 ? formatMs(totalMs) : '—'}</span>
      </div>
      <div class="insights-stat-row num">
        <div class="insights-mini-stat">
          <span class="legend-item"><span class="dot-sq" style="background:var(--chart-blue)"></span>模型等待</span>
          <strong>${formatMs(modelWaitMs)}</strong>
          <span class="cell-sub">${formatPercent(modelShare)}</span>
        </div>
        <div class="insights-mini-stat">
          <span class="legend-item"><span class="dot-sq" style="background:var(--chart-emerald)"></span>工具执行</span>
          <strong>${formatMs(toolExecMs)}</strong>
          <span class="cell-sub">${formatPercent(toolShare)}</span>
        </div>
      </div>
      <div class="stacked-bar-host">${renderTimingSplitSvg(timing)}</div>
      ${tableHtml}
    </section>
  `;
}

function renderContextMixCard(contextMix) {
  const totalEst = Math.max(0, safeNumber(contextMix?.totalTokensEst, 0));
  const rawCats = Array.isArray(contextMix?.categories) ? contextMix.categories : [];
  const byKey = new Map(rawCats.map((c) => [c.key, c]));

  // Ensure canonical 7 categories render cleanly even if some are zero, plus any extra keys from backend
  const orderedKeys = [...Object.keys(CONTEXT_MIX_META)];
  for (const c of rawCats) {
    if (c?.key && !orderedKeys.includes(c.key)) orderedKeys.push(c.key);
  }

  const normalized = orderedKeys.map((key) => {
    const raw = byKey.get(key);
    const info = contextMixInfo(key, raw?.label);
    const tokensEst = Math.max(0, safeNumber(raw?.tokensEst, 0));
    const share = raw?.share !== undefined
      ? Math.max(0, safeNumber(raw.share, 0))
      : totalEst > 0
        ? tokensEst / totalEst
        : 0;
    return { key, label: info.label, color: info.color, tokensEst, share };
  });

  const legendGrid = normalized
    .map((c) => {
      const tipId = registerTip({
        title: c.label,
        rows: [
          ['估算 Token', formatTokens(c.tokensEst)],
          ['上下文占比', formatPercent(c.share)],
        ],
      });
      return `
        <div class="ctx-mix-item" data-tip-id="${tipId}">
          <div class="ctx-mix-head">
            <span class="dot-sq" style="background:${c.color}"></span>
            <span class="ctx-mix-name">${escapeHtml(c.label)}</span>
          </div>
          <div class="ctx-mix-val num">
            <strong>${formatPercent(c.share)}</strong>
            <span class="cell-sub">${formatTokens(c.tokensEst)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <section class="panel insights-card" data-insight-card="context-mix">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">上下文构成拆解</div>
          <div class="panel-sub">按本地步骤类型字节数纯数值估算，悬停查看各类占比</div>
        </div>
        <span class="badge badge-info num">总估算 ${formatTokens(totalEst)}</span>
      </div>
      <div class="stacked-bar-host">${renderContextMixSvg(contextMix)}</div>
      <div class="ctx-mix-grid">${legendGrid}</div>
    </section>
  `;
}

function renderThinkingRoiCard(thinkingRoi) {
  const totalThinking = Math.max(0, safeNumber(thinkingRoi?.totalThinkingTokens, 0));
  const totalOutput = Math.max(0, safeNumber(thinkingRoi?.totalOutputTokens, 0));
  const share = thinkingRoi?.thinkingShare !== undefined
    ? Math.max(0, safeNumber(thinkingRoi.thinkingShare, 0))
    : totalOutput > 0
      ? totalThinking / totalOutput
      : 0;
  const overthinkSteps = Math.max(0, safeNumber(thinkingRoi?.overthinkSteps, 0));
  const byModel = Array.isArray(thinkingRoi?.byModel) ? thinkingRoi.byModel : [];

  const overthinkBadge =
    overthinkSteps > 0
      ? `<span class="badge badge-warn">过度思考 ${formatInt(overthinkSteps)} 步</span>`
      : '<span class="badge badge-good">思考节奏健康</span>';

  const tableHtml =
    byModel.length > 0
      ? `
        <div class="table-wrap" style="margin-top:10px">
          <table class="data-table">
            <thead>
              <tr>
                <th>模型</th>
                <th class="r">调用</th>
                <th class="r">思考触发率</th>
                <th class="r">思考 / 输出</th>
                <th class="r">思考输出比</th>
                <th class="r">过度思考</th>
              </tr>
            </thead>
            <tbody>
              ${byModel
                .map((m) => {
                  const ratio = safeNumber(m.ratio, 0);
                  const over = safeNumber(m.overthinkSteps, 0);
                  const overCell =
                    over > 0
                      ? `<span class="badge badge-warn">${formatInt(over)}</span>`
                      : '<span class="cell-sub">0</span>';
                  return `
                    <tr>
                      <td><span class="cell-title" title="${escapeHtml(m.model)}">${escapeHtml(m.model || '—')}</span></td>
                      <td class="r num">${formatInt(m.calls)}</td>
                      <td class="r num">${formatPercent(m.triggerRate)}</td>
                      <td class="r num">${formatTokens(m.thinkingTokens)} <span class="cell-sub">/</span> ${formatTokens(m.outputTokens)}</td>
                      <td class="r num">${ratio > 0 ? `${ratio.toFixed(2)}x` : '—'}</td>
                      <td class="r num">${overCell}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : '<div class="empty-inline">当前窗口暂无分模型思考投入数据</div>';

  return `
    <section class="panel insights-card" data-insight-card="thinking-roi">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">思考投入比（Thinking ROI）</div>
          <div class="panel-sub">评估深度思考 Token 产出效率与短答过度思考步数</div>
        </div>
        ${overthinkBadge}
      </div>
      <div class="roi-kpis num">
        <div class="roi-kpi">
          <div class="roi-kpi-label">总思考占比</div>
          <div class="roi-kpi-val" style="color:var(--chart-purple)">${formatPercent(share)}</div>
          <div class="cell-sub">思考 ${formatTokens(totalThinking)} / 输出 ${formatTokens(totalOutput)}</div>
        </div>
        <div class="roi-kpi">
          <div class="roi-kpi-label">过度思考步数</div>
          <div class="roi-kpi-val" style="color:${overthinkSteps > 0 ? 'var(--warn)' : 'var(--good)'}">${formatInt(overthinkSteps)}</div>
          <div class="cell-sub">${overthinkSteps > 0 ? '可对简单任务降档思考强度' : '未发现明显短输出高思考浪费'}</div>
        </div>
      </div>
      ${tableHtml}
    </section>
  `;
}

function renderRetryLoopsCard(retryLoops) {
  const loopCount = Math.max(0, safeNumber(retryLoops?.loopCount, 0));
  const wastedSteps = Math.max(0, safeNumber(retryLoops?.wastedSteps, 0));
  const wastedTokensEst = Math.max(0, safeNumber(retryLoops?.wastedTokensEst, 0));
  const sessions = Array.isArray(retryLoops?.sessions) ? retryLoops.sessions.slice(0, 10) : [];
  const hasLoops = loopCount > 0 || sessions.length > 0;

  if (!hasLoops) {
    return `
      <section class="panel insights-card" data-insight-card="retry-loops">
        <div class="panel-head">
          <div class="panel-title-wrap">
            <div class="panel-title">工具重试死循环告警（「空转烧额度」）</div>
            <div class="panel-sub">自动识别同会话连续 ≥ 3 次相同工具报错的空转序列</div>
          </div>
          <span class="badge badge-good">健康</span>
        </div>
        <div class="health-ok-box">
          <span class="health-ok-icon" aria-hidden="true">✓</span>
          <div>
            <div class="health-ok-title">健康，未检测到连续重试死循环</div>
            <div class="cell-sub">当前统计窗口内未出现同一工具连续反复报错导致空转消耗额度的会话。</div>
          </div>
        </div>
      </section>
    `;
  }

  const tableHtml =
    sessions.length > 0
      ? `
        <div class="table-wrap" style="margin-top:10px">
          <table class="data-table">
            <thead>
              <tr>
                <th>异常会话（点击下钻）</th>
                <th>来源</th>
                <th>卡住工具</th>
                <th class="r">最长连错</th>
                <th class="r">死循环</th>
                <th class="r">浪费步数</th>
                <th class="r">估算浪费</th>
                <th class="r">最近活跃</th>
              </tr>
            </thead>
            <tbody>
              ${sessions
                .map(
                  (s) => `
                <tr class="clickable row-miss" data-action="open-session" data-id="${escapeHtml(s.id)}" data-source="${escapeHtml(s.source || 'desktop')}">
                  <td><span class="cell-title" title="${escapeHtml(s.title || s.id)}">${escapeHtml(s.title || s.id)}</span></td>
                  <td><span class="badge badge-muted">${escapeHtml(sourceLabel(s.source))}</span></td>
                  <td><span class="badge badge-danger mono-cell">${escapeHtml(s.tool || 'unknown')}</span></td>
                  <td class="r num">${formatInt(s.maxStreak)} 次</td>
                  <td class="r num">${formatInt(s.loopCount)}</td>
                  <td class="r num">${formatInt(s.wastedSteps)} 步</td>
                  <td class="r num"><strong>${formatTokens(s.wastedTokensEst)}</strong></td>
                  <td class="r cell-sub">${formatRelativeTime(s.lastModifiedMs)}</td>
                </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `
      : '';

  return `
    <section class="panel insights-card" data-insight-card="retry-loops">
      <div class="panel-head">
        <div class="panel-title-wrap">
          <div class="panel-title">工具重试死循环告警（「空转烧额度」）</div>
          <div class="panel-sub">检测到连续 ≥ 3 次相同工具报错，点击会话行直接下钻排查</div>
        </div>
        <span class="badge badge-danger num">${formatInt(loopCount)} 次死循环</span>
      </div>
      <div class="health-warn-box num">
        <div class="health-warn-metric">
          <span class="cell-sub">死循环总次数</span>
          <strong style="color:var(--bad)">${formatInt(loopCount)} 次</strong>
        </div>
        <div class="health-warn-metric">
          <span class="cell-sub">空转浪费步数</span>
          <strong>${formatInt(wastedSteps)} 步</strong>
        </div>
        <div class="health-warn-metric">
          <span class="cell-sub">估算浪费 Token</span>
          <strong style="color:var(--bad)">${formatTokens(wastedTokensEst)}</strong>
        </div>
      </div>
      ${tableHtml}
    </section>
  `;
}

/**
 * Full 6th Primary Tab: 效能体检 (Insights) — 4 cards responsive across 360px..1350px
 */
export function renderInsightsTabHtml(insights = null) {
  const ins = insights && typeof insights === 'object' ? insights : {};
  return `
    <div class="grid-2 insights-grid">
      ${renderTimingCard(ins.timing)}
      <div class="insights-col-stack">
        ${renderContextMixCard(ins.contextMix)}
        ${renderThinkingRoiCard(ins.thinkingRoi)}
      </div>
    </div>
    ${renderRetryLoopsCard(ins.retryLoops)}
  `;
}
