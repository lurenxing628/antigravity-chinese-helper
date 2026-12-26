import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  computeHeatmapLayout,
  getTip,
  releaseTipIds,
  renderContextMixSvg,
  renderDailyChartSvg,
  renderHeatmapSvg,
  renderHourlyChartSvg,
  renderModelDonutSvg,
  renderSessionTurnChartSvg,
  renderTimingSplitSvg,
  resetTipStore,
  tipStore,
} from '../plugins/antigravity-usage-hub/app-src/charts.js';
import {
  buildOverviewMarkdown,
  escapeHtml,
  evaluateBudgetStatus,
  formatCost,
  formatMs,
  formatPercent,
  formatTokens,
  formatTps,
  normalizePrefs,
  parseBudgetFormValues,
  requestRoleInfo,
  resolveHeatmapActiveDays,
} from '../plugins/antigravity-usage-hub/app-src/format.js';
import {
  renderBudgetBarHtml,
  renderInsightsTabHtml,
} from '../plugins/antigravity-usage-hub/app-src/insights.js';
import {
  App as Sep1865App,
  LATEST_PROTOCOL_VERSION,
} from '../plugins/antigravity-usage-hub/app-src/sep1865-client.js';
import {
  createOverviewSyncController,
  createPrefsSyncController,
  overviewCacheKey,
} from '../plugins/antigravity-usage-hub/app-src/state-sync.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PLUGIN_DIR = join(REPO_ROOT, 'plugins', 'antigravity-usage-hub');
const DIST_HTML_PATH = join(PLUGIN_DIR, 'dist', 'app.html');
const LOGO_SVG_PATH = join(PLUGIN_DIR, 'assets', 'logo.svg');
const MCP_SERVER_PATH = join(PLUGIN_DIR, 'mcp-server.mjs');
const PLUGIN_JSON_PATH = join(PLUGIN_DIR, 'plugin.json');
const MCP_CONFIG_PATH = join(PLUGIN_DIR, 'mcp_config.json');
const INSTALL_SCRIPT_PATH = join(REPO_ROOT, '安装用量大盘插件.command');

function createStdioMcpClient(command, args, { env } = {}) {
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const pending = new Map();
  let nextId = 1;

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nlIdx;
    while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        // Any non-JSON line on stdout violates MCP stdio spec!
        for (const [, p] of pending) {
          p.reject(new Error(`Non-JSON stdout line from MCP server: ${line}`));
        }
        pending.clear();
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });

  child.on('exit', (code, signal) => {
    for (const [, p] of pending) {
      p.reject(new Error(`MCP server exited early (code=${code}, signal=${signal}). stderr:\n${stderrBuf}`));
    }
    pending.clear();
  });

  function request(method, params = {}, timeoutMs = 15000) {
    const id = nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms. stderr:\n${stderrBuf}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolveReq(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      child.stdin.write(payload);
    });
  }

  function notify(method, params = {}) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    child.stdin.write(payload);
  }

  async function close() {
    if (child.exitCode === null && !child.killed) {
      child.stdin.end();
      await new Promise((r) => {
        const t = setTimeout(() => {
          child.kill('SIGTERM');
          r();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  return {
    request,
    notify,
    close,
    getStderr: () => stderrBuf,
  };
}

test('dist/app.html satisfies strict CSP default-src none, lean bundle budget, SEP-1865 protocol, theming, and responsive layout', () => {
  assert.ok(existsSync(DIST_HTML_PATH), 'plugins/antigravity-usage-hub/dist/app.html must exist');
  const html = readFileSync(DIST_HTML_PATH, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');

  assert.ok(bytes > 20_000, `dist/app.html unexpectedly small (${bytes} bytes)`);
  assert.ok(bytes <= 125 * 1024, `dist/app.html must stay <= 125 KiB (${bytes} bytes)`);

  // Strict CSP: zero external scripts, links, CSS imports, or remote urls
  assert.doesNotMatch(html, /<script[^>]+src=/i, 'must not contain external <script src>');
  assert.doesNotMatch(html, /<link[^>]+href=/i, 'must not contain external <link href>');
  assert.doesNotMatch(html, /@import\s+url\(/i, 'must not contain CSS @import url(...)');
  assert.doesNotMatch(html, /url\(\s*['"]?https?:/i, 'must not contain remote CSS url(http...)');
  assert.doesNotMatch(html, /<img[^>]+src=['"]https?:/i, 'must not contain external <img src="http...">');

  // SEP-1865 protocol markers (lightweight zero-dep client)
  for (const marker of [
    'ui/initialize',
    'ui/notifications/initialized',
    'ui/notifications/tool-input',
    'ui/notifications/tool-result',
    'ui/notifications/tool-cancelled',
    'ui/notifications/host-context-changed',
    'ui/notifications/size-changed',
    'tools/call',
    'ui/message',
    'ping',
  ]) {
    assert.ok(html.includes(marker), `must bundle SEP-1865 protocol method: ${marker}`);
  }

  // Antigravity host theme variables & light/dark fallbacks
  for (const cssVar of [
    '--color-background-primary',
    '--color-background-secondary',
    '--color-background-tertiary',
    '--color-text-primary',
    '--color-text-secondary',
    '--color-text-tertiary',
    '--color-border-primary',
    '--color-border-secondary',
    '--color-text-info',
    '--color-text-success',
    '--color-text-warning',
    '--color-text-danger',
    '--font-sans',
  ]) {
    assert.ok(html.includes(cssVar), `missing Antigravity host CSS variable ${cssVar}`);
  }
  assert.match(html, /\[data-theme=["']?dark["']?\]/, 'must include explicit dark theme fallback');
  assert.ok(html.includes('tabular-nums'), 'must use tabular-nums for numeric alignment');

  // Responsive breakpoints (Side Pane 360px+ -> Medium 620px+ -> Charts 900px+ -> Wide 980px+ / 1220px+)
  assert.match(html, /@media\s*\(min-width:\s*620px\)/);
  assert.match(html, /@media\s*\(min-width:\s*900px\)/);
  assert.match(html, /@media\s*\(min-width:\s*980px\)/);
  assert.match(html, /@media\s*\(min-width:\s*1220px\)/);
  assert.ok(html.includes('等效 API 花费'), 'Overview must prominently display equivalent API spend KPI card');
  assert.doesNotMatch(html, /\.heatmap-svg\{[^}]*max-width:\s*720px/, 'heatmap-svg must not cap max-width at 720px');

  // Key 6-tab UI features, skeleton, SWR sync indicator, partial shell & tool contracts
  for (const token of [
    'skel-page',
    '同步中…',
    'hub-topbar',
    'hub-tabs',
    'hub-content',
    'data-tip-id',
    '总览与热力图',
    '缓存诊断',
    '效能体检',
    '模型与后台',
    '项目归属',
    '会话与逐轮请求',
    '币种切换',
    '预算与提醒',
    '等效 API',
    '相当于多聊约',
    '模型等待 vs 工具执行耗时',
    '上下文构成拆解',
    '思考投入比',
    '工具重试死循环告警',
    '健康，未检测到连续重试死循环',
    'get_analytics_overview',
    'list_analytics_sessions',
    'get_session_detail',
    'refresh_analytics_cache',
    'save_usage_prefs',
    '缓存命中率 %',
    '上下文增长',
  ]) {
    assert.ok(html.includes(token), `dist/app.html missing expected feature/contract token: ${token}`);
  }

  // Inline <script> must parse cleanly with zero syntax errors
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, 'dist/app.html must contain exactly one inline <script>');
  assert.doesNotThrow(
    () => new vm.Script(scriptMatches[0][1], { filename: 'dist/app.html#inline-script' }),
    'inline script bundle must be syntactically valid JS'
  );
});

test('assets/logo.svg and installer script exist and meet packaging invariants', () => {
  assert.ok(existsSync(LOGO_SVG_PATH), 'assets/logo.svg must exist');
  const svg = readFileSync(LOGO_SVG_PATH, 'utf8');
  assert.match(svg, /<svg[^>]+viewBox="0 0 128 128"/);
  assert.doesNotMatch(svg, /(?:href=|src=|url\()\s*['"]?https?:/i, 'logo.svg must be 100% self-contained without external URLs');

  assert.ok(existsSync(INSTALL_SCRIPT_PATH), '安装用量大盘插件.command must exist');
  const st = statSync(INSTALL_SCRIPT_PATH);
  assert.ok((st.mode & 0o111) !== 0, '安装用量大盘插件.command must be executable');
  const script = readFileSync(INSTALL_SCRIPT_PATH, 'utf8');
  assert.ok(script.includes('analytics-ledger.mjs'), 'installer must bundle analytics-ledger.mjs');
  assert.ok(script.includes('cli-hud-proto.mjs'), 'installer must bundle cli-hud-proto.mjs');
  assert.ok(script.includes('bin/start-server'), 'installer must generate executable bin/start-server');
  assert.ok(script.includes('RefreshMcpServers'), 'installer must support RefreshMcpServers');
});

test('pure SVG chart renderers and formatters handle full data and edge cases cleanly', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(12500), '12.5K');
  assert.equal(formatTokens(3_820_000), '3.82M');
  assert.equal(formatPercent(0.8667), '86.7%');
  assert.equal(formatMs(1450), '1.45s');
  assert.equal(formatTps(42.34), '42.3 tok/s');
  assert.equal(escapeHtml('<script>"x"&\'y\'</script>'), '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');

  const heatmap = Array.from({ length: 112 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 8, 6 + i));
    return {
      date: d.toISOString().slice(0, 10),
      totalTokens: i * 10000,
      requests: i % 15,
      level: i % 5,
    };
  });
  const hmSvg = renderHeatmapSvg(heatmap);
  assert.match(hmSvg, /<svg[^>]+class="heatmap-svg"/);
  assert.match(hmSvg, /hm-l4/);

  const dailySvg = renderDailyChartSvg([
    { date: '2026-12-25', sessions: 3, requests: 20, totalTokens: 500000, uncachedInput: 50000, cacheRead: 400000, outputTokens: 50000, hitRate: 0.889, coldMisses: 1 },
    { date: '2026-12-26', sessions: 4, requests: 35, totalTokens: 900000, uncachedInput: 100000, cacheRead: 700000, outputTokens: 100000, hitRate: 0.875, coldMisses: 2 },
  ]);
  assert.match(dailySvg, /bar-cache/);
  assert.match(dailySvg, /bar-uncached/);
  assert.match(dailySvg, /bar-output/);

  const hourlySvg = renderHourlyChartSvg([
    { hour: 10, requests: 12, totalTokens: 200000 },
    { hour: 21, requests: 40, totalTokens: 850000 },
  ]);
  assert.match(hourlySvg, /bar-hour-peak/);
  assert.match(hourlySvg, /00时/);
  assert.match(hourlySvg, /23时/);

  const donutSvg = renderModelDonutSvg([
    { model: 'Gemini 2.5 Pro', role: 'main', calls: 120, inputTokens: 8000000, cacheRead: 7000000, outputTokens: 500000, hitRate: 0.875 },
    { model: 'Gemini Flash', role: 'background', calls: 50, inputTokens: 1000000, cacheRead: 600000, outputTokens: 100000, hitRate: 0.6 },
  ]);
  assert.match(donutSvg, /donut-slice/);
  assert.match(donutSvg, /Gemini 2\.5 Pro/);

  const reqs = [
    { index: 1, source: 'main', model: 'Gemini 2.5 Pro', hitRate: 0.0, contextUsed: 12000, uncachedInput: 12000, cacheRead: 0, outputTokens: 800, thinkingTokens: 200, ttftMs: 1200, tps: 50, coldMiss: true, missReason: 'cold-start' },
    { index: 2, source: 'main', model: 'Gemini 2.5 Pro', hitRate: 0.92, contextUsed: 18000, uncachedInput: 1440, cacheRead: 16560, outputTokens: 1200, thinkingTokens: 300, ttftMs: 900, tps: 55, coldMiss: false, missReason: null },
  ];
  const turnHitSvg = renderSessionTurnChartSvg(reqs, 'hitRate');
  assert.match(turnHitSvg, /line-stroke-hit/);
  assert.match(turnHitSvg, /turn-miss-dot/);

  const turnCtxSvg = renderSessionTurnChartSvg(reqs, 'context');
  assert.match(turnCtxSvg, /line-stroke-ctx/);
  assert.match(turnCtxSvg, /turn-miss-dot/);

  const md = buildOverviewMarkdown({
    generatedAt: 1735211000000,
    scanMs: 35,
    range: '30d',
    source: 'all',
    kpis: {
      sessions: 10,
      requests: 100,
      totalTokens: 2_000_000,
      inputTokens: 1_800_000,
      uncachedInput: 200_000,
      cacheRead: 1_600_000,
      cacheWrite: 0,
      outputTokens: 200_000,
      thinkingTokens: 50_000,
      cacheHitRate: 0.8889,
      cacheGrade: 'A',
      savedTokens: 1_600_000,
      avgTtftMs: 1100,
      avgTps: 46.5,
      coldMissCount: 4,
      subagentShare: 0.25,
      activeDays: 8,
      currentStreak: 3,
      longestStreak: 5,
    },
    cacheAudit: { coldMissByReason: { 'cold-start': 4 }, tips: ['保持同模型连续对话'] },
    models: [{ model: 'Gemini 2.5 Pro', role: 'main', calls: 80, inputTokens: 1_500_000, hitRate: 0.9, thinkingTokens: 40_000, outputTokens: 160_000, avgTtftMs: 1100, avgTps: 48 }],
    projects: [{ project: 'antigravity-chinese-helper', sessions: 6, requests: 60, totalTokens: 1_200_000, hitRate: 0.91 }],
  });
  assert.match(md, /# Antigravity 用量与缓存简报/);
  assert.match(md, /88\.9%/);
  assert.match(md, /antigravity-chinese-helper/);

  // P1 #1 regression: requestRoleInfo distinguishes main / compaction / background / subagent even with legacy pseudo agentName
  assert.deepEqual(
    requestRoleInfo({ kind: 'chat', role: 'main', source: 'desktop', agentName: 'main' }),
    { label: '主智能体 · Desktop', tone: 'info' }
  );
  assert.deepEqual(
    requestRoleInfo({ kind: 'chat', role: 'main', source: 'cli', agentName: 'main' }),
    { label: '主智能体 · CLI', tone: 'info' }
  );
  assert.deepEqual(
    requestRoleInfo({ kind: 'compaction', role: 'background', source: 'desktop', agentName: 'compaction' }),
    { label: '压缩调用', tone: 'cyan' }
  );
  assert.deepEqual(
    requestRoleInfo({ kind: 'background', role: 'background', source: 'desktop' }),
    { label: '后台调用', tone: 'muted' }
  );
  assert.deepEqual(
    requestRoleInfo({ kind: 'chat', role: 'subagent', source: 'cli', agentName: 'r6-closure-1' }),
    { label: '子代理 · r6-closure-1', tone: 'purple' }
  );

  // P1 #8 regression: 16-week heatmap active days must not conflict with narrow range activeDays
  assert.equal(
    resolveHeatmapActiveDays({
      kpis: { activeDays: 1, heatmapActiveDays: 42 },
      heatmap: [{ date: '2026-12-26', requests: 5, totalTokens: 1000 }],
    }),
    42
  );
  assert.equal(
    resolveHeatmapActiveDays({
      kpis: { activeDays: 1 },
      heatmap: [
        { date: '2026-12-24', requests: 0, totalTokens: 0 },
        { date: '2026-12-25', requests: 2, totalTokens: 500 },
        { date: '2026-12-26', requests: 5, totalTokens: 1000 },
      ],
    }),
    2
  );

  // P2 #5 regression: malformed date fallback in daily chart is HTML-escaped
  const xssDailySvg = renderDailyChartSvg([
    { date: '<script>alert(1)</script>', sessions: 1, requests: 1, totalTokens: 100, uncachedInput: 100, cacheRead: 0, outputTokens: 0, hitRate: 0, coldMisses: 0 },
  ]);
  assert.doesNotMatch(xssDailySvg, /<script>alert\(1\)<\/script>/);
  assert.match(xssDailySvg, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('52-week width-adaptive heatmap fills 100% width with square cells at 360px, 720px, and 1280px, and uses tipStore without JSON attributes', () => {
  const heatmap364 = Array.from({ length: 364 }, (_, i) => {
    const d = new Date(Date.UTC(2025, 11, 28 + i)); // 52 full weeks ending Saturday
    return {
      date: d.toISOString().slice(0, 10),
      totalTokens: i % 3 === 0 ? 0 : (i + 1) * 5000,
      requests: i % 3 === 0 ? 0 : (i % 12) + 1,
      level: i % 3 === 0 ? 0 : (i % 4) + 1,
    };
  });

  // 1. 360px narrow side pane (~18-20 weeks, >=96% fill, square cells)
  resetTipStore();
  const l360 = computeHeatmapLayout(heatmap364, 360);
  const svg360 = renderHeatmapSvg(heatmap364, 360);
  assert.ok(l360.numCols >= 18 && l360.numCols <= 22, `360px expected 18-22 cols, got ${l360.numCols}`);
  assert.ok(l360.cellSize >= 10 && l360.cellSize <= 20, `360px cellSize out of bounds: ${l360.cellSize}`);
  assert.ok(l360.svgWidth / 360 >= 0.96 && l360.svgWidth <= 360.5, `360px fill ratio suboptimal: ${l360.svgWidth}/360`);
  assert.match(svg360, new RegExp(`data-visible-weeks="${l360.numCols}"`));

  // 2. 720px medium pane (~40-44 weeks, >=96% fill)
  const l720 = computeHeatmapLayout(heatmap364, 720);
  const svg720 = renderHeatmapSvg(heatmap364, 720);
  assert.ok(l720.numCols >= 38 && l720.numCols <= 46, `720px expected 38-46 cols, got ${l720.numCols}`);
  assert.ok(l720.cellSize >= 10 && l720.cellSize <= 20, `720px cellSize out of bounds: ${l720.cellSize}`);
  assert.ok(l720.svgWidth / 720 >= 0.96 && l720.svgWidth <= 720.5, `720px fill ratio suboptimal: ${l720.svgWidth}/720`);
  assert.match(svg720, new RegExp(`data-visible-weeks="${l720.numCols}"`));

  // 3. 1280px wide full page (full 52 weeks, >=96% fill, square cells <= 20px)
  resetTipStore();
  const l1280 = computeHeatmapLayout(heatmap364, 1280);
  const svg1280 = renderHeatmapSvg(heatmap364, 1280);
  assert.equal(l1280.numCols, 52, '1280px must show full 52 weeks');
  assert.ok(l1280.cellSize >= 10 && l1280.cellSize <= 20, `1280px cellSize out of bounds: ${l1280.cellSize}`);
  assert.ok(l1280.svgWidth / 1280 >= 0.96 && l1280.svgWidth <= 1280.5, `1280px fill ratio suboptimal: ${l1280.svgWidth}/1280`);
  // Verify square cells (width === height)
  const rectMatch = svg1280.match(/<rect[^>]+width="([^"]+)"[^>]+height="([^"]+)"/);
  assert.ok(rectMatch, 'heatmap must render <rect> cells');
  assert.equal(rectMatch[1], rectMatch[2], 'heatmap cells must be exact squares');

  // 4. tipStore zero-JSON serialization check across all charts
  const dailySvg = renderDailyChartSvg([
    { date: '2026-12-26', sessions: 2, requests: 10, totalTokens: 200000, cacheRead: 160000, uncachedInput: 20000, outputTokens: 20000, hitRate: 0.88, coldMisses: 0 },
  ], 700);
  const hourlySvg = renderHourlyChartSvg([{ hour: 14, requests: 15, totalTokens: 300000 }], 420);
  const donutSvg = renderModelDonutSvg([{ model: 'Gemini 2.5 Pro', role: 'main', calls: 10, inputTokens: 100000, outputTokens: 20000, hitRate: 0.85 }]);
  const turnSvg = renderSessionTurnChartSvg([{ index: 1, model: 'Gemini 2.5 Pro', hitRate: 0.9, contextUsed: 50000, uncachedInput: 5000, cacheRead: 45000, outputTokens: 1000, thinkingTokens: 200, ttftMs: 800, tps: 50, coldMiss: false }], 'hitRate');

  for (const [name, svg] of [['heatmap', svg1280], ['daily', dailySvg], ['hourly', hourlySvg], ['donut', donutSvg], ['turn', turnSvg]]) {
    assert.doesNotMatch(svg, /\bdata-tip="/, `${name} SVG must not serialize JSON into data-tip attribute`);
    assert.match(svg, /\bdata-tip-id="\d+"/, `${name} SVG must use integer data-tip-id referencing tipStore`);
  }

  const tip0 = getTip(0);
  assert.ok(tip0 && typeof tip0.title === 'string' && Array.isArray(tip0.rows), 'tipStore must resolve integer id to payload');

  // 5. Slot release & reuse avoids memory leak on ResizeObserver redraws without breaking sibling tips
  const dailyIdMatch = dailySvg.match(/data-tip-id="(\d+)"/);
  assert.ok(dailyIdMatch);
  const dailyTipId = Number(dailyIdMatch[1]);
  const sizeBefore = tipStore.length;
  const hmIds = [...svg1280.matchAll(/data-tip-id="(\d+)"/g)].map((m) => Number(m[1]));
  releaseTipIds(hmIds);
  renderHeatmapSvg(heatmap364, 720);
  assert.equal(tipStore.length, sizeBefore, 're-rendering smaller heatmap after releaseTipIds must reuse slots without growing tipStore');
  assert.equal(getTip(dailyTipId)?.title, '2026-12-26', 'sibling daily chart tip must remain intact after heatmap redraw');

  // 6. Legacy 112-day heatmap compatibility
  const hm112 = heatmap364.slice(-112);
  const l112 = computeHeatmapLayout(hm112, 1280);
  assert.equal(l112.numCols, 16, '112-day legacy input must still render 16 weeks cleanly');
});

test('currency formatting, prefs normalization, and soft budget 80%/100% status transitions', () => {
  // Prefs normalization & defaults
  assert.deepEqual(normalizePrefs(null), {
    currency: 'USD',
    usdToCny: 7.2,
    dailyBudgetTokens: 0,
    dailyBudgetUsd: 0,
    fiveHourBudgetTokens: 0,
  });
  assert.deepEqual(
    normalizePrefs({
      currency: 'EUR',
      usdToCny: -3,
      dailyBudgetTokens: -100,
      dailyBudgetUsd: 12.5,
      fiveHourBudgetTokens: 5_000_000,
    }),
    {
      currency: 'USD',
      usdToCny: 7.2,
      dailyBudgetTokens: 0,
      dailyBudgetUsd: 12.5,
      fiveHourBudgetTokens: 5_000_000,
    }
  );

  // USD & CNY formatting
  assert.equal(formatCost(0, { currency: 'USD' }), '$0.00');
  assert.equal(formatCost(0.003, { currency: 'USD' }), '<$0.01');
  assert.equal(formatCost(12.345, { currency: 'USD' }), '$12.35');
  assert.equal(formatCost(256.78, { currency: 'USD' }), '$256.8');
  assert.equal(formatCost(1234.56, { currency: 'USD' }), '$1,235');
  assert.equal(formatCost(0, { currency: 'CNY', usdToCny: 7.2 }), '¥0.00');
  assert.equal(formatCost(10, { currency: 'CNY', usdToCny: 7.2 }), '¥72.00');
  assert.equal(formatCost(20, { currency: 'CNY', usdToCny: 7.2 }), '¥144.0');
  assert.equal(formatCost(200, { currency: 'CNY', usdToCny: 7.2 }), '¥1,440');

  // Budget status: unconfigured
  const emptyStatus = evaluateBudgetStatus(
    { todayTokens: 1_500_000, todayCostUsd: 2.5, fiveHourTokens: 500_000, fiveHourCostUsd: 0.9 },
    { currency: 'USD' }
  );
  assert.equal(emptyStatus.hasBudget, false);
  const emptyHtml = renderBudgetBarHtml(
    { todayTokens: 1_500_000, todayCostUsd: 2.5, fiveHourTokens: 500_000, fiveHourCostUsd: 0.9 },
    { currency: 'USD' }
  );
  assert.match(emptyHtml, /设置每日 \/ 5 小时软预算/);
  assert.doesNotMatch(emptyHtml, /class="budget-editor"/);

  // Inline editor renders currency-aware label
  const editorCnyHtml = renderBudgetBarHtml(
    { todayTokens: 0, todayCostUsd: 0, fiveHourTokens: 0, fiveHourCostUsd: 0 },
    { currency: 'CNY', usdToCny: 7.2, dailyBudgetUsd: 10 },
    { editorOpen: true }
  );
  assert.match(editorCnyHtml, /今日费用上限 \(¥ CNY\)/);
  assert.match(editorCnyHtml, /value="72"/);

  // <80% green (good)
  const goodStatus = evaluateBudgetStatus(
    { todayTokens: 7_900_000, todayCostUsd: 7.9, fiveHourTokens: 3_000_000, fiveHourCostUsd: 3 },
    { currency: 'USD', dailyBudgetUsd: 10, dailyBudgetTokens: 10_000_000, fiveHourBudgetTokens: 5_000_000 }
  );
  assert.equal(goodStatus.hasBudget, true);
  assert.equal(goodStatus.worstTone, 'good');
  assert.ok(goodStatus.items.every((m) => m.tone === 'good'));
  const goodHtml = renderBudgetBarHtml(
    { todayTokens: 7_900_000, todayCostUsd: 7.9, fiveHourTokens: 3_000_000, fiveHourCostUsd: 3 },
    { currency: 'USD', dailyBudgetUsd: 10 }
  );
  assert.match(goodHtml, /budget-fill-good/);
  assert.match(goodHtml, /预算正常/);

  // 80-99% amber (warn)
  const warnStatus = evaluateBudgetStatus(
    { todayTokens: 8_500_000, todayCostUsd: 8.0, fiveHourTokens: 2_000_000, fiveHourCostUsd: 2 },
    { currency: 'USD', dailyBudgetUsd: 10, dailyBudgetTokens: 10_000_000, fiveHourBudgetTokens: 5_000_000 }
  );
  assert.equal(warnStatus.worstTone, 'warn');
  assert.equal(warnStatus.items.find((m) => m.id === 'daily-cost')?.tone, 'warn');
  assert.equal(warnStatus.items.find((m) => m.id === 'daily-tokens')?.tone, 'warn');
  assert.equal(warnStatus.items.find((m) => m.id === 'five-hour-tokens')?.tone, 'good');
  const warnHtml = renderBudgetBarHtml(
    { todayTokens: 8_500_000, todayCostUsd: 8.0, fiveHourTokens: 2_000_000, fiveHourCostUsd: 2 },
    { currency: 'USD', dailyBudgetUsd: 10 }
  );
  assert.match(warnHtml, /budget-fill-warn/);
  assert.match(warnHtml, /接近上限/);

  // >=100% red (danger) with bar width capped at 100%
  const dangerStatus = evaluateBudgetStatus(
    { todayTokens: 13_500_000, todayCostUsd: 10.0, fiveHourTokens: 6_250_000, fiveHourCostUsd: 5 },
    { currency: 'CNY', usdToCny: 7.2, dailyBudgetUsd: 10, dailyBudgetTokens: 10_000_000, fiveHourBudgetTokens: 5_000_000 }
  );
  assert.equal(dangerStatus.worstTone, 'danger');
  assert.equal(dangerStatus.items.find((m) => m.id === 'daily-cost')?.tone, 'danger');
  assert.equal(dangerStatus.items.find((m) => m.id === 'daily-tokens')?.pct, 100);
  assert.ok(dangerStatus.items.find((m) => m.id === 'daily-tokens')?.rawPct > 130);
  const dangerHtml = renderBudgetBarHtml(
    { todayTokens: 13_500_000, todayCostUsd: 10.0, fiveHourTokens: 6_250_000, fiveHourCostUsd: 5 },
    { currency: 'CNY', usdToCny: 7.2, dailyBudgetUsd: 10, fiveHourBudgetTokens: 5_000_000 }
  );
  assert.match(dangerHtml, /budget-fill-danger/);
  assert.match(dangerHtml, /已超限/);
  assert.match(dangerHtml, /¥72\.00/);

  // Markdown export reflects selected currency & extra turns
  const mdCny = buildOverviewMarkdown(
    {
      generatedAt: 1735211000000,
      scanMs: 18,
      range: '7d',
      source: 'all',
      kpis: {
        sessions: 2,
        requests: 20,
        totalTokens: 1_000_000,
        cacheRead: 800_000,
        uncachedInput: 100_000,
        cacheWrite: 0,
        outputTokens: 100_000,
        thinkingTokens: 20_000,
        cacheHitRate: 0.889,
        cacheGrade: 'A',
        savedTokens: 800_000,
        estimatedCostUsd: 10,
        cacheSavedUsd: 25,
        equivalentExtraTurns: 18,
      },
    },
    { currency: 'CNY', usdToCny: 7.2 }
  );
  assert.match(mdCny, /¥72\.00/);
  assert.match(mdCny, /¥180\.0/);
  assert.match(mdCny, /相当于多聊约 18 轮/);
});

test('Insights tab renders all 4 cards and pure SVGs in empty & full states with tipStore and strict XSS escaping', () => {
  // 1. Empty / healthy state
  resetTipStore();
  assert.match(renderTimingSplitSvg(null), /empty-inline/);
  assert.match(renderContextMixSvg(null), /empty-inline/);
  const emptyInsightsHtml = renderInsightsTabHtml(null);
  for (const card of ['timing', 'context-mix', 'thinking-roi', 'retry-loops']) {
    assert.match(emptyInsightsHtml, new RegExp(`data-insight-card="${card}"`), `missing card ${card} in empty state`);
  }
  assert.match(emptyInsightsHtml, /健康，未检测到连续重试死循环/);
  assert.match(emptyInsightsHtml, /health-ok-box/);
  assert.match(emptyInsightsHtml, /思考节奏健康/);

  // 2. Full state with pure SVG, tipStore, high error rate badge, retry loop drilldown, and XSS payload
  resetTipStore();
  const fullInsights = {
    timing: {
      modelWaitMs: 68_000,
      toolExecMs: 32_000,
      modelShare: 0.68,
      toolShare: 0.32,
      slowestTools: [
        { tool: 'run_command', calls: 24, avgMs: 950, p90Ms: 2400, totalMs: 22_800, errors: 6, errorRate: 0.25 },
        { tool: '<img src=x onerror=alert(1)>', calls: 5, avgMs: 200, p90Ms: 300, totalMs: 1_000, errors: 0, errorRate: 0 },
      ],
    },
    contextMix: {
      totalTokensEst: 1_000_000,
      categories: [
        { key: 'toolOutputs', label: '工具输出', tokensEst: 420_000, share: 0.42 },
        { key: 'assistantReplies', label: '助手回复', tokensEst: 180_000, share: 0.18 },
        { key: 'thinking', label: '深度思考', tokensEst: 140_000, share: 0.14 },
        { key: 'userMessages', label: '用户输入', tokensEst: 80_000, share: 0.08 },
        { key: 'systemAndTools', label: '系统与工具定义', tokensEst: 110_000, share: 0.11 },
        { key: 'compactionSummaries', label: '压缩摘要', tokensEst: 40_000, share: 0.04 },
        { key: 'subagentNotices', label: '子代理同步', tokensEst: 30_000, share: 0.03 },
      ],
    },
    thinkingRoi: {
      totalThinkingTokens: 250_000,
      totalOutputTokens: 500_000,
      thinkingShare: 0.5,
      overthinkSteps: 7,
      byModel: [
        {
          model: 'Gemini 4 Neon',
          calls: 80,
          thinkingCalls: 64,
          triggerRate: 0.8,
          thinkingTokens: 250_000,
          outputTokens: 100_000,
          ratio: 2.5,
          overthinkSteps: 7,
        },
      ],
    },
    retryLoops: {
      loopCount: 3,
      wastedSteps: 11,
      wastedTokensEst: 185_000,
      sessions: [
        {
          id: 'sess-loop-1',
          title: '<script>alert(1)</script>构建报错循环',
          source: 'cli',
          tool: 'run_command',
          maxStreak: 5,
          loopCount: 2,
          wastedSteps: 8,
          wastedTokensEst: 140_000,
          lastModifiedMs: Date.now() - 120_000,
        },
      ],
    },
  };

  const timingSvg = renderTimingSplitSvg(fullInsights.timing);
  assert.match(timingSvg, /<svg[^>]+class="stacked-bar-svg"/);
  assert.match(timingSvg, /timing-bar-model/);
  assert.match(timingSvg, /timing-bar-tool/);
  assert.doesNotMatch(timingSvg, /\bdata-tip="/);
  assert.match(timingSvg, /\bdata-tip-id="\d+"/);

  const ctxSvg = renderContextMixSvg(fullInsights.contextMix);
  assert.match(ctxSvg, /<svg[^>]+class="stacked-bar-svg"/);
  assert.equal((ctxSvg.match(/class="ctx-mix-seg"/g) || []).length, 7, 'context mix SVG must render 7 stacked segments');
  assert.doesNotMatch(ctxSvg, /\bdata-tip="/);
  assert.match(ctxSvg, /\bdata-tip-id="\d+"/);

  resetTipStore();
  const fullHtml = renderInsightsTabHtml(fullInsights);
  assert.doesNotMatch(fullHtml, /\bdata-tip="/, 'Insights tab must not serialize JSON into data-tip');
  assert.match(fullHtml, /badge-danger[^>]*>25\.0%</, 'high tool error rate must be highlighted in red');
  assert.match(fullHtml, /过度思考 7 步/);
  assert.match(fullHtml, /2\.50x/);
  assert.match(fullHtml, /health-warn-box/);
  assert.match(fullHtml, />185K</);
  assert.match(fullHtml, /data-action="open-session"[^>]*data-id="sess-loop-1"[^>]*data-source="cli"/);

  // All 7 context mix legend labels present & tips resolve via tipStore
  for (const label of ['工具输出', '助手回复', '深度思考', '用户输入', '系统与工具定义', '压缩摘要', '子代理同步']) {
    assert.ok(fullHtml.includes(label), `Insights context mix missing label: ${label}`);
  }
  const tipIds = [...fullHtml.matchAll(/data-tip-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(tipIds.length >= 9, `expected >= 9 tipStore entries across timing + context mix, got ${tipIds.length}`);
  assert.ok(getTip(tipIds[0])?.title, 'registered tipStore id must resolve cleanly');

  // Strict XSS escaping
  assert.doesNotMatch(fullHtml, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(fullHtml, /<img src=x onerror=alert\(1\)>/);
  assert.match(fullHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(fullHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('review P1 #2/#3 + P2 #1/#4 regressions: prefs rollback & partial patch, strict budget validation, usdToCny bounds, and extreme SVG bar bounds', async () => {
  // P2 #1: usdToCny inclusive bounds [0.01, 1000]
  assert.equal(normalizePrefs({ usdToCny: 0.01 }).usdToCny, 0.01);
  assert.equal(normalizePrefs({ usdToCny: 1000 }).usdToCny, 1000);
  assert.equal(normalizePrefs({ usdToCny: 0.009 }).usdToCny, 7.2);
  assert.equal(normalizePrefs({ usdToCny: 1000.01 }).usdToCny, 7.2);

  // P1 #3: strict budget input validation
  const usdPrefs = { currency: 'USD', usdToCny: 7.2 };
  const cnyPrefs = { currency: 'CNY', usdToCny: 7.2 };

  assert.equal(parseBudgetFormValues({ costRaw: '', costBadInput: true }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ costRaw: '-50' }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ costRaw: 'abc' }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ costRaw: '1e13' }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ dailyTokensRaw: '2e9' }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ fiveHourTokensRaw: '-1' }, usdPrefs).ok, false);
  assert.equal(parseBudgetFormValues({ costRaw: '0.0001' }, cnyPrefs).ok, false, 'tiny CNY rounding to 0 USD must be rejected');

  const clearParsed = parseBudgetFormValues({ costRaw: '', dailyTokensRaw: '0', fiveHourTokensRaw: '' }, usdPrefs);
  assert.deepEqual(clearParsed, {
    ok: true,
    patch: { dailyBudgetUsd: 0, dailyBudgetTokens: 0, fiveHourBudgetTokens: 0 },
  });

  const validCny = parseBudgetFormValues(
    { costRaw: '72', dailyTokensRaw: '12.5', fiveHourTokensRaw: '3' },
    cnyPrefs
  );
  assert.deepEqual(validCny, {
    ok: true,
    patch: { dailyBudgetUsd: 10, dailyBudgetTokens: 12_500_000, fiveHourBudgetTokens: 3_000_000 },
  });

  // P1 #2: partial patch & full rollback on save_usage_prefs failure
  const calls = [];
  const toasts = [];
  const phases = [];
  const storedCurrencies = [];
  const cacheMap = new Map([
    ['30d:all', { prefs: { currency: 'USD', usdToCny: 7.2, dailyBudgetUsd: 10, dailyBudgetTokens: 0, fiveHourBudgetTokens: 0 } }],
  ]);
  const st = {
    prefs: normalizePrefs({ currency: 'USD' }),
    overview: cacheMap.get('30d:all'),
    budgetEditorOpen: true,
    budgetSaving: false,
  };

  let nextBehavior = 'merge-disk-budget';
  const prefsCtrl = createPrefsSyncController({
    getState: () => st,
    onToast: (msg) => toasts.push(msg),
    saveCurrencyStorage: (c) => storedCurrencies.push(c),
    syncCachePrefs: (p) => {
      st.overview.prefs = { ...p };
      for (const ov of cacheMap.values()) ov.prefs = { ...p };
    },
    onPrefsChanged: (info) => phases.push({ ...info, currency: st.prefs.currency, dailyBudgetUsd: st.prefs.dailyBudgetUsd }),
    callTool: async (name, patch) => {
      calls.push({ name, patch });
      if (nextBehavior === 'merge-disk-budget') {
        // Server keeps existing disk dailyBudgetUsd=25 when UI only patches currency
        return { currency: patch.currency, usdToCny: 7.2, dailyBudgetUsd: 25, dailyBudgetTokens: 0, fiveHourBudgetTokens: 0 };
      }
      throw new Error('disk read-only');
    },
  });

  // 1) Currency toggle sends ONLY { currency: 'CNY' } and adopts server's existing disk budget (25)
  const r1 = await prefsCtrl.savePatch({ currency: 'CNY' }, { isBudget: false, errPrefix: '切换币种失败' });
  assert.equal(r1.ok, true);
  assert.deepEqual(calls[0], { name: 'save_usage_prefs', patch: { currency: 'CNY' } });
  assert.equal(st.prefs.currency, 'CNY');
  assert.equal(st.prefs.dailyBudgetUsd, 25);
  assert.equal(cacheMap.get('30d:all').prefs.dailyBudgetUsd, 25);

  // 2) Currency toggle failure rolls back state.prefs, cache, storage, re-renders, and shows toast
  nextBehavior = 'fail';
  const r2 = await prefsCtrl.savePatch({ currency: 'USD' }, { isBudget: false, errPrefix: '切换币种失败' });
  assert.equal(r2.ok, false);
  assert.equal(st.prefs.currency, 'CNY', 'failed currency switch must roll back to CNY');
  assert.equal(cacheMap.get('30d:all').prefs.currency, 'CNY', 'cached overview must roll back to CNY');
  assert.equal(storedCurrencies[storedCurrencies.length - 1], 'CNY', 'storage must roll back to CNY');
  assert.ok(phases.some((p) => p.phase === 'rollback' && p.currency === 'CNY'));
  assert.ok(toasts.some((t) => t.includes('切换币种失败') && t.includes('disk read-only')));

  // 3) Budget save failure rolls back state.prefs & cache, keeps editor open, clears saving, shows toast
  const r3 = await prefsCtrl.savePatch(
    { dailyBudgetUsd: 99, dailyBudgetTokens: 5_000_000, fiveHourBudgetTokens: 0 },
    { isBudget: true, errPrefix: '保存预算失败' }
  );
  assert.equal(r3.ok, false);
  assert.deepEqual(calls[2].patch, { dailyBudgetUsd: 99, dailyBudgetTokens: 5_000_000, fiveHourBudgetTokens: 0 });
  assert.equal(st.prefs.dailyBudgetUsd, 25, 'failed budget save must roll back to confirmed 25');
  assert.equal(st.prefs.dailyBudgetTokens, 0);
  assert.equal(cacheMap.get('30d:all').prefs.dailyBudgetUsd, 25);
  assert.equal(st.budgetSaving, false);
  assert.equal(st.budgetEditorOpen, true, 'editor should remain open after save failure');
  assert.ok(toasts.some((t) => t.includes('保存预算失败') && t.includes('disk read-only')));

  // P2 #4: extreme share SVG bounds (no viewBox overflow, no vanishing tiny bar)
  resetTipStore();
  const extremeMixSvg = renderContextMixSvg({
    totalTokensEst: 1_000_000,
    categories: [
      { key: 'toolOutputs', label: '工具输出', tokensEst: 990_000, share: 0.99 },
      { key: 'assistantReplies', label: '助手回复', tokensEst: 1_667, share: 0.00167 },
      { key: 'thinking', label: '深度思考', tokensEst: 1_667, share: 0.00167 },
      { key: 'userMessages', label: '用户输入', tokensEst: 1_667, share: 0.00167 },
      { key: 'systemAndTools', label: '系统与工具定义', tokensEst: 1_667, share: 0.00167 },
      { key: 'compactionSummaries', label: '压缩摘要', tokensEst: 1_666, share: 0.00166 },
      { key: 'subagentNotices', label: '子代理同步', tokensEst: 1_666, share: 0.00166 },
    ],
  });
  const mixRects = [...extremeMixSvg.matchAll(/<rect x="([^"]+)" y="3" width="([^"]+)" height="20" rx="3"[^>]+class="ctx-mix-seg"/g)];
  assert.equal(mixRects.length, 7, 'all 7 segments must render');
  for (const [, xStr, wStr] of mixRects) {
    const x = Number(xStr);
    const w = Number(wStr);
    assert.ok(w >= 3.9, `each positive context mix segment must keep visible min width, got ${w}`);
    assert.ok(x + w <= 600.1, `segment must not overflow viewBox width 600, got x=${x}, w=${w}`);
  }

  const extremeTimingSvg = renderTimingSplitSvg({
    modelWaitMs: 999_999,
    toolExecMs: 1,
    modelShare: 1,
    toolShare: 0,
  });
  const modelRect = extremeTimingSvg.match(/<rect x="([^"]+)" y="3" width="([^"]+)" height="20" rx="4" class="timing-bar-model"/);
  const toolRect = extremeTimingSvg.match(/<rect x="([^"]+)" y="3" width="([^"]+)" height="20" rx="4" class="timing-bar-tool"/);
  assert.ok(modelRect && toolRect, 'both timing segments must render when both ms > 0');
  assert.ok(Number(toolRect[2]) >= 8, `tiny tool bar must stay visible (>=8px), got ${toolRect[2]}`);
  assert.ok(Number(toolRect[1]) + Number(toolRect[2]) <= 600.1, 'timing bar must not overflow viewBox width 600');
});

test('SEP-1865 lightweight client handles handshake, ping, notifications, host context, tools/call, and ui/message', async () => {
  const sent = [];
  let onMessage = null;
  const mockTransport = {
    async start() {},
    async send(msg) {
      sent.push(msg);
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() => {
          onMessage?.({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              hostInfo: { name: 'antigravity-host', version: '2.0.0' },
              hostCapabilities: { serverTools: {}, message: { text: {} } },
              hostContext: { theme: 'dark', locale: 'zh-CN' },
            },
          });
        });
      } else if (msg.method === 'tools/call') {
        queueMicrotask(() => {
          onMessage?.({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [], structuredContent: { ok: true, echo: msg.params.name } },
          });
        });
      } else if (msg.method === 'ui/message') {
        queueMicrotask(() => {
          onMessage?.({ jsonrpc: '2.0', id: msg.id, result: {} });
        });
      }
    },
    async close() {},
    set onmessage(fn) {
      onMessage = fn;
    },
    get onmessage() {
      return onMessage;
    },
  };

  const client = new Sep1865App({ name: 'test-app', version: '1.0.0' }, {}, { autoResize: false });
  const received = { input: null, result: null, cancelled: 0, ctx: null, teardown: 0 };
  client.ontoolinput = (p) => { received.input = p; };
  client.ontoolresult = (p) => { received.result = p; };
  client.ontoolcancelled = () => { received.cancelled += 1; };
  client.onhostcontextchanged = (p) => { received.ctx = p; };
  client.onteardown = () => { received.teardown += 1; return {}; };

  await client.connect(mockTransport);

  // Verify ui/initialize -> ui/notifications/initialized sequence
  assert.equal(sent[0].method, 'ui/initialize');
  assert.equal(sent[0].params.protocolVersion, LATEST_PROTOCOL_VERSION);
  assert.equal(sent[1].method, 'ui/notifications/initialized');
  assert.equal(client.getHostContext()?.theme, 'dark');
  assert.ok(client.getHostCapabilities()?.message);

  // Incoming ping (including id: 0) must auto-reply with empty result
  onMessage({ jsonrpc: '2.0', id: 0, method: 'ping', params: {} });
  await new Promise((r) => setTimeout(r, 5));
  const pingReply = sent.find((m) => m.id === 0 && m.result);
  assert.deepEqual(pingReply, { jsonrpc: '2.0', id: 0, result: {} });

  // Incoming teardown request
  onMessage({ jsonrpc: '2.0', id: 99, method: 'ui/resource-teardown', params: {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(received.teardown, 1);
  assert.deepEqual(sent.find((m) => m.id === 99), { jsonrpc: '2.0', id: 99, result: {} });

  // Unknown request returns -32601
  onMessage({ jsonrpc: '2.0', id: 100, method: 'ui/unknown', params: {} });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.find((m) => m.id === 100)?.error?.code, -32601);

  // Notifications dispatch & hostContext merge
  onMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { range: '7d' } } });
  onMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { stale: true } } });
  onMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'user' } });
  onMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  assert.deepEqual(received.input, { arguments: { range: '7d' } });
  assert.equal(received.result?.structuredContent?.stale, true);
  assert.equal(received.cancelled, 1);
  assert.equal(received.ctx?.theme, 'light');
  assert.equal(client.getHostContext()?.theme, 'light');
  assert.equal(client.getHostContext()?.locale, 'zh-CN');

  // Outgoing tools/call, ui/message, and size-changed
  const toolRes = await client.callServerTool({ name: 'get_analytics_overview', arguments: { range: '30d' } });
  assert.equal(toolRes.structuredContent.echo, 'get_analytics_overview');
  await client.sendMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] });
  assert.ok(sent.some((m) => m.method === 'ui/message'));
  await client.sendSizeChanged({ width: 1200, height: 800 });
  assert.ok(sent.some((m) => m.method === 'ui/notifications/size-changed' && m.params.width === 1200));

  await client.close();
});

test('Stale-While-Revalidate silently refreshes stale tool results without resetting tab, and Client Overview Cache enables 0ms switching', async () => {
  const calls = [];
  const updates = [];
  let resolveBgRefresh;

  const st = {
    range: '30d',
    source: 'all',
    activeTab: 'cache',
    overview: null,
    syncing: false,
    loadingOverview: false,
    refreshing: false,
    initialResultReceived: false,
    userTriggeredOverview: false,
    cancelled: false,
    error: null,
  };

  const makeOverview = (range, source, scanMs, totalTokens, stale = false) => ({
    range,
    source,
    scanMs,
    stale,
    kpis: { totalTokens, sessions: 10, requests: 50 },
  });

  const ctrl = createOverviewSyncController({
    getState: () => st,
    onUpdate: (patch) => updates.push({ ...patch, tab: st.activeTab, syncing: st.syncing, tokens: st.overview?.kpis?.totalTokens }),
    callTool: (name, args) => {
      calls.push({ name, args });
      if (name === 'get_analytics_overview' && args.range === '30d' && !resolveBgRefresh) {
        return new Promise((resolve) => {
          resolveBgRefresh = () => resolve(makeOverview('30d', 'all', 42, 9_999_000, false));
        });
      }
      if (name === 'get_analytics_overview' && args.range === '7d') {
        return Promise.resolve(makeOverview('7d', 'all', 12, 2_222_000, false));
      }
      if (name === 'refresh_analytics_cache') {
        return Promise.resolve(makeOverview(args.range, args.source, 55, 11_111_000, false));
      }
      return Promise.resolve(makeOverview(args.range, args.source, 15, 5_000_000, false));
    },
  });

  // 1. Stale initial result renders immediately (0ms) and starts silent background sync
  const staleSnap = makeOverview('30d', 'all', 3, 8_000_000, true);
  assert.equal(ctrl.applyToolResult(staleSnap), true);
  assert.equal(st.overview.kpis.totalTokens, 8_000_000, 'stale snapshot must render immediately');
  assert.equal(st.syncing, true, 'syncing indicator must activate for stale payload');
  assert.equal(st.activeTab, 'cache', 'active tab must not be reset');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'get_analytics_overview');
  assert.deepEqual(calls[0].args, { range: '30d', source: 'all', forceRefresh: false });

  // 2. Background refresh resolves -> hot-swaps silently, preserves tab, populates cache
  resolveBgRefresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(st.syncing, false, 'syncing indicator must clear after background refresh');
  assert.equal(st.overview.kpis.totalTokens, 9_999_000, 'overview must hot-swap to fresh data');
  assert.equal(st.activeTab, 'cache', 'active tab must stay preserved after silent refresh');
  assert.equal(ctrl.getCached('30d', 'all')?.kpis?.totalTokens, 9_999_000);

  // 3. Switch to 7d (cache miss -> 1 RPC), then switch back to 30d (cache hit -> 0 RPCs!)
  st.range = '7d';
  await ctrl.loadOverview();
  assert.equal(calls.length, 2);
  assert.equal(st.overview.kpis.totalTokens, 2_222_000);

  st.range = '30d';
  await ctrl.loadOverview();
  assert.equal(calls.length, 2, 'returning to cached 30d:all must incur ZERO RPC calls');
  assert.equal(st.overview.kpis.totalTokens, 9_999_000);
  assert.equal(overviewCacheKey('30d', 'all'), '30d:all');

  // 4. Force refresh clears client cache and invokes refresh_analytics_cache
  await ctrl.loadOverview({ useRefreshTool: true });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].name, 'refresh_analytics_cache');
  assert.equal(ctrl.getCached('7d', 'all'), null, 'forceRefresh must clear stale entries for other ranges');
  assert.equal(st.overview.kpis.totalTokens, 11_111_000);

  // 5. P1 #2 regression: cache hit / SWR / applyToolResult must notify banner: true so stale error banners clear
  st.error = 'temporary network error';
  updates.length = 0;
  st.range = '30d';
  await ctrl.loadOverview(); // cache hit on 30d:all
  assert.equal(st.error, null, 'cache hit must clear st.error');
  assert.ok(
    updates.some((u) => u.banner === true),
    'cache hit must pass banner: true to onUpdate so error banner disappears'
  );

  // 6. P1 #3 regression: manual refresh failing while SWR background sync is in-flight must NOT leave syncing stuck true
  let resolveStuckBg;
  const st2 = {
    range: '30d',
    source: 'all',
    activeTab: 'overview',
    overview: null,
    syncing: false,
    loadingOverview: false,
    refreshing: false,
    initialResultReceived: false,
    userTriggeredOverview: false,
    cancelled: false,
    error: null,
  };
  const updates2 = [];
  const ctrl2 = createOverviewSyncController({
    getState: () => st2,
    onUpdate: (patch) => updates2.push({ ...patch, syncing: st2.syncing, error: st2.error }),
    callTool: (name) => {
      if (name === 'get_analytics_overview') {
        return new Promise((resolve) => {
          resolveStuckBg = () => resolve(makeOverview('30d', 'all', 20, 7_000_000, false));
        });
      }
      if (name === 'refresh_analytics_cache') {
        return Promise.reject(new Error('disk busy'));
      }
      return Promise.resolve(null);
    },
  });

  ctrl2.applyToolResult(makeOverview('30d', 'all', 2, 6_000_000, true));
  assert.equal(st2.syncing, true, 'SWR background sync should activate syncing pill');
  await ctrl2.loadOverview({ useRefreshTool: true });
  assert.equal(st2.syncing, false, 'manual refresh failure during SWR must clear syncing pill immediately');
  assert.equal(st2.error, 'disk busy');
  assert.ok(updates2.some((u) => u.topbar === true && u.syncing === false), 'topbar must update when syncing clears');

  // Even after the superseded background sync resolves later, syncing stays false and stale refresh does not overwrite
  resolveStuckBg();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(st2.syncing, false);
  assert.equal(ctrl2.getCached('30d', 'all'), null, 'superseded SWR sync must not repopulate cleared cache');
});

test('MCP Server stdio E2E: handshake, resource MIME/HTML, tool metadata & calls, and self-contained plugin install', async () => {
  assert.ok(existsSync(MCP_SERVER_PATH), 'plugins/antigravity-usage-hub/mcp-server.mjs must exist');
  assert.ok(existsSync(PLUGIN_JSON_PATH), 'plugins/antigravity-usage-hub/plugin.json must exist');
  assert.ok(existsSync(MCP_CONFIG_PATH), 'plugins/antigravity-usage-hub/mcp_config.json must exist');

  const pluginJson = JSON.parse(readFileSync(PLUGIN_JSON_PATH, 'utf8'));
  assert.equal(pluginJson.name, 'antigravity-usage-hub');
  assert.equal(pluginJson.logo, 'assets/logo.svg');
  const mcpConfig = JSON.parse(readFileSync(MCP_CONFIG_PATH, 'utf8'));
  assert.equal(mcpConfig.mcpServers?.['usage-hub']?.command, 'bash');
  assert.ok(
    mcpConfig.mcpServers?.['usage-hub']?.args?.includes('${PLUGIN_ROOT}/bin/start-server'),
    'mcp_config.json must invoke ${PLUGIN_ROOT}/bin/start-server'
  );

  const tmpRoot = mkdtempSync(join(tmpdir(), 'usage-hub-e2e-'));
  const dataDir = join(tmpRoot, 'data');
  const emptyDesktop = join(tmpRoot, 'empty-desktop');
  const emptyCli = join(tmpRoot, 'empty-cli');
  const installedPluginDir = join(tmpRoot, 'installed-plugin');

  try {
    // 1. Test direct MCP Server stdio protocol
    const client = createStdioMcpClient(
      process.execPath,
      [MCP_SERVER_PATH, `--data_dir=${dataDir}`],
      {
        env: {
          USAGE_HUB_DESKTOP_DIR: emptyDesktop,
          USAGE_HUB_CLI_DIR: emptyCli,
        },
      }
    );

    try {
      const init = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e-test', version: '1.0.0' },
      });
      assert.ok(init.protocolVersion, 'initialize must return protocolVersion');
      assert.ok(init.capabilities?.tools, 'server must declare tools capability');
      assert.ok(init.capabilities?.resources, 'server must declare resources capability');

      client.notify('notifications/initialized', {});

      const pingRes = await client.request('ping', {});
      assert.deepEqual(pingRes, {});

      // Resources check
      const resList = await client.request('resources/list', {});
      const appRes = resList.resources?.find((r) => r.uri === 'ui://usage-hub/app.html');
      assert.ok(appRes, 'resources/list must include ui://usage-hub/app.html');
      assert.equal(appRes.mimeType, 'text/html;profile=mcp-app');

      const resRead = await client.request('resources/read', { uri: 'ui://usage-hub/app.html' });
      const content = resRead.contents?.[0];
      assert.ok(content, 'resources/read must return contents[0]');
      assert.equal(content.mimeType, 'text/html;profile=mcp-app');
      assert.equal(content._meta?.ui?.prefersBorder, false);
      assert.equal(content.text, readFileSync(DIST_HTML_PATH, 'utf8'));

      // Tools metadata check
      const toolsList = await client.request('tools/list', {});
      const byName = new Map((toolsList.tools || []).map((t) => [t.name, t]));
      const openTool = byName.get('open_usage_dashboard');
      assert.ok(openTool, 'tools/list must include open_usage_dashboard');
      assert.equal(openTool._meta?.ui?.resourceUri, 'ui://usage-hub/app.html');
      const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
      assert.ok(
        entrypoints.some((e) => e.type === 'aux_pane' && e.hideFloatingComposer === true),
        'open_usage_dashboard must declare aux_pane entrypoint with hideFloatingComposer'
      );
      assert.ok(
        entrypoints.some((e) => e.type === 'global'),
        'open_usage_dashboard must declare global entrypoint'
      );

      for (const appOnlyName of [
        'get_analytics_overview',
        'list_analytics_sessions',
        'get_session_detail',
        'refresh_analytics_cache',
        'get_usage_prefs',
        'save_usage_prefs',
      ]) {
        const tool = byName.get(appOnlyName);
        assert.ok(tool, `tools/list must include ${appOnlyName}`);
        assert.deepEqual(tool._meta?.ui?.visibility, ['app'], `${appOnlyName} must be app-only`);
      }

      // Tool calls
      const dashRes = await client.request('tools/call', {
        name: 'open_usage_dashboard',
        arguments: {},
      });
      assert.ok(Array.isArray(dashRes.content) && dashRes.content.length > 0, 'open_usage_dashboard must return content');
      assert.ok(dashRes.structuredContent?.kpis, 'open_usage_dashboard must return structuredContent.kpis');
      assert.ok(
        Buffer.byteLength(JSON.stringify(dashRes), 'utf8') < 1024 * 1024,
        'open_usage_dashboard result must stay under 1 MiB trajectory cap'
      );

      const prefsInitRes = await client.request('tools/call', {
        name: 'get_usage_prefs',
        arguments: {},
      });
      assert.equal(prefsInitRes.structuredContent?.currency, 'USD');
      assert.equal(prefsInitRes.structuredContent?.usdToCny, 7.2);
      assert.equal(prefsInitRes.structuredContent?.dailyBudgetUsd, 0);

      const prefsSaveRes = await client.request('tools/call', {
        name: 'save_usage_prefs',
        arguments: {
          currency: 'CNY',
          dailyBudgetUsd: 15,
          dailyBudgetTokens: 20_000_000,
          fiveHourBudgetTokens: 5_000_000,
        },
      });
      assert.equal(prefsSaveRes.structuredContent?.currency, 'CNY');
      assert.equal(prefsSaveRes.structuredContent?.dailyBudgetUsd, 15);
      assert.equal(prefsSaveRes.structuredContent?.dailyBudgetTokens, 20_000_000);
      assert.equal(prefsSaveRes.structuredContent?.fiveHourBudgetTokens, 5_000_000);

      const ovRes = await client.request('tools/call', {
        name: 'get_analytics_overview',
        arguments: { range: '7d', source: 'all' },
      });
      assert.equal(ovRes.structuredContent?.range, '7d');
      assert.equal(ovRes.structuredContent?.heatmap?.length, 364);
      assert.equal(ovRes.structuredContent?.hourly?.length, 24);
      assert.equal(ovRes.structuredContent?.prefs?.currency, 'CNY');
      assert.equal(ovRes.structuredContent?.prefs?.dailyBudgetUsd, 15);
      assert.ok(ovRes.structuredContent?.insights?.timing, 'overview must include insights.timing');
      assert.ok(ovRes.structuredContent?.insights?.contextMix, 'overview must include insights.contextMix');
      assert.ok(ovRes.structuredContent?.insights?.thinkingRoi, 'overview must include insights.thinkingRoi');
      assert.ok(ovRes.structuredContent?.insights?.retryLoops, 'overview must include insights.retryLoops');
      assert.ok(ovRes.structuredContent?.insights?.budget, 'overview must include insights.budget');

      const sessRes = await client.request('tools/call', {
        name: 'list_analytics_sessions',
        arguments: { range: '30d', source: 'all', limit: 10, offset: 0 },
      });
      assert.ok(Array.isArray(sessRes.structuredContent?.items));
      assert.equal(typeof sessRes.structuredContent?.total, 'number');

      const refreshRes = await client.request('tools/call', {
        name: 'refresh_analytics_cache',
        arguments: { range: '30d', source: 'all' },
      });
      assert.ok(refreshRes.structuredContent?.kpis);

      const missingDetailRes = await client.request('tools/call', {
        name: 'get_session_detail',
        arguments: { conversationId: 'nonexistent-session-id', source: 'desktop' },
      });
      assert.ok(
        missingDetailRes.isError || missingDetailRes.structuredContent?.session === null,
        'get_session_detail should return clean error or null session for unknown id'
      );
    } finally {
      await client.close();
    }

    // 2. Test self-contained installation via 安装用量大盘插件.command into temp dir
    execFileSync('/bin/zsh', [INSTALL_SCRIPT_PATH], {
      env: {
        ...process.env,
        USAGE_HUB_INSTALL_DIR: installedPluginDir,
        ANTIGRAVITY_CSRF_TOKEN: '',
      },
      encoding: 'utf8',
    });

    assert.ok(existsSync(join(installedPluginDir, 'plugin.json')));
    assert.ok(existsSync(join(installedPluginDir, 'mcp_config.json')));
    assert.ok(existsSync(join(installedPluginDir, 'mcp-server.mjs')));
    assert.ok(existsSync(join(installedPluginDir, 'dist', 'app.html')));
    assert.ok(existsSync(join(installedPluginDir, 'assets', 'logo.svg')));
    assert.ok(existsSync(join(installedPluginDir, 'lib', 'analytics-ledger.mjs')));
    assert.ok(existsSync(join(installedPluginDir, 'lib', 'cli-hud-proto.mjs')));
    assert.ok(existsSync(join(installedPluginDir, 'bin', 'start-server')));
    assert.equal(
      readFileSync(join(installedPluginDir, 'bin', 'start-server'), 'utf8'),
      readFileSync(join(PLUGIN_DIR, 'bin', 'start-server'), 'utf8'),
      'installer must copy canonical plugins/antigravity-usage-hub/bin/start-server verbatim'
    );

    // Verify installed bin/start-server boots cleanly via a symlink path (P1 #5 regression)
    const symlinkDir = join(tmpRoot, 'symlink-bin');
    const symlinkStartServer = join(tmpRoot, 'start-server-link');
    symlinkSync(join(installedPluginDir, 'bin', 'start-server'), symlinkStartServer);
    symlinkSync(installedPluginDir, symlinkDir);

    const installedClient = createStdioMcpClient(
      'bash',
      [symlinkStartServer, `--data_dir=${join(tmpRoot, 'installed-data')}`],
      {
        env: {
          USAGE_HUB_DESKTOP_DIR: emptyDesktop,
          USAGE_HUB_CLI_DIR: emptyCli,
        },
      }
    );

    try {
      const init2 = await installedClient.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'installed-smoke', version: '1.0.0' },
      });
      assert.ok(init2.capabilities?.resources);
      const ping2 = await installedClient.request('ping', {});
      assert.deepEqual(ping2, {});
    } finally {
      await installedClient.close();
    }

    // P0 regression: closing stdin immediately after requesting >64 KiB resources/read must NOT truncate stdout
    const expectedHtml = readFileSync(DIST_HTML_PATH, 'utf8');
    assert.ok(Buffer.byteLength(expectedHtml, 'utf8') > 65536, 'dist/app.html must exceed 64 KiB pipe buffer');
    const pipedOut = execFileSync(
      'bash',
      [join(symlinkDir, 'bin', 'start-server'), `--data_dir=${join(tmpRoot, 'pipe-data')}`],
      {
        input:
          JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://usage-hub/app.html' } }) +
          '\n' +
          JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }) +
          '\n',
        env: {
          ...process.env,
          USAGE_HUB_DESKTOP_DIR: emptyDesktop,
          USAGE_HUB_CLI_DIR: emptyCli,
        },
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    const pipedLines = pipedOut.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(pipedLines.length, 2, 'both >64 KiB resources/read and trailing ping must flush completely');
    assert.equal(pipedLines[0].id, 1);
    assert.equal(pipedLines[0].result?.contents?.[0]?.text, expectedHtml);
    assert.equal(pipedLines[1].id, 2);
    assert.deepEqual(pipedLines[1].result, {});

    // P1 #4 regression: JSON-RPC 2.0 malformed array, missing method, and notifications without id
    const protoOut = execFileSync(
      process.execPath,
      [MCP_SERVER_PATH, `--data_dir=${join(tmpRoot, 'proto-data')}`],
      {
        input: [
          '[]',
          '{"jsonrpc":"2.0","id":10}',
          '{"jsonrpc":"2.0","method":"ping"}',
          '{"jsonrpc":"2.0","method":"tools/list"}',
          '{"jsonrpc":"2.0","id":11,"method":"ping","params":{}}',
        ].join('\n') + '\n',
        env: {
          ...process.env,
          USAGE_HUB_DESKTOP_DIR: emptyDesktop,
          USAGE_HUB_CLI_DIR: emptyCli,
        },
        encoding: 'utf8',
      }
    );
    const protoMsgs = protoOut.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(protoMsgs.length, 3, 'notifications without id must produce zero responses');
    assert.equal(protoMsgs[0].error?.code, -32600, 'array request must return -32600');
    assert.equal(protoMsgs[1].id, 10);
    assert.equal(protoMsgs[1].error?.code, -32600, 'missing method must return -32600');
    assert.equal(protoMsgs[2].id, 11);
    assert.deepEqual(protoMsgs[2].result, {});
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
