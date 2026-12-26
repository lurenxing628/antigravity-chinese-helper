import {
  contextMixInfo,
  escapeHtml,
  formatCost,
  formatInt,
  formatMs,
  formatPercent,
  formatShortDate,
  formatTokens,
  formatTps,
  missReasonInfo,
  requestRoleInfo,
  roleLabel,
  safeNumber,
} from './format.js';

const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'];

const DONUT_PALETTE = [
  'var(--chart-emerald)',
  'var(--chart-blue)',
  'var(--chart-purple)',
  'var(--chart-amber)',
  'var(--chart-cyan)',
  'var(--chart-rose)',
  'var(--chart-slate)',
];

// ---------- In-memory Tooltip Store (zero JSON.stringify / escapeHtml / JSON.parse) ----------

export const tipStore = [];
const freeTipIds = [];

export function resetTipStore() {
  tipStore.length = 0;
  freeTipIds.length = 0;
}

export function releaseTipIds(ids) {
  if (!Array.isArray(ids)) return;
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && id >= 0 && id < tipStore.length && tipStore[id] !== null) {
      tipStore[id] = null;
      freeTipIds.push(id);
    }
  }
}

export function registerTip(payload) {
  if (freeTipIds.length > 0) {
    const id = freeTipIds.pop();
    tipStore[id] = payload;
    return id;
  }
  tipStore.push(payload);
  return tipStore.length - 1;
}

export function getTip(id) {
  const idx = Number(id);
  if (!Number.isInteger(idx) || idx < 0 || idx >= tipStore.length) return null;
  return tipStore[idx] || null;
}

function tipAttr(payload) {
  return `data-tip-id="${registerTip(payload)}"`;
}

// ---------- Responsive 52-Week Activity Heatmap ----------

/**
 * Compute width-adaptive layout metrics for the heatmap (supports 112..364+ days).
 * Guarantees square cells, zero horizontal scrollbar, and ~100% card width fill.
 */
export function computeHeatmapLayout(heatmap = [], containerWidth = 720) {
  const allItems = Array.isArray(heatmap) ? heatmap : [];
  const totalDays = allItems.length;
  const availW = Math.max(240, Math.floor(safeNumber(containerWidth, 720)));
  const leftPad = 24;
  const topPad = 18;
  const idealStep = 16;

  if (totalDays === 0) {
    return {
      availW,
      leftPad,
      topPad,
      visibleCols: 0,
      numCols: 0,
      step: idealStep,
      rowStep: idealStep,
      gap: 3,
      cellSize: 13,
      svgWidth: availW,
      svgHeight: 130,
      items: [],
      cells: [],
      activeDays: 0,
    };
  }

  const maxCols = Math.max(1, Math.ceil(totalDays / 7));
  const minCols = Math.min(14, maxCols);
  const visibleCols = Math.max(
    minCols,
    Math.min(maxCols, Math.floor((availW - leftPad - 4) / idealStep))
  );

  // Align trailing slice to Sunday..Saturday columns so rendered column count === visibleCols
  const lastItem = allItems[totalDays - 1];
  const lastDate = new Date(`${lastItem.date}T00:00:00`);
  const endDow = Number.isNaN(lastDate.getTime()) ? 6 : lastDate.getDay();
  const neededDays = (visibleCols - 1) * 7 + (endDow + 1);
  const items = allItems.slice(-Math.min(totalDays, neededDays));

  const firstDate = new Date(`${items[0].date}T00:00:00`);
  const startDow = Number.isNaN(firstDate.getTime()) ? 0 : firstDate.getDay();
  const cells = [];
  for (let i = 0; i < startDow; i += 1) {
    cells.push(null);
  }
  for (const item of items) {
    cells.push(item);
  }
  const numCols = Math.max(1, Math.ceil(cells.length / 7));

  const rawStep = (availW - leftPad - 2) / numCols;
  const gap = rawStep >= 18 ? 3.5 : 3;
  const cellSize = Math.max(10, Math.min(20, rawStep - gap));
  // Cap column step only when very few weeks are shown on ultra-wide screens (prevents huge gaps)
  const step = Math.min(rawStep, cellSize + 6);
  const rowStep = cellSize + gap;
  const svgWidth = Math.max(leftPad + cellSize + 2, leftPad + (numCols - 1) * step + cellSize + 2);
  const svgHeight = topPad + 6 * rowStep + cellSize + 4;

  let activeDays = 0;
  for (const item of items) {
    if (safeNumber(item?.requests, 0) > 0 || safeNumber(item?.totalTokens, 0) > 0) {
      activeDays += 1;
    }
  }

  return {
    availW,
    leftPad,
    topPad,
    visibleCols,
    numCols,
    step,
    rowStep,
    gap,
    cellSize,
    svgWidth,
    svgHeight,
    items,
    cells,
    activeDays,
  };
}

/**
 * Width-adaptive GitHub-style activity heatmap (pure SVG, up to 52 weeks / 364 days).
 */
export function renderHeatmapSvg(heatmap = [], containerWidth = 720) {
  const layout = computeHeatmapLayout(heatmap, containerWidth);
  if (layout.items.length === 0) {
    return '<div class="empty-inline">暂无活跃记录</div>';
  }

  const { leftPad, topPad, numCols, step, rowStep, cellSize, svgWidth, svgHeight, cells, activeDays } = layout;
  const rx = cellSize >= 15 ? 3.2 : 2.6;

  const monthLabels = [];
  let lastMonth = '';
  let lastLabelX = -100;
  for (let col = 0; col < numCols; col += 1) {
    let firstValid = null;
    for (let row = 0; row < 7; row += 1) {
      const c = cells[col * 7 + row];
      if (c && c.date) {
        firstValid = c.date;
        break;
      }
    }
    if (!firstValid) continue;
    const ym = firstValid.slice(0, 7);
    if (ym !== lastMonth) {
      const x = leftPad + col * step;
      const monthNum = Number(firstValid.slice(5, 7));
      if ((col === 0 || numCols - col >= 2) && x - lastLabelX >= 28) {
        monthLabels.push(
          `<text x="${x.toFixed(1)}" y="12" class="svg-axis-label">${monthNum}月</text>`
        );
        lastLabelX = x;
      }
      lastMonth = ym;
    }
  }

  const dowYOffset = cellSize * 0.72;
  const dowLabels = [
    { row: 1, text: '一' },
    { row: 3, text: '三' },
    { row: 5, text: '五' },
  ].map(
    (d) =>
      `<text x="0" y="${(topPad + d.row * rowStep + dowYOffset).toFixed(1)}" class="svg-axis-label">${d.text}</text>`
  );

  const rects = [];
  const cs = cellSize.toFixed(2);
  for (let idx = 0; idx < cells.length; idx += 1) {
    const item = cells[idx];
    if (!item) continue;
    const col = Math.floor(idx / 7);
    const row = idx % 7;
    const x = (leftPad + col * step).toFixed(2);
    const y = (topPad + row * rowStep).toFixed(2);
    const level = Math.max(0, Math.min(4, Math.round(safeNumber(item.level, 0))));
    const dObj = new Date(`${item.date}T00:00:00`);
    const dowText = Number.isNaN(dObj.getTime()) ? '' : ` 周${WEEKDAYS_ZH[dObj.getDay()]}`;
    const tip = {
      title: `${item.date}${dowText}`,
      rows: [
        ['总 Token', formatTokens(item.totalTokens)],
        ['请求数', `${formatInt(item.requests)} 次`],
      ],
    };
    rects.push(
      `<rect x="${x}" y="${y}" width="${cs}" height="${cs}" rx="${rx}" class="hm-cell hm-l${level}" ${tipAttr(tip)} />`
    );
  }

  const wStr = svgWidth.toFixed(1);
  const hStr = svgHeight.toFixed(1);
  return `<svg class="heatmap-svg" viewBox="0 0 ${wStr} ${hStr}" width="${wStr}" height="${hStr}" data-visible-weeks="${numCols}" data-active-days="${activeDays}" data-cell-size="${cs}" role="img" aria-label="近 ${numCols} 周活跃热力图">${monthLabels.join('')}${dowLabels.join('')}${rects.join('')}</svg>`;
}

/**
 * Daily Stacked Bar Chart (Cache Read + Uncached Input + Output)
 */
export function renderDailyChartSvg(daily = [], containerWidth = 620) {
  const rows = Array.isArray(daily) ? daily : [];
  if (rows.length === 0) {
    return '<div class="empty-inline">该时间窗口内暂无每日消耗记录</div>';
  }

  const width = Math.max(320, Math.min(780, Math.round(safeNumber(containerWidth, 620))));
  const height = 204;
  const padL = 44;
  const padR = 10;
  const padT = 12;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const totals = rows.map((d) => {
    const sum = safeNumber(d.cacheRead) + safeNumber(d.uncachedInput) + safeNumber(d.outputTokens);
    return Math.max(sum, safeNumber(d.totalTokens));
  });
  const maxVal = Math.max(1, ...totals);

  const gridLines = [];
  for (let i = 0; i <= 3; i += 1) {
    const ratio = i / 3;
    const y = padT + plotH * (1 - ratio);
    const val = maxVal * ratio;
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="svg-grid" />`,
      `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="svg-axis-label">${i === 0 ? '0' : formatTokens(val)}</text>`
    );
  }

  const n = rows.length;
  const slotW = plotW / Math.max(1, n);
  const barW = Math.max(2.5, Math.min(22, slotW * 0.68));
  const maxLabels = width < 420 ? 5 : 7;
  const labelStep = Math.max(1, Math.ceil(n / maxLabels));

  const bars = [];
  const xLabels = [];
  rows.forEach((d, i) => {
    const cx = padL + i * slotW + slotW / 2;
    const x = cx - barW / 2;
    const cacheRead = Math.max(0, safeNumber(d.cacheRead));
    const uncached = Math.max(0, safeNumber(d.uncachedInput));
    const output = Math.max(0, safeNumber(d.outputTokens));
    const total = cacheRead + uncached + output;

    const hCache = (cacheRead / maxVal) * plotH;
    const hUncached = (uncached / maxVal) * plotH;
    const hOutput = (output / maxVal) * plotH;

    let curY = padT + plotH;
    const segs = [];
    if (hCache > 0.3) {
      curY -= hCache;
      segs.push(`<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hCache.toFixed(1)}" class="bar-cache" />`);
    }
    if (hUncached > 0.3) {
      curY -= hUncached;
      segs.push(`<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hUncached.toFixed(1)}" class="bar-uncached" />`);
    }
    if (hOutput > 0.3) {
      curY -= hOutput;
      segs.push(`<rect x="${x.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${hOutput.toFixed(1)}" rx="1.5" class="bar-output" />`);
    }

    const tip = {
      title: d.date,
      rows: [
        ['总 Token', formatTokens(Math.max(total, safeNumber(d.totalTokens)))],
        ['缓存读取', formatTokens(cacheRead)],
        ['未命中输入', formatTokens(uncached)],
        ['输出 Token', formatTokens(output)],
        ['缓存命中率', formatPercent(d.hitRate)],
        ['会话 / 请求', `${formatInt(d.sessions)} / ${formatInt(d.requests)}`],
        ...(safeNumber(d.coldMisses) > 0 ? [['冷未命中', `${formatInt(d.coldMisses)} 次`]] : []),
      ],
    };

    bars.push(
      `<g class="bar-col" ${tipAttr(tip)}><rect x="${(padL + i * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="bar-hit-area" />${segs.join('')}</g>`
    );

    if (i % labelStep === 0 || i === n - 1) {
      if (i !== n - 1 || (n - 1) % labelStep === 0 || (n - 1) % labelStep >= Math.ceil(labelStep * 0.5)) {
        xLabels.push(
          `<text x="${cx.toFixed(1)}" y="${height - 7}" text-anchor="middle" class="svg-axis-label">${escapeHtml(formatShortDate(d.date))}</text>`
        );
      }
    }
  });

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="每日消耗趋势图">${gridLines.join('')}${bars.join('')}${xLabels.join('')}</svg>`;
}

/**
 * 24-Hour Coding Rhythm Bar Chart (pure SVG)
 */
export function renderHourlyChartSvg(hourly = [], containerWidth = 380) {
  const byHour = Array.from({ length: 24 }, (_, hour) => {
    const found = (hourly || []).find((h) => Number(h.hour) === hour);
    return {
      hour,
      requests: safeNumber(found?.requests, 0),
      totalTokens: safeNumber(found?.totalTokens, 0),
    };
  });

  const maxReq = Math.max(1, ...byHour.map((h) => h.requests));
  const peakReq = Math.max(...byHour.map((h) => h.requests));

  const width = Math.max(300, Math.min(500, Math.round(safeNumber(containerWidth, 380))));
  const height = 204;
  const padL = 32;
  const padR = 8;
  const padT = 12;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const gridLines = [];
  for (let i = 0; i <= 2; i += 1) {
    const ratio = i / 2;
    const y = padT + plotH * (1 - ratio);
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="svg-grid" />`,
      `<text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="svg-axis-label">${i === 0 ? '0' : formatInt(Math.round(maxReq * ratio))}</text>`
    );
  }

  const slotW = plotW / 24;
  const barW = Math.max(4, Math.min(13, slotW * 0.64));
  const bars = [];
  const ticks = [0, 6, 12, 18, 23];

  for (const h of byHour) {
    const cx = padL + h.hour * slotW + slotW / 2;
    const x = cx - barW / 2;
    const barH = (h.requests / maxReq) * plotH;
    const y = padT + plotH - barH;
    const isPeak = peakReq > 0 && h.requests >= peakReq * 0.85;
    const hourStr = `${String(h.hour).padStart(2, '0')}:00`;
    const nextHourStr = `${String((h.hour + 1) % 24).padStart(2, '0')}:00`;
    const tip = {
      title: `${hourStr} - ${nextHourStr}`,
      rows: [
        ['请求数', `${formatInt(h.requests)} 次`],
        ['总 Token', formatTokens(h.totalTokens)],
      ],
    };

    bars.push(
      `<g class="bar-col" ${tipAttr(tip)}><rect x="${(padL + h.hour * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" class="bar-hit-area" />${barH > 0.4 ? `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="2" class="${isPeak ? 'bar-hour-peak' : 'bar-hour'}" />` : ''}</g>`
    );
  }

  const xLabels = ticks.map((hr) => {
    const cx = padL + hr * slotW + slotW / 2;
    return `<text x="${cx.toFixed(1)}" y="${height - 7}" text-anchor="middle" class="svg-axis-label">${String(hr).padStart(2, '0')}时</text>`;
  });

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="24 小时编码节律柱图">${gridLines.join('')}${bars.join('')}${xLabels.join('')}</svg>`;
}

/**
 * Multi-Model Donut Chart (pure SVG)
 */
export function renderModelDonutSvg(models = [], prefs = null) {
  const list = Array.isArray(models) ? models : [];
  if (list.length === 0) {
    return '<div class="empty-inline">暂无模型调用数据</div>';
  }

  const sorted = [...list]
    .map((m) => ({
      ...m,
      weight: Math.max(1, safeNumber(m.inputTokens) + safeNumber(m.outputTokens)),
    }))
    .sort((a, b) => b.weight - a.weight);

  const slices = [];
  const top = sorted.slice(0, 6);
  const rest = sorted.slice(6);
  for (let i = 0; i < top.length; i += 1) {
    slices.push({
      label: top[i].model,
      role: roleLabel(top[i].role),
      calls: safeNumber(top[i].calls),
      weight: top[i].weight,
      hitRate: safeNumber(top[i].hitRate),
      estimatedCostUsd: safeNumber(top[i].estimatedCostUsd, 0),
      color: DONUT_PALETTE[i % DONUT_PALETTE.length],
    });
  }
  if (rest.length > 0) {
    const restWeight = rest.reduce((s, m) => s + m.weight, 0);
    const restCalls = rest.reduce((s, m) => s + safeNumber(m.calls), 0);
    const restInput = rest.reduce((s, m) => s + safeNumber(m.inputTokens), 0);
    const restCache = rest.reduce((s, m) => s + safeNumber(m.cacheRead), 0);
    const restCost = rest.reduce((s, m) => s + safeNumber(m.estimatedCostUsd, 0), 0);
    slices.push({
      label: `其他 (${rest.length} 个)`,
      role: '汇总',
      calls: restCalls,
      weight: restWeight,
      hitRate: restInput > 0 ? restCache / restInput : 0,
      estimatedCostUsd: restCost,
      color: DONUT_PALETTE[6],
    });
  }

  const totalWeight = slices.reduce((s, x) => s + x.weight, 0) || 1;
  const totalCalls = slices.reduce((s, x) => s + x.calls, 0);
  const size = 184;
  const cx = size / 2;
  const cy = size / 2;
  const r = 66;
  const strokeW = 22;
  const circumference = 2 * Math.PI * r;

  let accOffset = 0;
  const arcs = slices.map((slice) => {
    const share = slice.weight / totalWeight;
    const dashLen = Math.max(1.5, share * circumference - (slices.length > 1 ? 2 : 0));
    const dashOffset = -accOffset;
    accOffset += share * circumference;
    const tip = {
      title: slice.label,
      rows: [
        ['角色', slice.role],
        ['Token 占比', `${formatTokens(slice.weight)} (${formatPercent(share)})`],
        ['调用次数', `${formatInt(slice.calls)} 次`],
        ['缓存命中率', formatPercent(slice.hitRate)],
        ...(prefs && slice.estimatedCostUsd > 0 ? [['等效费用', formatCost(slice.estimatedCostUsd, prefs)]] : []),
      ],
    };
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${slice.color}" stroke-width="${strokeW}" stroke-dasharray="${dashLen.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" class="donut-slice" ${tipAttr(tip)} />`;
  });

  const legendItems = slices.map((slice) => {
    const share = slice.weight / totalWeight;
    return `<div class="donut-legend-row"><span class="dot" style="background:${slice.color}"></span><span class="donut-legend-name" title="${escapeHtml(slice.label)}">${escapeHtml(slice.label)}</span><span class="donut-legend-role">${escapeHtml(slice.role)}</span><span class="donut-legend-val num">${formatPercent(share)}</span></div>`;
  });

  return `<div class="donut-layout"><svg class="donut-svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="多模型占比环形图"><circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--surface-2)" stroke-width="${strokeW}" />${arcs.join('')}<text x="${cx}" y="${cy - 4}" text-anchor="middle" class="donut-center-val num">${formatTokens(totalWeight)}</text><text x="${cx}" y="${cy + 14}" text-anchor="middle" class="donut-center-sub">${formatInt(totalCalls)} 次调用</text></svg><div class="donut-legend">${legendItems.join('')}</div></div>`;
}

/**
 * Dual-mode Turn-by-Turn Session Chart (Cache Hit Rate % OR Context Growth)
 * Marks cold-miss turns with high-contrast red dots.
 */
export function renderSessionTurnChartSvg(requests = [], mode = 'hitRate') {
  const list = Array.isArray(requests) ? requests : [];
  if (list.length === 0) {
    return '<div class="empty-inline">该会话暂无逐轮请求明细</div>';
  }

  const width = 760;
  const height = 204;
  const padL = 48;
  const padR = 16;
  const padT = 14;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const isHit = mode === 'hitRate';
  const values = list.map((req) => {
    if (isHit) return Math.max(0, Math.min(1, safeNumber(req.hitRate, 0))) * 100;
    const ctx = safeNumber(req.contextUsed, 0);
    if (ctx > 0) return ctx;
    return safeNumber(req.cacheRead, 0) + safeNumber(req.uncachedInput, 0);
  });

  const maxY = isHit ? 100 : Math.max(1000, ...values) * 1.1;

  const gridLines = [];
  const steps = isHit ? [0, 25, 50, 75, 100] : [0, 0.25, 0.5, 0.75, 1].map((r) => maxY * r);
  for (const val of steps) {
    const ratio = val / maxY;
    const y = padT + plotH * (1 - ratio);
    const label = isHit ? `${Math.round(val)}%` : (val === 0 ? '0' : formatTokens(val));
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="svg-grid" />`,
      `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="svg-axis-label">${label}</text>`
    );
  }

  const n = list.length;
  let sampledIndices;
  if (n <= 240) {
    sampledIndices = list.map((_, i) => i);
  } else {
    const stride = Math.ceil(n / 180);
    const keep = new Set([0, n - 1]);
    for (let i = 0; i < n; i += 1) {
      if (i % stride === 0 || list[i].coldMiss) keep.add(i);
    }
    sampledIndices = [...keep].sort((a, b) => a - b);
  }

  const pts = sampledIndices.map((idx) => {
    const req = list[idx];
    const x = n === 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW;
    const v = values[idx];
    const y = padT + plotH * (1 - Math.min(1, v / maxY));
    return { x, y, v, req, idx };
  });

  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaPath =
    pts.length > 1
      ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

  const labelStep = Math.max(1, Math.ceil(pts.length / 10));
  const xLabels = [];
  const dots = [];
  for (let pi = 0; pi < pts.length; pi += 1) {
    const p = pts[pi];
    const { req } = p;
    const turnNo = safeNumber(req.index, p.idx + 1);
    const miss = Boolean(req.coldMiss);
    const reason = miss ? missReasonInfo(req.missReason).label : '正常';
    const roleInfo = requestRoleInfo(req);
    const tip = {
      title: `第 #${turnNo} 轮 · ${req.model || '未知模型'}`,
      rows: [
        ['来源 / 角色', roleInfo.label],
        ['缓存命中率', formatPercent(req.hitRate)],
        ['上下文占用', safeNumber(req.contextUsed) > 0 ? formatTokens(req.contextUsed) : formatTokens(safeNumber(req.cacheRead) + safeNumber(req.uncachedInput))],
        ['未命中 / 缓存读', `${formatTokens(req.uncachedInput)} / ${formatTokens(req.cacheRead)}`],
        ['思考 / 输出', `${formatTokens(req.thinkingTokens)} / ${formatTokens(req.outputTokens)}`],
        ['首字 / 吞吐', `${formatMs(req.ttftMs)} · ${formatTps(req.tps)}`],
        ['状态', miss ? `冷未命中 (${reason})` : '命中良好'],
      ],
    };

    if (miss) {
      dots.push(
        `<g class="turn-point" ${tipAttr(tip)}><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="9" class="turn-miss-halo" /><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4.2" class="turn-miss-dot" /></g>`
      );
    } else {
      dots.push(
        `<g class="turn-point" ${tipAttr(tip)}><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="8" fill="transparent" /><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.1" class="${isHit ? 'turn-ok-dot' : 'turn-ctx-dot'}" /></g>`
      );
    }

    if (pi % labelStep === 0 || pi === pts.length - 1) {
      xLabels.push(
        `<text x="${p.x.toFixed(1)}" y="${height - 7}" text-anchor="middle" class="svg-axis-label">#${turnNo}</text>`
      );
    }
  }

  return `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="逐轮请求趋势图">${gridLines.join('')}${areaPath ? `<path d="${areaPath}" class="${isHit ? 'line-area-hit' : 'line-area-ctx'}" />` : ''}${n > 1 ? `<path d="${linePath}" class="${isHit ? 'line-stroke-hit' : 'line-stroke-ctx'}" />` : ''}${dots.join('')}${xLabels.join('')}</svg>`;
}

/**
 * Insights Card A: Dual-color horizontal split bar (Model Wait vs Tool Execution, pure SVG)
 */
export function renderTimingSplitSvg(timing = null) {
  const modelWaitMs = Math.max(0, safeNumber(timing?.modelWaitMs, 0));
  const toolExecMs = Math.max(0, safeNumber(timing?.toolExecMs, 0));
  const totalMs = modelWaitMs + toolExecMs;
  if (totalMs <= 0) {
    return '<div class="empty-inline">当前窗口暂无模型等待与工具耗时记录</div>';
  }

  const modelShare = timing?.modelShare !== undefined && Number.isFinite(Number(timing.modelShare))
    ? Math.max(0, Math.min(1, Number(timing.modelShare)))
    : modelWaitMs / totalMs;
  const toolShare = timing?.toolShare !== undefined && Number.isFinite(Number(timing.toolShare))
    ? Math.max(0, Math.min(1, Number(timing.toolShare)))
    : toolExecMs / totalMs;

  const W = 600;
  const H = 26;
  const barY = 3;
  const barH = 20;
  const both = modelWaitMs > 0 && toolExecMs > 0;
  const gap = both ? 4 : 0;
  const availW = W - gap;
  const minW = 8;
  const modelW = both
    ? Math.max(minW, Math.min(availW - minW, availW * modelShare))
    : modelWaitMs > 0
      ? W
      : 0;
  const toolW = both
    ? Math.max(minW, availW - modelW)
    : toolExecMs > 0
      ? W
      : 0;

  const segs = [];
  if (modelW > 0) {
    const tip = {
      title: '模型等待（首字 + 流式输出）',
      rows: [
        ['累计耗时', formatMs(modelWaitMs)],
        ['耗时占比', formatPercent(modelShare)],
      ],
    };
    segs.push(
      `<g class="stacked-seg" ${tipAttr(tip)}><rect x="0" y="${barY}" width="${modelW.toFixed(1)}" height="${barH}" rx="4" class="timing-bar-model" /></g>`
    );
  }
  if (toolW > 0) {
    const tx = modelW + gap;
    const tip = {
      title: '本地工具执行（并发区间合并）',
      rows: [
        ['累计耗时', formatMs(toolExecMs)],
        ['耗时占比', formatPercent(toolShare)],
      ],
    };
    segs.push(
      `<g class="stacked-seg" ${tipAttr(tip)}><rect x="${tx.toFixed(1)}" y="${barY}" width="${toolW.toFixed(1)}" height="${barH}" rx="4" class="timing-bar-tool" /></g>`
    );
  }

  return `<svg class="stacked-bar-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="模型等待与工具执行耗时占比"><rect x="0" y="${barY}" width="${W}" height="${barH}" rx="4" fill="var(--surface-2)" />${segs.join('')}</svg>`;
}

/**
 * Insights Card B: 7-segment horizontal stacked Context Mix bar (pure SVG)
 */
export function renderContextMixSvg(contextMix = null) {
  const categories = Array.isArray(contextMix?.categories) ? contextMix.categories : [];
  const positive = categories
    .map((c) => {
      const info = contextMixInfo(c?.key, c?.label);
      return {
        key: c?.key || 'other',
        label: info.label,
        color: info.color,
        tokensEst: Math.max(0, safeNumber(c?.tokensEst, 0)),
        share: Math.max(0, safeNumber(c?.share, 0)),
      };
    })
    .filter((c) => c.tokensEst > 0 || c.share > 0);

  const totalEst = Math.max(
    safeNumber(contextMix?.totalTokensEst, 0),
    positive.reduce((s, c) => s + c.tokensEst, 0)
  );
  if (positive.length === 0 || totalEst <= 0) {
    return '<div class="empty-inline">当前窗口暂无上下文构成估算数据</div>';
  }

  const sumShare = positive.reduce((s, c) => s + (c.share > 0 ? c.share : c.tokensEst / totalEst), 0) || 1;
  const W = 600;
  const H = 26;
  const barY = 3;
  const barH = 20;
  const n = positive.length;
  const gap = n > 1 ? 3 : 0;
  const availW = Math.max(0, W - gap * (n - 1));
  const minSegW = n > 0 ? Math.min(4, availW / n) : 0;
  const extraW = Math.max(0, availW - minSegW * n);

  let curX = 0;
  const segs = positive.map((cat, idx) => {
    const share = cat.share > 0 ? cat.share : cat.tokensEst / totalEst;
    const normShare = share / sumShare;
    const remainingGaps = gap * (n - 1 - idx);
    const maxAllowed = Math.max(minSegW, W - curX - remainingGaps - minSegW * (n - 1 - idx));
    const segW = idx === n - 1
      ? Math.max(0, W - curX)
      : Math.min(maxAllowed, minSegW + extraW * normShare);
    const x = curX;
    curX += segW + gap;
    const tip = {
      title: cat.label,
      rows: [
        ['估算 Token', formatTokens(cat.tokensEst)],
        ['上下文占比', formatPercent(share)],
      ],
    };
    return `<g class="stacked-seg" ${tipAttr(tip)}><rect x="${x.toFixed(1)}" y="${barY}" width="${segW.toFixed(1)}" height="${barH}" rx="3" fill="${cat.color}" class="ctx-mix-seg" /></g>`;
  });

  return `<svg class="stacked-bar-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="上下文构成 7 类堆叠占比">${segs.join('')}</svg>`;
}
