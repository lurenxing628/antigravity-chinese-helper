  const createContextRingView = (function createContextRingView(document, anchor, actions) {
  'use strict';
  actions ??= {};
  const contextOverridesEnabled = actions.contextOverridesEnabled === true;
  const window = document.defaultView;

  const host = document.createElement('span');
  host.className = 'no-focus-agent-input';
  host.setAttribute('data-ch-keep', 'true');
  host.setAttribute('data-testid', 'context-usage-ring');
  const shadow = host.attachShadow({mode:'open'});
  const tooltipStyles = `
    .tooltip { position:fixed; inset:auto; z-index:2147483000; width:280px; max-width:calc(100vw - 16px); max-height:calc(100vh - 16px); margin:0; padding:6px 0; border:0; color:var(--foreground,#e8e8eb); background:transparent; overflow:auto; font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; text-align:left; user-select:text; }
    .panel { padding:12px 13px; border:1px solid var(--border,#3e4149); border-radius:12px; background:var(--card,#191b20); box-shadow:0 10px 30px rgba(0,0,0,.28); }
    .heading { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; flex-wrap:wrap; }
    .title { font-size:13px; font-weight:600; }
  `;
  const style = document.createElement('style');
  style.textContent = `
    :host { display:inline-flex; align-items:center; gap:4px; flex:0 0 auto; vertical-align:middle; margin-inline-start:3px; color:var(--secondary-foreground,#b6bbc4); }
    :host([hidden]) { display:none !important; }
    *, *::before, *::after { box-sizing:border-box; }
    [hidden] { display:none !important; }
    .ring-item { display:inline-flex; align-items:center; flex:0 0 auto; }
    button { color:inherit; cursor:pointer; font:inherit; }
    .ring-trigger { position:relative; display:inline-flex; align-items:center; gap:4px; height:24px; padding:0 8px 3px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 60%,transparent); border-radius:999px; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.12)) 45%,transparent); transition:background 150ms ease, border-color 150ms ease, color 150ms ease; }
    .ring-trigger:hover, .ring-trigger[aria-expanded="true"] { background:var(--secondary,rgba(128,128,128,.18)); border-color:color-mix(in srgb,var(--foreground,#e8e8eb) 28%,var(--border,#3e4149)); color:var(--foreground,#e8e8eb); }
    button:focus-visible { outline:1px solid var(--foreground,#e8e8eb); outline-offset:2px; }
    .ring-badge { font:500 10px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; letter-spacing:.01em; color:var(--muted-foreground,#9199a6); pointer-events:none; user-select:none; white-space:nowrap; }
    .ring-trigger:hover .ring-badge, .ring-trigger[aria-expanded="true"] .ring-badge { color:var(--foreground,#e8e8eb); }
    .percentage { font:600 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric:tabular-nums; color:var(--foreground,#e8e8eb); pointer-events:none; user-select:none; white-space:nowrap; }
    .bar-track { position:absolute; left:8px; right:8px; bottom:2px; height:2px; border-radius:999px; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 22%,transparent); overflow:hidden; pointer-events:none; }
    .bar-fill { display:block; width:100%; height:100%; border-radius:999px; background:#22c55e; transform:scaleX(0); transform-origin:left center; transition:transform 200ms ease, background 200ms ease; will-change:transform; }
    .bar-fill[data-tone="yellow"] { background:#eab308; }
    .bar-fill[data-tone="red"] { background:#ef4444; }
    ${tooltipStyles}
    .ctx-meta { display:flex; align-items:center; gap:5px; flex-wrap:wrap; margin-bottom:8px; }
    .model-pill { display:inline-flex; align-items:center; max-width:170px; padding:1px 7px; border-radius:999px; border:1px solid var(--border,#3e4149); background:var(--secondary,rgba(128,128,128,.14)); font-size:10px; font-weight:500; color:var(--foreground,#e8e8eb); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .basis-badge { display:inline-flex; align-items:center; padding:1px 6px; border-radius:999px; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 16%,transparent); font-size:10px; color:var(--muted-foreground,#9199a6); white-space:nowrap; }
    .ctx-progress { position:relative; height:6px; margin-bottom:10px; border-radius:999px; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 20%,transparent); overflow:visible; }
    .ctx-progress-fill { height:100%; width:0%; border-radius:999px; background:#22c55e; transition:width 240ms ease, background 240ms ease; }
    .ctx-progress-fill[data-tone="yellow"] { background:#eab308; }
    .ctx-progress-fill[data-tone="red"] { background:#ef4444; }
    .ctx-threshold-mark { position:absolute; top:-2px; bottom:-2px; width:2px; border-radius:1px; background:var(--foreground,#e8e8eb); opacity:.75; transform:translateX(-1px); pointer-events:none; }
    dl { display:grid; grid-template-columns:max-content minmax(0,1fr); gap:5px 14px; margin:0; }
    dt { color:var(--muted-foreground,#9199a6); }
    dd { min-width:0; margin:0; text-align:right; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
    .context-settings { display:grid; gap:9px; margin-bottom:12px; padding-bottom:12px; border-bottom:1px solid var(--border,#3e4149); }
    .setting-hint { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; color:var(--muted-foreground,#9199a6); font-size:10px; line-height:1.4; }
    .setting-reference { display:grid; gap:3px; }
    .setting-reference:not(:first-child) { text-align:right; }
    .setting-reference:nth-child(2) { text-align:center; }
    .setting-reference-value { color:var(--secondary-foreground,#b6bbc4); font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric:tabular-nums; }
    .setting-effective { grid-column:1/-1; text-align:right; }
    .setting-controls { display:flex; align-items:center; gap:6px; }
    .setting-input { position:relative; display:flex; flex:1; min-width:0; align-items:center; }
    .setting-input input { width:100%; min-width:0; height:30px; padding:5px 22px 5px 8px; border:1px solid var(--border,#3e4149); border-radius:6px; color:inherit; background:var(--input,#111318); font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; appearance:textfield; }
    .setting-input input::-webkit-inner-spin-button, .setting-input input::-webkit-outer-spin-button { appearance:none; margin:0; }
    .setting-input input:focus { outline:1px solid var(--ring,#8b9bff); }
    .setting-input span { position:absolute; right:8px; color:var(--muted-foreground,#9199a6); font-size:11px; pointer-events:none; }
    .setting-actions { display:flex; flex:none; gap:6px; }
    .setting-actions button { height:30px; padding:5px 8px; border:1px solid var(--border,#3e4149); border-radius:6px; background:transparent; white-space:nowrap; font-size:11px; }
    .setting-actions button[type="submit"] { min-width:52px; color:var(--card,#191b20); background:var(--foreground,#e8e8eb); border-color:transparent; font-weight:600; }
    .setting-actions button[type="submit"]:hover { opacity:.85; }
    button:disabled, input:disabled { cursor:default; opacity:.55; }
    .setting-status { margin:0; font-size:11px; overflow-wrap:anywhere; }
    .setting-status[data-error="true"] { color:var(--destructive,#f48282); }
  `;
  shadow.appendChild(style);
  const metricsHost = document.createElement('span');
  metricsHost.className = 'no-focus-agent-input';
  metricsHost.style.marginInlineStart = 'auto';
  metricsHost.setAttribute('data-ch-keep', 'true');
  metricsHost.setAttribute('data-testid', 'conversation-metrics');
  metricsHost.setAttribute('data-density', 'full');
  const metricsShadow = metricsHost.attachShadow({mode:'open'});
  const metricsStyle = document.createElement('style');
  metricsStyle.textContent = `
    :host { display:flex; align-items:center; justify-content:flex-end; flex:1 1 0%; min-width:0; max-width:100%; margin-inline-start:auto; color:var(--secondary-foreground,#b6bbc4); }
    :host([hidden]) { display:none !important; }
    *, *::before, *::after { box-sizing:border-box; }
    [hidden] { display:none !important; }
    .metrics-group { display:inline-flex; flex:none; max-width:100%; }
    .metrics-line { display:inline-flex; align-items:center; gap:6px; max-width:100%; height:24px; margin:0; padding:2px 8px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 60%,transparent); border-radius:999px; color:inherit; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.12)) 42%,transparent); cursor:pointer; transition:background 150ms ease, border-color 150ms ease, color 150ms ease; overflow:hidden; }
    .metrics-line:hover, .metrics-line[aria-expanded="true"] { background:var(--secondary,rgba(128,128,128,.18)); border-color:color-mix(in srgb,var(--foreground,#e8e8eb) 28%,var(--border,#3e4149)); color:var(--foreground,#e8e8eb); }
    .metrics-line:focus-visible { outline:1px solid var(--foreground,#e8e8eb); outline-offset:2px; }
    .metric-seg { display:inline-flex; align-items:baseline; gap:7px; flex:0 0 auto; }
    .metric-sep { color:var(--muted-foreground,#9199a6); opacity:.55; font-size:10px; user-select:none; }
    .metric { display:inline-flex; align-items:baseline; flex:0 0 auto; gap:3px; white-space:nowrap; font:10px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
    .metric-label { color:var(--muted-foreground,#9199a6); }
    .metric-value { flex:none; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric:tabular-nums; text-align:right; }
    .cache-dot { display:inline-block; width:6px; height:6px; border-radius:50%; background:var(--muted-foreground,#7d8795); flex:none; align-self:center; transition:background 200ms ease; }
    .cache-dot[data-health="warm"] { background:#22c55e; }
    .cache-dot[data-health="expiring"] { background:#eab308; }
    .cache-dot[data-health="cold"] { background:#ef4444; }
    .subagent-pill { display:inline-flex; align-items:center; padding:1px 6px; border-radius:999px; background:color-mix(in srgb,var(--foreground,#e8e8eb) 10%,transparent); font:600 9.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:var(--foreground,#e8e8eb); white-space:nowrap; }
    .metrics-fallback-icon { display:inline-flex; align-items:center; gap:3px; font:500 10px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; color:var(--foreground,#e8e8eb); white-space:nowrap; }
    :host([data-density="compact"]) .metric[data-metric="ttftMs"] { display:none; }
    :host([data-density="minimal"]) .metric-seg-speed, :host([data-density="minimal"]) .metric-sep { display:none; }
    :host([data-density="icon"]) .metric-seg-speed, :host([data-density="icon"]) .metric-sep, :host([data-density="icon"]) .metric[data-metric="inputTokens"], :host([data-density="icon"]) .metric[data-metric="outputTokens"], :host([data-density="icon"]) .metric[data-metric="cacheHitRate"] .metric-label, :host([data-density="icon"]) .subagent-pill { display:none; }
    ${tooltipStyles}
    .tooltip { width:420px; max-height:min(520px,calc(100vh - 24px)); }
    .metrics-panel { padding:0; overflow:hidden; display:flex; flex-direction:column; max-height:min(506px,calc(100vh - 36px)); }
    .tabs-bar { display:flex; align-items:center; gap:2px; padding:8px 10px 6px; border-bottom:1px solid var(--border,#3e4149); background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.08)) 50%,transparent); flex:none; }
    .tab-btn { flex:1 1 0; padding:5px 6px; border:0; border-radius:7px; background:transparent; color:var(--muted-foreground,#9199a6); font:500 11.5px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; cursor:pointer; white-space:nowrap; transition:background 140ms ease, color 140ms ease; }
    .tab-btn:hover { color:var(--foreground,#e8e8eb); background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.16)) 70%,transparent); }
    .tab-btn[aria-selected="true"] { color:var(--foreground,#e8e8eb); background:var(--secondary,rgba(128,128,128,.22)); font-weight:600; }
    .copy-id-btn { flex:none; margin-inline-start:4px; padding:4px 7px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 80%,transparent); border-radius:6px; background:transparent; color:var(--muted-foreground,#9199a6); font:500 10px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; cursor:pointer; white-space:nowrap; transition:background 140ms ease, color 140ms ease, border-color 140ms ease; }
    .copy-id-btn:hover { color:var(--foreground,#e8e8eb); background:var(--secondary,rgba(128,128,128,.18)); border-color:color-mix(in srgb,var(--foreground,#e8e8eb) 28%,var(--border,#3e4149)); }
    .bar-prefs { margin-top:10px; padding-top:9px; border-top:1px solid var(--border,#3e4149); }
    .bar-prefs-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
    .bar-prefs-toggle { display:inline-flex; align-items:center; gap:4px; padding:2px 0; border:0; background:transparent; color:var(--muted-foreground,#9199a6); font:500 11px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; cursor:pointer; }
    .bar-prefs-toggle:hover { color:var(--foreground,#e8e8eb); }
    .bar-prefs-reset { padding:1px 6px; border:0; border-radius:4px; background:transparent; color:var(--muted-foreground,#9199a6); font-size:10px; cursor:pointer; }
    .bar-prefs-reset:hover { color:var(--foreground,#e8e8eb); background:var(--secondary,rgba(128,128,128,.16)); }
    .bar-prefs-body { display:grid; gap:7px; margin-top:7px; }
    .bar-prefs-row { display:grid; grid-template-columns:32px minmax(0,1fr); align-items:start; gap:6px; }
    .bar-prefs-group-label { padding-top:4px; font-size:10.5px; color:var(--muted-foreground,#9199a6); white-space:nowrap; }
    .bar-prefs-chips { display:flex; flex-wrap:wrap; gap:4px; }
    .tab-body { padding:11px 13px 13px; overflow-y:auto; flex:1 1 auto; }
    table { width:100%; table-layout:fixed; border-collapse:collapse; font-variant-numeric:tabular-nums; white-space:nowrap; font-size:11.5px; }
    th, td { padding:4px 0; text-align:center; font-weight:400; }
    th { color:var(--muted-foreground,#9199a6); }
    th:first-child { width:56px; text-align:left; }
    thead th { padding:0 0 7px; border-bottom:1px solid var(--border,#3e4149); font-size:11px; font-weight:500; }
    tbody tr:first-child > * { padding-top:7px; }
    tbody tr.total-row > * { padding-top:7px; border-top:1px solid var(--border,#3e4149); font-weight:600; color:var(--foreground,#e8e8eb); }
    td { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .summary-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px; margin-top:10px; }
    .stat-card { padding:7px 9px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 70%,transparent); border-radius:8px; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.09)) 55%,transparent); }
    .stat-label { display:block; font-size:10px; color:var(--muted-foreground,#9199a6); }
    .stat-val { display:block; margin-top:2px; font:600 13px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--foreground,#e8e8eb); font-variant-numeric:tabular-nums; }
    .quick-bars { display:grid; gap:6px; margin-top:10px; padding-top:9px; border-top:1px solid var(--border,#3e4149); }
    .qbar-row { display:grid; grid-template-columns:62px 1fr 40px; align-items:center; gap:8px; font-size:11px; }
    .qbar-label { color:var(--muted-foreground,#9199a6); }
    .qbar-track { height:5px; border-radius:999px; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 20%,transparent); overflow:hidden; }
    .qbar-fill { height:100%; border-radius:999px; background:#22c55e; transition:width 200ms ease; }
    .qbar-fill[data-tone="yellow"] { background:#eab308; }
    .qbar-fill[data-tone="red"] { background:#ef4444; }
    .qbar-val { text-align:right; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:10.5px; }
    .cache-hero { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-bottom:10px; }
    .cache-big { font:700 24px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric:tabular-nums; color:#22c55e; }
    .cache-big[data-tone="yellow"] { color:#eab308; }
    .cache-big[data-tone="red"] { color:#ef4444; }
    .cache-big[data-tone="idle"] { color:var(--muted-foreground,#9199a6); }
    .ttl-pill { display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:999px; border:1px solid var(--border,#3e4149); font:500 11px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace; font-variant-numeric:tabular-nums; }
    .ttl-pill[data-health="warm"] { border-color:rgba(34,197,94,.45); color:#22c55e; }
    .ttl-pill[data-health="expiring"] { border-color:rgba(234,179,8,.5); color:#eab308; }
    .ttl-pill[data-health="cold"] { border-color:rgba(239,68,68,.5); color:#ef4444; }
    .cache-saved { font-size:11px; color:var(--muted-foreground,#9199a6); margin-bottom:8px; }
    .cache-bar { display:flex; height:8px; border-radius:999px; overflow:hidden; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 20%,transparent); margin-bottom:7px; }
    .cb-read { background:#22c55e; }
    .cb-uncached { background:#eab308; }
    .cb-write { background:#60a5fa; }
    .cache-legend { display:flex; flex-wrap:wrap; gap:8px 12px; font-size:10.5px; color:var(--muted-foreground,#9199a6); margin-bottom:10px; }
    .legend-item { display:inline-flex; align-items:center; gap:4px; font-variant-numeric:tabular-nums; }
    .legend-swatch { width:7px; height:7px; border-radius:2px; display:inline-block; }
    .spark-wrap { padding:8px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 70%,transparent); border-radius:8px; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.07)) 45%,transparent); }
    .spark-title { display:flex; justify-content:space-between; font-size:10.5px; color:var(--muted-foreground,#9199a6); margin-bottom:5px; }
    .spark-svg { display:block; width:100%; height:76px; }
    .miss-list { display:grid; gap:4px; margin-top:9px; }
    .miss-row { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 7px; border-radius:6px; background:rgba(239,68,68,.09); font-size:11px; }
    .miss-tag { display:inline-flex; align-items:center; padding:1px 6px; border-radius:999px; background:rgba(239,68,68,.18); color:#f87171; font-size:10px; font-weight:600; white-space:nowrap; }
    .section-hdr { margin:9px 0 5px; font-size:11px; font-weight:600; color:var(--muted-foreground,#9199a6); }
    .section-hdr:first-child { margin-top:0; }
    .model-card { padding:7px 9px; margin-bottom:6px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 70%,transparent); border-radius:8px; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.08)) 50%,transparent); }
    .model-top { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:4px; }
    .model-name { font-size:12px; font-weight:600; color:var(--foreground,#e8e8eb); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .model-calls { font:500 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--muted-foreground,#9199a6); white-space:nowrap; }
    .model-stats { display:flex; flex-wrap:wrap; gap:4px 10px; font:10.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--secondary-foreground,#b6bbc4); font-variant-numeric:tabular-nums; }
    .req-toolbar { display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:8px; flex-wrap:wrap; }
    .chip-row { display:flex; align-items:center; gap:4px; flex-wrap:wrap; }
    .chip-btn { padding:3px 7px; border:1px solid var(--border,#3e4149); border-radius:999px; background:transparent; color:var(--muted-foreground,#9199a6); font-size:10.5px; cursor:pointer; }
    .chip-btn[aria-pressed="true"] { border-color:var(--foreground,#e8e8eb); background:var(--secondary,rgba(128,128,128,.22)); color:var(--foreground,#e8e8eb); font-weight:600; }
    .copy-btn { padding:3px 8px; border:1px solid var(--border,#3e4149); border-radius:6px; background:transparent; color:var(--foreground,#e8e8eb); font-size:10.5px; cursor:pointer; white-space:nowrap; }
    .copy-btn:hover { background:var(--secondary,rgba(128,128,128,.18)); }
    .req-list { display:grid; gap:6px; max-height:310px; overflow-y:auto; padding-right:2px; }
    .req-card { padding:7px 9px; border:1px solid color-mix(in srgb,var(--border,#3e4149) 70%,transparent); border-radius:8px; background:color-mix(in srgb,var(--secondary,rgba(128,128,128,.07)) 50%,transparent); }
    .req-head { display:flex; align-items:center; justify-content:space-between; gap:6px; margin-bottom:3px; font-size:11px; }
    .req-left { display:flex; align-items:center; gap:5px; min-width:0; }
    .src-badge { padding:1px 5px; border-radius:4px; font-size:9.5px; font-weight:600; background:color-mix(in srgb,var(--foreground,#e8e8eb) 11%,transparent); color:var(--foreground,#e8e8eb); flex:none; }
    .src-badge[data-src="subagent"] { background:rgba(96,165,250,.18); color:#93c5fd; }
    .src-badge[data-src="background"] { background:rgba(167,139,250,.18); color:#c4b5fd; }
    .src-badge[data-src="compaction"] { background:rgba(234,179,8,.18); color:#fde047; }
    .req-metrics { display:flex; flex-wrap:wrap; gap:3px 9px; font:10.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--secondary-foreground,#b6bbc4); font-variant-numeric:tabular-nums; }
    .req-tools { display:flex; flex-wrap:wrap; gap:4px; margin-top:4px; }
    .tool-chip { padding:1px 5px; border-radius:4px; background:color-mix(in srgb,var(--muted-foreground,#7d8795) 16%,transparent); font:10px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--muted-foreground,#9199a6); }
    .load-more-btn { width:100%; margin-top:6px; padding:5px 8px; border:1px dashed var(--border,#3e4149); border-radius:7px; background:transparent; color:var(--muted-foreground,#9199a6); font-size:11px; cursor:pointer; }
    .load-more-btn:hover { color:var(--foreground,#e8e8eb); background:var(--secondary,rgba(128,128,128,.12)); }
    .empty-state { padding:18px 8px; text-align:center; font-size:11.5px; color:var(--muted-foreground,#9199a6); }
  `;
  metricsShadow.appendChild(metricsStyle);

  const permanentListeners = [];
  const rings = [];
  let active = null;
  let disposed = false;
  let current = null;
  let currentMetrics = null;
  let currentSubagentMetrics = null;
  let currentSetting = null;
  let currentDetails = null;
  let currentGetDetails = null;
  let currentCacheSummary = null;
  let currentDetailsRevision = null;
  let currentDetailsSig = '';
  let currentModelLabel = null;
  let currentSnapshotLabel = null;
  let currentConversationId = null;
  let dataRevision = 0;
  let settingDirty = false;
  let applyFeedbackTimer = null;
  let quotaResetTimer = null;
  let cacheTtlTimer = null;
  let copyFeedbackTimer = null;
  let copyIdFeedbackTimer = null;
  let copyFeedbackText = '复制 Markdown';
  let activeCopyBtn = null;
  let activeReqList = null;
  let activeTab = 'overview';
  let barPrefsOpen = false;
  let requestFilter = 'all';
  let requestRenderLimit = 50;
  const tabRenderedRevision = {overview:-1, cache:-1, models:-1, requests:-1};
  let renderedRequestState = '';
  const BAR_PREFS_KEY = '__agh_bar_prefs_v1';
  const barPrefDefs = [
    ['context', '上下文', 'left'],
    ['fiveHour', '5h 额度', 'left'],
    ['weekly', '7d 额度', 'left'],
    ['ttftMs', '首字', 'right'],
    ['tps', 'TPS', 'right'],
    ['inputTokens', '输入', 'right'],
    ['outputTokens', '输出', 'right'],
    ['cacheHitRate', '缓存', 'right'],
    ['subagentPill', '子代理徽章', 'right'],
  ];
  function loadBarPrefs() {
    const prefs = {};
    for (const [key] of barPrefDefs) prefs[key] = true;
    try {
      const raw = window?.localStorage?.getItem?.(BAR_PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const [key] of barPrefDefs) {
            if (typeof parsed[key] === 'boolean') prefs[key] = parsed[key];
          }
        }
      }
    } catch {}
    return prefs;
  }
  function saveBarPrefs(prefs) {
    try { window?.localStorage?.setItem?.(BAR_PREFS_KEY, JSON.stringify(prefs)); } catch {}
  }
  const barPrefs = loadBarPrefs();
  const numericKeys = ['used', 'maxContext', 'modelCapacity', 'compactionReference'];
  const clampFraction = value => Math.max(0, Math.min(1, value));
  const fractionText = value => value === null ? '—' : `${Math.round(value * 100)}%`;
  const missReasonLabels = {
    'cold-start':'首轮冷启动',
    'ttl-expired':'TTL 过期',
    'model-switch':'模型切换',
    'compaction':'上下文压缩',
    'prefix-change':'前缀变动',
  };
  function formatTokens(value, digits) {
    if (value == null || !Number.isFinite(value)) return '—';
    if (value >= 1000000) {
      const formatted = (value / 1000000).toFixed(digits ?? 1);
      return `${digits === undefined ? Number(formatted) : formatted}M`;
    }
    return `${(value / 1000).toFixed(digits ?? 2)}K`;
  }
  function formatCompactMetric(value, format) {
    return value == null ? '—' : format(value).replace(/\.0(?=\D|$)/, '');
  }
  function formatClock(ms) {
    if (!(ms > 0)) return '—';
    const d = new Date(ms);
    const pad = v => String(v).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function clearChildren(node) {
    if (typeof node.replaceChildren === 'function') node.replaceChildren();
    else if (typeof node.removeChild === 'function') { while (node.firstChild) node.removeChild(node.firstChild); }
    else if (Array.isArray(node.children)) node.children.length = 0;
  }
  function listen(target, type, listener, options, collection = permanentListeners) {
    target.addEventListener(type, listener, options);
    collection.push(() => target.removeEventListener(type, listener, options));
  }
  function writeText(node, value) { if (node.textContent !== value) node.textContent = value; }
  function writeAttribute(node, name, value) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
  function clearHoverTimers(card) {
    if (card.enterTimer !== null) { window.clearTimeout(card.enterTimer); card.enterTimer = null; }
    if (card.leaveTimer !== null) { window.clearTimeout(card.leaveTimer); card.leaveTimer = null; }
  }
  function positionTooltip(ring) {
    if (!ring.open || !host.isConnected) return;
    const rect = ring.button.getBoundingClientRect(), bounds = ring.tooltip.getBoundingClientRect();
    const width = document.documentElement.clientWidth || window.innerWidth;
    const height = document.documentElement.clientHeight || window.innerHeight;
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const left = clamp(rect.left + rect.width / 2 - bounds.width / 2, 8, Math.max(8, width - bounds.width - 8));
    const preferredTop = rect.bottom + bounds.height <= height - 8 ? rect.bottom : rect.top - bounds.height;
    const top = clamp(preferredTop, 8, Math.max(8, height - bounds.height - 8));
    const x = `${Math.round(left)}px`, y = `${Math.round(top)}px`;
    if (ring.tooltip.style.left !== x) ring.tooltip.style.left = x;
    if (ring.tooltip.style.top !== y) ring.tooltip.style.top = y;
  }
  function dismiss(ring) {
    clearHoverTimers(ring);
    ring.pinned = ring.hovered = ring.focused = false;
    setOpen(ring, false);
  }
  function setOpen(ring, next) {
    if (disposed || next === ring.open || (next && !host.isConnected)) return;
    if (next && active && active !== ring) dismiss(active);
    ring.open = next;
    writeAttribute(ring.button, 'aria-expanded', String(next));
    if (next) {
      active = ring;
      if (ring === metricsCard) {
        ensureDetails();
        renderActiveMetricsTab();
      }
      ring.tooltip.hidden = false;
      if (ring.usePopover) {
        try { ring.tooltip.showPopover(); }
        catch { ring.tooltip.removeAttribute('popover'); ring.usePopover = false; }
      }
      positionTooltip(ring);
      let posRaf = null;
      const schedulePosition = () => {
        if (typeof window.requestAnimationFrame === 'function') {
          if (posRaf !== null) return;
          posRaf = window.requestAnimationFrame(() => { posRaf = null; positionTooltip(ring); });
        } else {
          positionTooltip(ring);
        }
      };
      ring.openListeners.push(() => {
        if (posRaf !== null && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(posRaf); posRaf = null;
        }
      });
      listen(window, 'resize', schedulePosition, {passive:true}, ring.openListeners);
      listen(document, 'scroll', schedulePosition, {capture:true, passive:true}, ring.openListeners);
      listen(document, 'pointerdown', event => {
        if (!event.composedPath().includes(ring.item)) dismiss(ring);
      }, true, ring.openListeners);
      listen(document, 'keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation();
          if (ring.tooltip.contains(ring.tooltip.getRootNode().activeElement)) ring.button.focus({preventScroll:true});
          dismiss(ring);
        }
      }, true, ring.openListeners);
    } else {
      for (const remove of ring.openListeners) remove();
      ring.openListeners = [];
      if (ring.usePopover && ring.tooltip.matches(':popover-open')) ring.tooltip.hidePopover();
      ring.tooltip.hidden = true;
      if (active === ring) active = null;
    }
    refreshQuotaCountdown();
    refreshCacheTtlTimer();
  }
  const ringBadges = {context:'上下文', 'five-hour':'5h', weekly:'7d'};
  function createRing(key, title, rows) {
    const item = document.createElement('span'); item.className = 'ring-item';
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'ring-trigger no-focus-agent-input'; button.dataset.ring = key;
    button.setAttribute('aria-label', `${title}：未返回`); button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-describedby', `context-${key}-tooltip`);
    const badge = document.createElement('span'); badge.className = 'ring-badge'; badge.textContent = ringBadges[key] ?? '';
    const percentage = document.createElement('span'); percentage.className = 'percentage'; percentage.textContent = '—';
    const barTrack = document.createElement('span'); barTrack.className = 'bar-track';
    const barFill = document.createElement('span'); barFill.className = 'bar-fill';
    barFill.hidden = true;
    barFill.setAttribute('hidden', '');
    barFill.style.transform = 'scaleX(0)';
    barTrack.appendChild(barFill);
    button.append(badge, percentage, barTrack);
    item.appendChild(button);
    shadow.appendChild(item);
    const tooltip = document.createElement('div'); tooltip.className = 'tooltip no-focus-agent-input';
    if (key !== 'context') tooltip.style.width = '300px';
    tooltip.id = `context-${key}-tooltip`; tooltip.setAttribute('role', key === 'context' ? 'dialog' : 'tooltip'); tooltip.hidden = true;
    if (key === 'context') {
      button.setAttribute('aria-haspopup', 'dialog'); button.setAttribute('aria-controls', tooltip.id);
      button.removeAttribute('aria-describedby'); tooltip.setAttribute('aria-label', contextOverridesEnabled ? '上下文用量与设置' : '上下文用量');
    }
    const usePopover = typeof tooltip.showPopover === 'function';
    if (usePopover) tooltip.setAttribute('popover', 'manual');
    const panel = document.createElement('div'); panel.className = 'panel';
    const heading = document.createElement('div'); heading.className = 'heading';
    const name = document.createElement('span'); name.className = 'title'; name.textContent = title; heading.appendChild(name);
    const details = document.createElement('dl'), values = {};
    for (const [rowKey, label] of rows) {
      const term = document.createElement('dt'); term.textContent = label;
      const value = document.createElement('dd'); value.textContent = '—';
      details.append(term, value); values[rowKey] = {term, value};
    }
    panel.append(heading, details); tooltip.appendChild(panel); item.appendChild(tooltip);
    const ring = {key, item, button, badge, percentage, barTrack, barFill, tooltip, panel, heading, details, values, usePopover,
      lastFraction:Symbol('initial'), open:false, hovered:false, focused:false, pinned:false, enterTimer:null, leaveTimer:null, openListeners:[]};
    rings.push(ring);
    bindTooltip(ring);
    renderFraction(ring, null);
    return ring;
  }
  function bindTooltip(ring) {
    listen(ring.item, 'pointerenter', event => {
      if (event?.pointerType === 'mouse' && active && active !== ring && active.pinned) return;
      clearHoverTimers(ring);
      ring.hovered = true;
      if (event?.pointerType === 'mouse' && !active) {
        ring.enterTimer = window.setTimeout(() => {
          ring.enterTimer = null;
          if (ring.hovered && !disposed && (!active || !active.pinned)) setOpen(ring, true);
        }, 130);
      } else {
        setOpen(ring, true);
      }
    });
    listen(ring.item, 'pointerleave', event => {
      clearHoverTimers(ring);
      ring.hovered = false;
      if (event?.pointerType === 'mouse' && ring.open && !ring.focused && !ring.pinned) {
        ring.leaveTimer = window.setTimeout(() => {
          ring.leaveTimer = null;
          if (!ring.hovered && !ring.focused && !ring.pinned && !disposed) setOpen(ring, false);
        }, 100);
      } else {
        setOpen(ring, ring.focused || ring.pinned);
      }
    });
    listen(ring.item, 'focusin', () => { clearHoverTimers(ring); ring.focused = true; setOpen(ring, true); });
    listen(ring.item, 'focusout', event => {
      if (event.relatedTarget && ring.item.contains?.(event.relatedTarget)) return;
      clearHoverTimers(ring);
      ring.focused = false; setOpen(ring, ring.hovered || ring.pinned);
    });
    listen(ring.button, 'pointerdown', event => { event.preventDefault(); event.stopPropagation(); });
    listen(ring.button, 'mousedown', event => { event.preventDefault(); event.stopPropagation(); });
    listen(ring.button, 'click', event => {
      event.preventDefault(); event.stopPropagation();
      clearHoverTimers(ring);
      if (ring.pinned) dismiss(ring); else { ring.pinned = true; setOpen(ring, true); }
    });
    listen(ring.button, 'keydown', event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); });
  }
  function toneFor(key, clamped) {
    return key === 'context'
      ? (clamped >= .9 ? 'red' : clamped >= .75 ? 'yellow' : 'green')
      : (clamped < .1 ? 'red' : clamped < .25 ? 'yellow' : 'green');
  }
  function renderFraction(ring, fraction) {
    writeText(ring.percentage, fractionText(fraction));
    if (ring.lastFraction === fraction) return;
    ring.lastFraction = fraction;
    const valid = fraction !== null && fraction !== undefined;
    const clamped = valid ? clampFraction(fraction) : 0;
    const tone = valid ? toneFor(ring.key, clamped) : 'green';
    if (ring.barFill) {
      if (!valid) {
        ring.barFill.hidden = true;
        ring.barFill.setAttribute('hidden', '');
        ring.barFill.style.transform = 'scaleX(0)';
      } else {
        ring.barFill.hidden = false;
        ring.barFill.removeAttribute('hidden');
        writeAttribute(ring.barFill, 'data-tone', tone);
        ring.barFill.style.transform = `scaleX(${Number(clamped.toFixed(4))})`;
      }
    }
  }

  const context = createRing('context', '上下文用量', [
    ['used', '当前已用上下文'], ['compactionReference', '压缩阈值'],
    ['modelCapacity', '总可用上下文'], ['ratio', '使用比例'],
  ]);
  const ctxMetaRow = document.createElement('div'); ctxMetaRow.className = 'ctx-meta'; ctxMetaRow.hidden = true;
  const ctxModelPill = document.createElement('span'); ctxModelPill.className = 'model-pill'; ctxModelPill.setAttribute('data-testid', 'context-model-pill'); ctxModelPill.hidden = true;
  const ctxBasisBadge = document.createElement('span'); ctxBasisBadge.className = 'basis-badge'; ctxBasisBadge.setAttribute('data-testid', 'context-basis-badge'); ctxBasisBadge.hidden = true;
  ctxMetaRow.append(ctxModelPill, ctxBasisBadge);
  const ctxProgress = document.createElement('div'); ctxProgress.className = 'ctx-progress'; ctxProgress.setAttribute('data-testid', 'context-progress-bar'); ctxProgress.hidden = true;
  const ctxProgressFill = document.createElement('div'); ctxProgressFill.className = 'ctx-progress-fill';
  const ctxThresholdMark = document.createElement('span'); ctxThresholdMark.className = 'ctx-threshold-mark'; ctxThresholdMark.hidden = true;
  ctxProgress.append(ctxProgressFill, ctxThresholdMark);
  // Insert meta badges and visual progress bar between heading and <dl> while keeping <dl> a direct child of context.panel.
  if (typeof context.details.before === 'function') {
    context.details.before(ctxMetaRow, ctxProgress);
  } else if (Array.isArray(context.panel.children)) {
    const idx = context.panel.children.indexOf(context.details);
    context.panel.children.splice(idx >= 0 ? idx : 1, 0, ctxMetaRow, ctxProgress);
    ctxMetaRow.parentElement = context.panel;
    ctxProgress.parentElement = context.panel;
  }

  const settingForm = document.createElement('form'); settingForm.className = 'context-settings';
  const settingTitle = document.createElement('strong'); settingTitle.className = 'title'; settingTitle.textContent = '上下文长度';
  const settingControls = document.createElement('div'); settingControls.className = 'setting-controls';
  const settingInputRow = document.createElement('label'); settingInputRow.className = 'setting-input';
  const settingInput = document.createElement('input');
  settingInput.type = 'number'; settingInput.min = '0.001'; settingInput.step = 'any'; settingInput.inputMode = 'decimal';
  settingInput.setAttribute('aria-label', '上下文长度，单位 K'); settingInput.setAttribute('data-testid', 'context-limit-input');
  const settingUnit = document.createElement('span'); settingUnit.textContent = 'K';
  settingInputRow.append(settingInput, settingUnit);
  const settingHint = document.createElement('div'); settingHint.className = 'setting-hint';
  const settingReferences = {};
  for (const [key, label] of [['current', '当前上下文'], ['defaultLimit', '默认上下文'], ['maxLimit', '最大上下文']]) {
    const item = document.createElement('span'); item.className = 'setting-reference';
    const name = document.createElement('span'); name.textContent = label;
    const value = document.createElement('span'); value.className = 'setting-reference-value'; value.textContent = '—';
    item.append(name, value); settingHint.appendChild(item); settingReferences[key] = value;
  }
  const settingEffective = document.createElement('span'); settingEffective.className = 'setting-effective'; settingEffective.hidden = true;
  settingHint.appendChild(settingEffective);
  const settingButtons = document.createElement('div'); settingButtons.className = 'setting-actions';
  const settingApply = document.createElement('button'); settingApply.type = 'submit'; settingApply.textContent = '应用';
  settingApply.setAttribute('data-testid', 'context-limit-apply');
  const settingReset = document.createElement('button'); settingReset.type = 'button'; settingReset.textContent = '恢复默认';
  settingReset.setAttribute('data-testid', 'context-limit-reset');
  settingButtons.append(settingApply, settingReset);
  settingControls.append(settingInputRow, settingButtons);
  const settingStatus = document.createElement('p'); settingStatus.className = 'setting-status'; settingStatus.setAttribute('role', 'status'); settingStatus.setAttribute('data-testid', 'context-limit-status');
  settingForm.setAttribute('data-testid', 'context-limit-form');
  settingForm.append(settingTitle, settingControls, settingHint, settingStatus);
  if (contextOverridesEnabled) {
    context.panel.prepend(createSubagentContextForm());
    context.panel.prepend(settingForm);
  }
  function clearApplyFeedback() {
    window.clearTimeout(applyFeedbackTimer); applyFeedbackTimer = null;
    writeText(settingApply, '应用');
  }
  listen(settingInput, 'input', () => { clearApplyFeedback(); settingDirty = true; settingInput.setCustomValidity(''); });
  listen(settingForm, 'submit', async event => {
    event.preventDefault(); event.stopPropagation();
    const tokens = Math.round(Number(settingInput.value) * 1000);
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 4294967295) {
      settingInput.setCustomValidity('请输入大于 0 且不超过 4294967.295 K 的上下文上限'); settingInput.reportValidity(); return;
    }
    if (settingApply.disabled) return;
    const modelKey = currentSetting?.modelKey;
    clearApplyFeedback(); writeText(settingApply, '保存中');
    const applied = await actions.setContextLimit(tokens);
    if (disposed || currentSetting?.modelKey !== modelKey) return;
    writeText(settingApply, applied ? '已保存' : '应用');
    if (applied) applyFeedbackTimer = window.setTimeout(clearApplyFeedback, 1800);
  });
  listen(settingReset, 'click', () => { clearApplyFeedback(); if (!settingReset.disabled) actions.setContextLimit?.(null); });
  for (const type of ['keydown', 'keyup', 'keypress']) listen(context.tooltip, type, event => event.stopPropagation());
  function updateSetting(setting, actualContext) {
    const modelChanged = currentSetting?.modelKey !== setting?.modelKey;
    const limitChanged = currentSetting?.customLimit !== setting?.customLimit || currentSetting?.effectiveLimit !== setting?.effectiveLimit;
    if (modelChanged) clearApplyFeedback();
    if (modelChanged || limitChanged || !settingDirty) {
      const tokens = setting?.customLimit ?? setting?.effectiveLimit ?? setting?.defaultLimit;
      settingInput.value = tokens > 0 ? String(tokens / 1000) : '';
      settingInput.setCustomValidity(''); settingDirty = false;
    }
    currentSetting = setting ? {...setting} : null;
    const pending = !setting || setting.pending;
    const unavailable = setting?.supported === false;
    settingInput.disabled = pending || unavailable;
    settingApply.disabled = pending || unavailable || typeof actions.setContextLimit !== 'function';
    settingReset.disabled = pending || unavailable || setting.customLimit === null || typeof actions.setContextLimit !== 'function';
    for (const [key, value] of Object.entries({current:actualContext, defaultLimit:setting?.defaultLimit, maxLimit:setting?.maxLimit})) {
      writeText(settingReferences[key], value > 0 ? formatTokens(value) : key === 'defaultLimit' && setting && !pending ? '后端默认' : '—');
    }
    const adjusted = setting?.customLimit !== null && setting?.effectiveLimit > 0 && setting.effectiveLimit !== setting.customLimit;
    settingEffective.hidden = !adjusted;
    writeText(settingEffective, adjusted ? `实际 ${formatTokens(setting.effectiveLimit)}` : '');
    const message = setting?.error || setting?.message || '';
    writeText(settingStatus, message);
    settingStatus.hidden = !message;
    writeAttribute(settingStatus, 'data-error', String(Boolean(setting?.error)));
  }
  function createSubagentContextForm() {
    const form = document.createElement('form'); form.className = 'context-settings';
    form.setAttribute('data-testid', 'subagent-context-form');
    const title = document.createElement('strong'); title.className = 'title'; title.textContent = '子智能体上下文';
    const controls = document.createElement('div'); controls.className = 'setting-controls';
    const inputRow = document.createElement('label'); inputRow.className = 'setting-input';
    const input = document.createElement('input');
    input.type = 'number'; input.min = '0.001'; input.step = 'any'; input.inputMode = 'decimal'; input.placeholder = '默认';
    input.setAttribute('aria-label', '子智能体上下文长度，单位 K'); input.setAttribute('data-testid', 'subagent-context-input');
    const unit = document.createElement('span'); unit.textContent = 'K'; inputRow.append(input, unit);
    const buttons = document.createElement('div'); buttons.className = 'setting-actions';
    const apply = document.createElement('button'); apply.type = 'submit'; apply.textContent = '应用';
    apply.setAttribute('data-testid', 'subagent-context-apply');
    const reset = document.createElement('button'); reset.type = 'button'; reset.textContent = '恢复默认';
    reset.setAttribute('data-testid', 'subagent-context-reset');
    buttons.append(apply, reset); controls.append(inputRow, buttons);
    const status = document.createElement('p'); status.className = 'setting-status'; status.setAttribute('role', 'status');
    status.setAttribute('data-testid', 'subagent-context-status');
    form.append(title, controls, status);

    const bridge = window.__antigravitySubagentContext;
    const connected = ['getStatus', 'setLimit', 'subscribe'].every(method => typeof bridge?.[method] === 'function');
    let state = null, loading = connected, saving = false, dirty = false, error = null, revision = 0;
    function renderStatus() {
      if (disposed) return;
      const disabled = !connected || loading || saving || !state;
      input.disabled = apply.disabled = disabled;
      reset.disabled = disabled || state.targetTokens === null;
      writeText(apply, saving ? '保存中' : '应用');
      const failure = error || state?.error;
      const message = !connected ? '子智能体上下文服务未连接' : failure || (saving ? '正在保存…' : state?.message ?? (loading ? '正在读取子智能体设置…' : ''));
      writeText(status, message); status.hidden = !message;
      writeAttribute(status, 'data-error', String(Boolean(failure)));
      if (context.open) positionTooltip(context);
    }
    function acceptStatus(next) {
      const changed = state?.targetTokens !== next.targetTokens;
      state = next; error = null;
      if (changed || !dirty) {
        input.value = state.targetTokens === null ? '' : String(state.targetTokens / 1000);
        input.setCustomValidity(''); dirty = false;
      }
      renderStatus();
    }
    async function save(tokens) {
      if (apply.disabled || disposed) return;
      const startedAtRevision = revision;
      saving = true; error = null; renderStatus();
      try {
        const next = await bridge.setLimit(tokens);
        if (disposed) return;
        if (revision === startedAtRevision) acceptStatus(next);
      } catch (failure) {
        if (disposed) return;
        error = `保存失败，原设置已保留：${failure?.message ?? String(failure)}`;
        input.value = state.targetTokens === null ? '' : String(state.targetTokens / 1000);
        dirty = false;
      } finally {
        if (!disposed) {
          if (state?.error) {
            input.value = state.targetTokens === null ? '' : String(state.targetTokens / 1000);
            dirty = false;
          }
          saving = false; renderStatus();
        }
      }
    }
    listen(input, 'input', () => { dirty = true; input.setCustomValidity(''); });
    listen(form, 'submit', event => {
      event.preventDefault(); event.stopPropagation();
      if (apply.disabled) return;
      const tokens = Math.round(Number(input.value) * 1000);
      if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 4294967295) {
        input.setCustomValidity('请输入大于 0 且不超过 4294967.295 K 的上下文上限'); input.reportValidity(); return;
      }
      void save(tokens);
    });
    listen(reset, 'click', event => { event.preventDefault(); event.stopPropagation(); if (!reset.disabled) void save(null); });
    renderStatus();
    if (connected) {
      const initialRevision = revision;
      const unsubscribe = bridge.subscribe(next => {
        if (disposed) return;
        revision++; acceptStatus(next);
      });
      permanentListeners.push(unsubscribe);
      Promise.resolve().then(() => bridge.getStatus()).then(next => {
        if (disposed) return;
        if (revision === initialRevision) acceptStatus(next);
      }).catch(failure => {
        if (!disposed && revision === initialRevision) error = `无法读取子智能体设置：${failure?.message ?? String(failure)}`;
      }).finally(() => {
        if (!disposed) { loading = false; renderStatus(); }
      });
    }
    return form;
  }
  const quotaRows = [['remaining', '剩余比例'], ['resetAt', '恢复时间']];
  const fiveHour = createRing('five-hour', '5 小时额度', quotaRows);
  const weekly = createRing('weekly', '每周额度', quotaRows);

  const metricDefinitions = [
    ['ttftMs', '首字', value => `${(value / 1000).toFixed(1)}s`],
    ['tps', 'TPS', value => value.toFixed(1)],
    ['inputTokens', '输入', value => formatTokens(value, 1), value => `${(value / 1000).toFixed(1)}K`],
    ['outputTokens', '输出', value => formatTokens(value, 1), value => `${(value / 1000).toFixed(1)}K`],
    ['cacheHitRate', '缓存', value => `${(value * 100).toFixed(1)}%`],
  ];
  const metricsGroup = document.createElement('span'); metricsGroup.className = 'metrics-group';
  const metricsLine = document.createElement('button'); metricsLine.type = 'button'; metricsLine.className = 'metrics-line no-focus-agent-input';
  metricsLine.setAttribute('aria-label', '查看用量统计与详情'); metricsLine.setAttribute('aria-expanded', 'false');
  metricsLine.setAttribute('aria-describedby', 'conversation-metrics-tooltip');
  metricsLine.setAttribute('data-testid', 'metrics-trigger');
  const speedSeg = document.createElement('span'); speedSeg.className = 'metric-seg metric-seg-speed';
  const segSep = document.createElement('span'); segSep.className = 'metric-sep'; segSep.textContent = '·'; segSep.setAttribute('aria-hidden', 'true');
  const usageSeg = document.createElement('span'); usageSeg.className = 'metric-seg metric-seg-usage';
  const cacheDot = document.createElement('span'); cacheDot.className = 'cache-dot'; cacheDot.setAttribute('data-testid', 'cache-health-dot'); cacheDot.setAttribute('data-health', 'idle');
  const subagentPill = document.createElement('span'); subagentPill.className = 'subagent-pill'; subagentPill.setAttribute('data-testid', 'subagent-pill'); subagentPill.hidden = true;
  const metricsTooltip = document.createElement('div'); metricsTooltip.className = 'tooltip no-focus-agent-input';
  metricsTooltip.id = 'conversation-metrics-tooltip'; metricsTooltip.setAttribute('role', 'dialog'); metricsTooltip.setAttribute('aria-label', '用量与性能详情'); metricsTooltip.hidden = true;
  const metricsPopover = typeof metricsTooltip.showPopover === 'function';
  if (metricsPopover) metricsTooltip.setAttribute('popover', 'manual');
  const metricsPanel = document.createElement('div'); metricsPanel.className = 'panel metrics-panel';

  const tabDefs = [
    ['overview', '概览'],
    ['cache', '详细缓存'],
    ['models', '模型与后台'],
    ['requests', '详细请求'],
  ];
  const tabsBar = document.createElement('div'); tabsBar.className = 'tabs-bar'; tabsBar.setAttribute('role', 'tablist');
  const tabButtons = {};
  const tabPanels = {};
  for (const [key, label] of tabDefs) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'tab-btn'; btn.dataset.tab = key;
    btn.setAttribute('role', 'tab'); btn.setAttribute('aria-selected', String(key === activeTab));
    btn.setAttribute('data-testid', `metrics-tab-${key}`);
    btn.textContent = label;
    listen(btn, 'click', event => {
      event.preventDefault(); event.stopPropagation();
      selectTab(key);
    });
    tabsBar.appendChild(btn);
    tabButtons[key] = btn;
    const body = document.createElement('div');
    body.className = 'tab-body'; body.dataset.tabPanel = key;
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('data-testid', `metrics-panel-${key}`);
    body.hidden = key !== activeTab;
    tabPanels[key] = body;
  }
  const copyIdBtn = document.createElement('button');
  copyIdBtn.type = 'button'; copyIdBtn.className = 'copy-id-btn';
  copyIdBtn.setAttribute('data-testid', 'copy-conversation-id');
  copyIdBtn.setAttribute('aria-label', '复制会话 ID');
  copyIdBtn.setAttribute('title', '复制会话 ID');
  copyIdBtn.textContent = '复制 ID';
  copyIdBtn.hidden = true;
  listen(copyIdBtn, 'click', event => {
    event.preventDefault(); event.stopPropagation();
    if (!currentConversationId) return;
    copyToClipboard(currentConversationId, ok => {
      if (disposed) return;
      writeText(copyIdBtn, ok ? '已复制 ID' : '复制失败');
      window.clearTimeout(copyIdFeedbackTimer);
      copyIdFeedbackTimer = window.setTimeout(() => {
        copyIdFeedbackTimer = null;
        if (!disposed) writeText(copyIdBtn, '复制 ID');
      }, 1800);
    });
  });
  tabsBar.appendChild(copyIdBtn);
  metricsPanel.appendChild(tabsBar);
  for (const [key] of tabDefs) metricsPanel.appendChild(tabPanels[key]);

  // Tab 1 (Overview) skeleton
  const metricsTable = document.createElement('table');
  const tableHead = metricsTable.createTHead().insertRow();
  for (const label of ['', '主智能体', '子智能体']) {
    const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = label; tableHead.appendChild(cell);
  }
  const subagentHeading = tableHead.lastChild;
  const tableBody = metricsTable.createTBody();
  const metrics = metricDefinitions.map(([key, label, format, cardFormat = format]) => {
    const item = document.createElement('span'); item.className = 'metric'; item.dataset.metric = key;
    const name = document.createElement('span'); name.className = 'metric-label'; name.textContent = label;
    const value = document.createElement('span'); value.className = 'metric-value'; value.textContent = '—';
    item.append(name, value);
    if (key === 'ttftMs' || key === 'tps') speedSeg.appendChild(item); else usageSeg.appendChild(item);
    const row = tableBody.insertRow(), term = document.createElement('th');
    term.scope = 'row'; term.textContent = label; row.appendChild(term);
    const mainCell = row.insertCell(), subagentCell = row.insertCell();
    return {key, label, item, value, mainCell, subagentCell, format, cardFormat, text:'—'};
  });
  const metricsByKey = Object.create(null);
  for (let i = 0; i < metrics.length; i++) metricsByKey[metrics[i].key] = metrics[i];
  const totalRow = tableBody.insertRow(); totalRow.className = 'total-row';
  const totalTerm = document.createElement('th'); totalTerm.scope = 'row'; totalTerm.textContent = '总计'; totalRow.appendChild(totalTerm);
  const totalMainCell = totalRow.insertCell(); totalMainCell.textContent = '—';
  const totalSubagentCell = totalRow.insertCell(); totalSubagentCell.textContent = '—'; totalSubagentCell.hidden = true;
  const overviewExtra = document.createElement('div');
  const barPrefsSection = document.createElement('div'); barPrefsSection.className = 'bar-prefs';
  barPrefsSection.setAttribute('data-testid', 'bar-prefs-section');
  const barPrefsHead = document.createElement('div'); barPrefsHead.className = 'bar-prefs-head';
  const barPrefsToggle = document.createElement('button');
  barPrefsToggle.type = 'button'; barPrefsToggle.className = 'bar-prefs-toggle';
  barPrefsToggle.setAttribute('data-testid', 'bar-prefs-toggle');
  barPrefsToggle.setAttribute('aria-expanded', 'false');
  barPrefsToggle.textContent = '自定义底栏显示 ▸';
  const barPrefsReset = document.createElement('button');
  barPrefsReset.type = 'button'; barPrefsReset.className = 'bar-prefs-reset';
  barPrefsReset.setAttribute('data-testid', 'bar-prefs-reset');
  barPrefsReset.textContent = '恢复默认';
  barPrefsReset.hidden = true;
  barPrefsHead.append(barPrefsToggle, barPrefsReset);
  const barPrefsBody = document.createElement('div'); barPrefsBody.className = 'bar-prefs-body';
  barPrefsBody.setAttribute('data-testid', 'bar-prefs-body');
  barPrefsBody.hidden = true;
  const barPrefButtons = {};
  for (const [group, groupLabel] of [['left', '左侧'], ['right', '右侧']]) {
    const row = document.createElement('div'); row.className = 'bar-prefs-row';
    const labelEl = document.createElement('span'); labelEl.className = 'bar-prefs-group-label'; labelEl.textContent = groupLabel;
    const chips = document.createElement('div'); chips.className = 'bar-prefs-chips';
    for (const [key, label, side] of barPrefDefs) {
      if (side !== group) continue;
      const chip = document.createElement('button');
      chip.type = 'button'; chip.className = 'chip-btn';
      chip.dataset.prefKey = key;
      chip.setAttribute('data-testid', `bar-pref-${key}`);
      chip.setAttribute('aria-pressed', String(barPrefs[key]));
      chip.textContent = label;
      listen(chip, 'click', event => {
        event.preventDefault(); event.stopPropagation();
        barPrefs[key] = !barPrefs[key];
        saveBarPrefs(barPrefs);
        applyBarPrefs();
        if (metricsCard.open) positionTooltip(metricsCard);
      });
      barPrefButtons[key] = chip;
      chips.appendChild(chip);
    }
    row.append(labelEl, chips);
    barPrefsBody.appendChild(row);
  }
  listen(barPrefsToggle, 'click', event => {
    event.preventDefault(); event.stopPropagation();
    barPrefsOpen = !barPrefsOpen;
    barPrefsBody.hidden = !barPrefsOpen;
    writeAttribute(barPrefsToggle, 'aria-expanded', String(barPrefsOpen));
    writeText(barPrefsToggle, barPrefsOpen ? '自定义底栏显示 ▾' : '自定义底栏显示 ▸');
    if (metricsCard.open) positionTooltip(metricsCard);
  });
  listen(barPrefsReset, 'click', event => {
    event.preventDefault(); event.stopPropagation();
    for (const [key] of barPrefDefs) barPrefs[key] = true;
    saveBarPrefs(barPrefs);
    applyBarPrefs();
    if (metricsCard.open) positionTooltip(metricsCard);
  });
  barPrefsSection.append(barPrefsHead, barPrefsBody);
  tabPanels.overview.append(metricsTable, overviewExtra, barPrefsSection);

  const metricsFallbackIcon = document.createElement('span');
  metricsFallbackIcon.className = 'metrics-fallback-icon';
  metricsFallbackIcon.setAttribute('data-testid', 'metrics-fallback-icon');
  metricsFallbackIcon.textContent = '≡ 用量';
  metricsFallbackIcon.hidden = true;
  usageSeg.appendChild(cacheDot);
  metricsLine.append(speedSeg, segSep, usageSeg, subagentPill, metricsFallbackIcon);
  metricsTooltip.appendChild(metricsPanel);
  metricsGroup.append(metricsLine, metricsTooltip); metricsShadow.appendChild(metricsGroup);
  const metricsCard = {item:metricsGroup, button:metricsLine, tooltip:metricsTooltip, usePopover:metricsPopover,
    open:false, hovered:false, focused:false, pinned:false, enterTimer:null, leaveTimer:null, openListeners:[]};
  bindTooltip(metricsCard);
  for (const type of ['keydown', 'keyup', 'keypress']) listen(metricsTooltip, type, event => event.stopPropagation());

  function cacheHealth(diag, now = Date.now()) {
    if (!diag) return 'idle';
    const lastMs = diag.lastFinishedAtMs;
    const windowMs = diag.ttlWindowMs || 300000;
    if (lastMs > 0) {
      const remaining = windowMs - (now - lastMs);
      if (remaining <= 0) return 'idle';
      if (diag.lastTurnColdMiss) return 'cold';
      if (remaining < 60000) return 'expiring';
      return 'warm';
    }
    if (diag.lastTurnColdMiss) return 'cold';
    if (diag.overallHitRate !== null && diag.overallHitRate >= 0.25) return 'warm';
    return 'idle';
  }
  function ensureDetails() {
    if (!currentDetails && typeof currentGetDetails === 'function') {
      currentDetails = currentGetDetails() ?? null;
    }
    return currentDetails;
  }
  function updateCacheDot() {
    writeAttribute(cacheDot, 'data-health', cacheHealth(currentDetails?.cacheDiagnostics ?? currentCacheSummary));
  }

  // Zero-reflow responsive density folding using ResizeObserver width + pure math estimation.
  let observedHostWidth = null;
  let currentDensity = 'full';
  function hasVisibleSubagentPill() {
    return barPrefs.subagentPill && Boolean(currentSubagentMetrics && (currentSubagentMetrics.count ?? 0) > 0);
  }
  function estimateWidthFor(density) {
    const valPx = key => (metricsByKey[key]?.text?.length ?? 1) * 6.5;
    const showSub = hasVisibleSubagentPill();
    const subPx = showSub ? (String(currentSubagentMetrics.count).length * 6.5 + 50) : 0;
    const ttftPx = barPrefs.ttftMs ? (25 + valPx('ttftMs')) : 0;
    const tpsPx = barPrefs.tps ? (25 + valPx('tps')) : 0;
    const inPx = barPrefs.inputTokens ? (25 + valPx('inputTokens')) : 0;
    const outPx = barPrefs.outputTokens ? (25 + valPx('outputTokens')) : 0;
    const cachePx = barPrefs.cacheHitRate ? (25 + valPx('cacheHitRate') + 13) : 0;
    const baseChrome = 22;
    const subGap = subPx ? subPx + 6 : 0;
    const joinSeg = widths => {
      let sum = 0, count = 0;
      for (let i = 0; i < widths.length; i++) {
        if (widths[i] > 0) { sum += widths[i]; count++; }
      }
      return count > 1 ? sum + (count - 1) * 7 : sum;
    };
    if (density === 'icon') {
      return baseChrome + (barPrefs.cacheHitRate ? (valPx('cacheHitRate') + 13) : 42);
    }
    const speedW = density === 'full' ? joinSeg([ttftPx, tpsPx])
      : density === 'compact' ? tpsPx
      : 0;
    const usageW = joinSeg([inPx, outPx, cachePx]);
    const sepGap = (speedW > 0 && usageW > 0) ? 18 : 0;
    const contentW = speedW + sepGap + usageW + subGap;
    return baseChrome + (contentW > 0 ? contentW : 42);
  }
  function syncFallbackEntry(density = currentDensity) {
    const hasSpeed = density === 'full'
      ? (barPrefs.ttftMs || barPrefs.tps)
      : density === 'compact'
        ? barPrefs.tps
        : false;
    const hasUsage = density === 'icon'
      ? barPrefs.cacheHitRate
      : (barPrefs.inputTokens || barPrefs.outputTokens || barPrefs.cacheHitRate);
    speedSeg.hidden = !hasSpeed;
    usageSeg.hidden = !hasUsage;
    segSep.hidden = !(hasSpeed && hasUsage);
    const hasSub = density !== 'icon' && hasVisibleSubagentPill();
    metricsFallbackIcon.hidden = Boolean(hasSpeed || hasUsage || hasSub);
  }
  function applyDensity(hostWidth = observedHostWidth) {
    if (disposed) return;
    let next = 'full';
    if (typeof hostWidth === 'number' && Number.isFinite(hostWidth) && hostWidth > 0) {
      if (estimateWidthFor('full') <= hostWidth) next = 'full';
      else if (estimateWidthFor('compact') <= hostWidth) next = 'compact';
      else if (estimateWidthFor('minimal') <= hostWidth) next = 'minimal';
      else next = 'icon';
    }
    if (next !== currentDensity) {
      currentDensity = next;
      writeAttribute(metricsHost, 'data-density', next);
    }
    syncFallbackEntry(next);
  }
  function applyBarPrefs() {
    if (disposed) return;
    context.item.hidden = !barPrefs.context;
    fiveHour.item.hidden = !barPrefs.fiveHour;
    weekly.item.hidden = !barPrefs.weekly;
    if (!barPrefs.context && context.open) dismiss(context);
    if (!barPrefs.fiveHour && fiveHour.open) dismiss(fiveHour);
    if (!barPrefs.weekly && weekly.open) dismiss(weekly);
    host.hidden = !barPrefs.context && !barPrefs.fiveHour && !barPrefs.weekly;
    for (const key of ['ttftMs', 'tps', 'inputTokens', 'outputTokens', 'cacheHitRate']) {
      metricsByKey[key].item.hidden = !barPrefs[key];
    }
    cacheDot.hidden = !barPrefs.cacheHitRate;
    subagentPill.hidden = !hasVisibleSubagentPill();
    let anyCustom = false;
    for (const [key] of barPrefDefs) {
      if (!barPrefs[key]) anyCustom = true;
      if (barPrefButtons[key]) writeAttribute(barPrefButtons[key], 'aria-pressed', String(barPrefs[key]));
    }
    barPrefsReset.hidden = !anyCustom;
    applyDensity();
  }
  applyBarPrefs();
  const metricsResize = typeof window.ResizeObserver === 'function' ? new window.ResizeObserver(entries => {
    const entry = entries?.[0];
    const width = entry?.contentBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width ?? null;
    if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
      observedHostWidth = width;
      applyDensity(width);
    }
  }) : null;
  metricsResize?.observe(metricsHost);

  function selectTab(nextTab) {
    if (activeTab === nextTab) return;
    activeTab = nextTab;
    for (const [key] of tabDefs) {
      writeAttribute(tabButtons[key], 'aria-selected', String(key === activeTab));
      tabPanels[key].hidden = key !== activeTab;
    }
    if (metricsCard.open) {
      renderActiveMetricsTab();
      positionTooltip(metricsCard);
    }
    refreshCacheTtlTimer();
  }

  let cacheTtlNode = null;
  function formatTtlState(diag, now = Date.now()) {
    const windowMs = diag?.ttlWindowMs || 300000;
    const lastMs = diag?.lastFinishedAtMs;
    if (!(lastMs > 0)) return {text:'暂无保活计时', health:'idle', remainingMs:0};
    const remaining = windowMs - (now - lastMs);
    if (remaining <= 0) return {text:'缓存窗口已过期 (>5m)', health:'cold', remainingMs:0};
    const sec = Math.ceil(remaining / 1000);
    const min = Math.floor(sec / 60), remSec = sec % 60;
    const clock = `${min}:${String(remSec).padStart(2, '0')}`;
    const health = remaining < 60000 ? 'expiring' : 'warm';
    return {text:`缓存保活 · 剩余 ${clock}`, health, remainingMs:remaining};
  }
  function refreshCacheTtlTimer() {
    window.clearTimeout(cacheTtlTimer); cacheTtlTimer = null;
    if (disposed || !metricsCard.open || activeTab !== 'cache') return;
    const diag = ensureDetails()?.cacheDiagnostics ?? currentCacheSummary;
    const state = formatTtlState(diag);
    if (cacheTtlNode) {
      writeText(cacheTtlNode, state.text);
      writeAttribute(cacheTtlNode, 'data-health', state.health);
    }
    updateCacheDot();
    if (state.remainingMs > 0) {
      cacheTtlTimer = window.setTimeout(refreshCacheTtlTimer, 1000);
    }
  }

  function renderOverviewTab() {
    const details = ensureDetails();
    subagentHeading.hidden = !currentSubagentMetrics;
    writeText(subagentHeading, currentSubagentMetrics ? `子智能体 (${currentSubagentMetrics.count ?? 0})` : '子智能体');
    for (const {key, mainCell, subagentCell, cardFormat} of metrics) {
      writeText(mainCell, formatCompactMetric(currentMetrics?.[key], cardFormat));
      writeText(subagentCell, formatCompactMetric(currentSubagentMetrics?.[key], cardFormat));
      subagentCell.hidden = !currentSubagentMetrics;
    }
    writeText(totalMainCell, currentMetrics?.conversationTokens != null ? formatTokens(currentMetrics.conversationTokens, 1) : '—');
    writeText(totalSubagentCell, currentSubagentMetrics?.conversationTokens != null ? formatTokens(currentSubagentMetrics.conversationTokens, 1) : '—');
    totalSubagentCell.hidden = !currentSubagentMetrics;

    clearChildren(overviewExtra);
    const totalIn = (currentMetrics?.inputTokens ?? 0) + (currentSubagentMetrics?.inputTokens ?? 0);
    const totalOut = (currentMetrics?.outputTokens ?? 0) + (currentSubagentMetrics?.outputTokens ?? 0);
    const totalConv = (currentMetrics?.conversationTokens ?? 0) + (currentSubagentMetrics?.conversationTokens ?? 0);
    const groupsForCache = details?.modelBreakdown?.groups;
    const totalCacheRead = groupsForCache?.length
      ? groupsForCache.reduce((sum, g) => sum + (g.source !== 'background' ? (g.cache ?? 0) : 0), 0)
      : (details?.cacheDiagnostics?.cacheRead ?? 0);
    const hasAny = currentMetrics?.conversationTokens != null || currentSubagentMetrics?.conversationTokens != null;
    const grid = document.createElement('div'); grid.className = 'summary-grid';
    for (const [label, value] of [
      ['总 Token 消耗', hasAny ? formatTokens(totalConv, 1) : '—'],
      ['总缓存读取', hasAny ? formatTokens(totalCacheRead, 1) : '—'],
      ['总输入 Token', hasAny ? formatTokens(totalIn, 1) : '—'],
      ['总输出 Token', hasAny ? formatTokens(totalOut, 1) : '—'],
    ]) {
      const card = document.createElement('div'); card.className = 'stat-card';
      const l = document.createElement('span'); l.className = 'stat-label'; l.textContent = label;
      const v = document.createElement('span'); v.className = 'stat-val'; v.textContent = value;
      card.append(l, v); grid.appendChild(card);
    }
    overviewExtra.appendChild(grid);

    const bars = document.createElement('div'); bars.className = 'quick-bars';
    const limit = current?.maxContext > 0 ? current.maxContext : current?.compactionReference > 0 ? current.compactionReference : null;
    const ctxFrac = current?.used != null && limit ? clampFraction(current.used / limit) : null;
    const fiveFrac = current?.fiveHourQuota?.disabled ? null : current?.fiveHourQuota?.remainingFraction ?? null;
    const weekFrac = current?.weeklyQuota?.disabled ? null : current?.weeklyQuota?.remainingFraction ?? null;
    for (const [label, frac, kind] of [['上下文', ctxFrac, 'context'], ['5h 剩余', fiveFrac, 'quota'], ['每周剩余', weekFrac, 'quota']]) {
      const row = document.createElement('div'); row.className = 'qbar-row';
      const l = document.createElement('span'); l.className = 'qbar-label'; l.textContent = label;
      const track = document.createElement('div'); track.className = 'qbar-track';
      const fill = document.createElement('div'); fill.className = 'qbar-fill';
      fill.style.width = frac === null ? '0%' : `${Math.round(frac * 100)}%`;
      if (frac !== null) writeAttribute(fill, 'data-tone', toneFor(kind, frac));
      track.appendChild(fill);
      const val = document.createElement('span'); val.className = 'qbar-val'; val.textContent = fractionText(frac);
      row.append(l, track, val); bars.appendChild(row);
    }
    overviewExtra.appendChild(bars);
    tabRenderedRevision.overview = dataRevision;
  }

  function renderCacheTab() {
    const body = tabPanels.cache;
    clearChildren(body);
    cacheTtlNode = null;
    const diag = ensureDetails()?.cacheDiagnostics;
    if (!diag || (!diag.turns.length && diag.overallHitRate === null)) {
      const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = '暂无缓存诊断数据';
      body.appendChild(empty);
      tabRenderedRevision.cache = dataRevision;
      return;
    }
    const hero = document.createElement('div'); hero.className = 'cache-hero';
    const big = document.createElement('span'); big.className = 'cache-big';
    const rate = diag.overallHitRate;
    big.textContent = rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
    const bigTone = rate === null ? 'idle' : rate >= 0.6 ? 'green' : rate >= 0.25 ? 'yellow' : 'red';
    writeAttribute(big, 'data-tone', bigTone);
    const ttl = document.createElement('span'); ttl.className = 'ttl-pill'; ttl.setAttribute('data-testid', 'cache-ttl-countdown');
    const ttlState = formatTtlState(diag);
    ttl.textContent = ttlState.text;
    writeAttribute(ttl, 'data-health', ttlState.health);
    cacheTtlNode = ttl;
    hero.append(big, ttl);
    body.appendChild(hero);

    const saved = document.createElement('div'); saved.className = 'cache-saved';
    saved.textContent = `等效节省输入 ${formatTokens(diag.savedTokens, 1)} · 冷未命中 ${diag.coldMissCount} 次`;
    body.appendChild(saved);

    const totalBar = diag.cacheRead + diag.uncachedInput + diag.cacheWrite;
    const bar = document.createElement('div'); bar.className = 'cache-bar';
    if (totalBar > 0) {
      for (const [cls, value] of [['cb-read', diag.cacheRead], ['cb-uncached', diag.uncachedInput], ['cb-write', diag.cacheWrite]]) {
        if (value <= 0) continue;
        const seg = document.createElement('span'); seg.className = cls;
        seg.style.width = `${(value / totalBar * 100).toFixed(2)}%`;
        bar.appendChild(seg);
      }
    }
    body.appendChild(bar);

    const legend = document.createElement('div'); legend.className = 'cache-legend';
    for (const [color, label, value] of [
      ['#22c55e', '缓存读取', diag.cacheRead],
      ['#eab308', '未命中输入', diag.uncachedInput],
      ['#60a5fa', '缓存写入', diag.cacheWrite],
    ]) {
      const item = document.createElement('span'); item.className = 'legend-item';
      const sw = document.createElement('span'); sw.className = 'legend-swatch'; sw.style.background = color;
      const txt = document.createElement('span'); txt.textContent = `${label} ${formatTokens(value, 1)}`;
      item.append(sw, txt); legend.appendChild(item);
    }
    body.appendChild(legend);

    const sparkTurns = diag.turns.slice(-30);
    const sparkWrap = document.createElement('div'); sparkWrap.className = 'spark-wrap';
    const sparkTitle = document.createElement('div'); sparkTitle.className = 'spark-title';
    const stLeft = document.createElement('span'); stLeft.textContent = `逐轮命中率趋势（近 ${sparkTurns.length} 轮）`;
    const stRight = document.createElement('span'); stRight.textContent = diag.lastTurnHitRate != null ? `最新 ${Math.round(diag.lastTurnHitRate * 100)}%` : '';
    sparkTitle.append(stLeft, stRight);
    sparkWrap.appendChild(sparkTitle);

    if (sparkTurns.length && typeof document.createElementNS === 'function') {
      const svgNS = 'http://www.w3.org/2000/svg';
      const w = 360, h = 76, padX = 8, padY = 8;
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      svg.setAttribute('class', 'spark-svg');
      svg.setAttribute('data-testid', 'cache-sparkline');
      for (const ratio of [0, 0.5, 1]) {
        const y = padY + (1 - ratio) * (h - padY * 2);
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', String(padX)); line.setAttribute('x2', String(w - padX));
        line.setAttribute('y1', String(y)); line.setAttribute('y2', String(y));
        line.setAttribute('stroke', 'currentColor'); line.setAttribute('stroke-opacity', '0.14');
        line.setAttribute('stroke-width', '1');
        svg.appendChild(line);
      }
      const points = sparkTurns.map((turn, idx) => {
        const x = sparkTurns.length === 1 ? w / 2 : padX + (idx / (sparkTurns.length - 1)) * (w - padX * 2);
        const hr = turn.hitRate ?? 0;
        const y = padY + (1 - clampFraction(hr)) * (h - padY * 2);
        return {x, y, turn};
      });
      if (points.length >= 2) {
        const polyline = document.createElementNS(svgNS, 'polyline');
        polyline.setAttribute('fill', 'none');
        polyline.setAttribute('stroke', '#22c55e');
        polyline.setAttribute('stroke-width', '1.8');
        polyline.setAttribute('points', points.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
        svg.appendChild(polyline);
      }
      for (const pt of points) {
        const dot = document.createElementNS(svgNS, 'circle');
        dot.setAttribute('cx', pt.x.toFixed(1));
        dot.setAttribute('cy', pt.y.toFixed(1));
        dot.setAttribute('r', pt.turn.coldMiss ? '3.5' : '2.4');
        dot.setAttribute('fill', pt.turn.coldMiss ? '#ef4444' : '#22c55e');
        if (pt.turn.coldMiss) {
          dot.setAttribute('data-cold-miss', 'true');
          if (pt.turn.missReason) dot.setAttribute('data-miss-reason', pt.turn.missReason);
        }
        svg.appendChild(dot);
      }
      sparkWrap.appendChild(svg);
    }
    body.appendChild(sparkWrap);

    const misses = diag.turns.filter(turn => turn.coldMiss).slice(-5).reverse();
    if (misses.length) {
      const list = document.createElement('div'); list.className = 'miss-list';
      for (const turn of misses) {
        const row = document.createElement('div'); row.className = 'miss-row';
        const left = document.createElement('span');
        left.textContent = `#${turn.index + 1} · ${turn.modelLabel || '未知模型'} · 命中 ${turn.hitRate != null ? `${Math.round(turn.hitRate * 100)}%` : '—'}`;
        const tag = document.createElement('span'); tag.className = 'miss-tag';
        tag.textContent = missReasonLabels[turn.missReason] ?? turn.missReason ?? '冷未命中';
        row.append(left, tag); list.appendChild(row);
      }
      body.appendChild(list);
    }
    tabRenderedRevision.cache = dataRevision;
  }

  function renderModelsTab() {
    const body = tabPanels.models;
    clearChildren(body);
    const breakdown = ensureDetails()?.modelBreakdown;
    const groups = breakdown?.groups ?? [];
    const subagents = breakdown?.subagents ?? [];
    if (!groups.length && !subagents.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state'; empty.textContent = '暂无模型调用记录';
      body.appendChild(empty);
      tabRenderedRevision.models = dataRevision;
      return;
    }
    const sections = [
      ['main', '主对话模型'],
      ['subagent', '子智能体 / 协作群模型'],
      ['background', '后台与压缩调用'],
    ];
    for (const [src, title] of sections) {
      const items = groups.filter(g => g.source === src);
      if (!items.length) continue;
      const hdr = document.createElement('div'); hdr.className = 'section-hdr'; hdr.textContent = title;
      body.appendChild(hdr);
      for (const g of items) {
        const card = document.createElement('div'); card.className = 'model-card';
        const top = document.createElement('div'); top.className = 'model-top';
        const name = document.createElement('span'); name.className = 'model-name'; name.textContent = g.modelLabel;
        const calls = document.createElement('span'); calls.className = 'model-calls';
        calls.textContent = `${g.calls} 次${src === 'subagent' && g.agentCount > 0 ? ` · ${g.agentCount} 代理` : ''}${g.retries > 0 ? ` · 重试 ${g.retries}` : ''}`;
        top.append(name, calls);
        const stats = document.createElement('div'); stats.className = 'model-stats';
        const totalIn = g.input + g.cache;
        const parts = [
          `输入 ${formatTokens(totalIn, 1)}`,
          `缓存 ${g.hitRate != null ? `${(g.hitRate * 100).toFixed(1)}%` : '—'}`,
          `输出 ${formatTokens(g.output, 1)}${g.thinking > 0 ? ` (思考 ${formatTokens(g.thinking, 1)})` : ''}`,
          `首字 ${g.avgTtftMs != null ? `${(g.avgTtftMs / 1000).toFixed(1)}s` : '—'}`,
          `TPS ${g.avgTps != null ? g.avgTps.toFixed(1) : '—'}`,
        ];
        for (const p of parts) { const s = document.createElement('span'); s.textContent = p; stats.appendChild(s); }
        card.append(top, stats); body.appendChild(card);
      }
    }
    if (subagents.length) {
      const hdr = document.createElement('div'); hdr.className = 'section-hdr'; hdr.textContent = `子智能体明细 (${subagents.length})`;
      body.appendChild(hdr);
      for (const sub of subagents) {
        const card = document.createElement('div'); card.className = 'model-card';
        const top = document.createElement('div'); top.className = 'model-top';
        const name = document.createElement('span'); name.className = 'model-name'; name.textContent = sub.name;
        const calls = document.createElement('span'); calls.className = 'model-calls'; calls.textContent = `${sub.calls} 次`;
        top.append(name, calls);
        const stats = document.createElement('div'); stats.className = 'model-stats';
        for (const p of [
          `输入 ${formatTokens(sub.input + sub.cache, 1)}`,
          `缓存 ${sub.hitRate != null ? `${(sub.hitRate * 100).toFixed(1)}%` : '—'}`,
          `输出 ${formatTokens(sub.output, 1)}${sub.thinking > 0 ? ` (思考 ${formatTokens(sub.thinking, 1)})` : ''}`,
          `TPS ${sub.avgTps != null ? sub.avgTps.toFixed(1) : '—'}`,
        ]) { const s = document.createElement('span'); s.textContent = p; stats.appendChild(s); }
        card.append(top, stats); body.appendChild(card);
      }
    }
    tabRenderedRevision.models = dataRevision;
  }

  function buildMarkdownReport() {
    const details = ensureDetails();
    const lines = ['# Antigravity 对话用量统计'];
    if (currentModelLabel) lines.push(`- 当前模型：${currentModelLabel}`);
    if (currentMetrics) {
      lines.push(`- 主智能体：输入 ${formatTokens(currentMetrics.inputTokens, 1)} | 输出 ${formatTokens(currentMetrics.outputTokens, 1)} | 缓存 ${currentMetrics.cacheHitRate != null ? `${(currentMetrics.cacheHitRate * 100).toFixed(1)}%` : '—'} | 首字 ${currentMetrics.ttftMs != null ? `${(currentMetrics.ttftMs / 1000).toFixed(1)}s` : '—'} | TPS ${currentMetrics.tps != null ? currentMetrics.tps.toFixed(1) : '—'}`);
    }
    if (currentSubagentMetrics) {
      lines.push(`- 子智能体 (${currentSubagentMetrics.count})：输入 ${formatTokens(currentSubagentMetrics.inputTokens, 1)} | 输出 ${formatTokens(currentSubagentMetrics.outputTokens, 1)} | 缓存 ${currentSubagentMetrics.cacheHitRate != null ? `${(currentSubagentMetrics.cacheHitRate * 100).toFixed(1)}%` : '—'} | TPS ${currentSubagentMetrics.tps != null ? currentSubagentMetrics.tps.toFixed(1) : '—'}`);
    }
    const diag = details?.cacheDiagnostics;
    if (diag) {
      lines.push(`- 缓存诊断：命中率 ${diag.overallHitRate != null ? `${(diag.overallHitRate * 100).toFixed(1)}%` : '—'} | 读取 ${formatTokens(diag.cacheRead, 1)} | 未命中 ${formatTokens(diag.uncachedInput, 1)} | 写入 ${formatTokens(diag.cacheWrite, 1)} | 冷未命中 ${diag.coldMissCount} 次`);
    }
    const groups = details?.modelBreakdown?.groups ?? [];
    if (groups.length) {
      lines.push('', '## 模型分组', '| 来源 | 模型 | 调用 | 输入 | 缓存% | 输出 | 思考 | 首字 | TPS |', '|---|---|---:|---:|---:|---:|---:|---:|---:|');
      for (const g of groups) {
        lines.push(`| ${g.source} | ${g.modelLabel} | ${g.calls} | ${formatTokens(g.input + g.cache, 1)} | ${g.hitRate != null ? `${(g.hitRate * 100).toFixed(1)}%` : '—'} | ${formatTokens(g.output, 1)} | ${formatTokens(g.thinking, 1)} | ${g.avgTtftMs != null ? `${(g.avgTtftMs / 1000).toFixed(1)}s` : '—'} | ${g.avgTps != null ? g.avgTps.toFixed(1) : '—'} |`);
      }
    }
    const reqs = details?.requests ?? [];
    if (reqs.length) {
      lines.push('', `## 最近请求（${Math.min(reqs.length, 20)}/${reqs.length}）`, '| # | 来源 | 模型 | 输入 | 缓存% | 输出 | 首字 | TPS | 备注 |', '|---:|---|---|---:|---:|---:|---:|---:|---|');
      for (const r of reqs.slice(0, 20)) {
        const note = r.coldMiss ? (missReasonLabels[r.missReason] ?? '冷未命中') : (r.tools?.length ? r.tools.slice(0, 3).join(',') : '');
        lines.push(`| ${r.index + 1} | ${r.source}/${r.kind} | ${r.modelLabel} | ${formatTokens(r.input + r.cache, 1)} | ${r.hitRate != null ? `${(r.hitRate * 100).toFixed(1)}%` : '—'} | ${formatTokens(r.output, 1)} | ${r.ttftMs != null ? `${(r.ttftMs / 1000).toFixed(1)}s` : '—'} | ${r.tps != null ? r.tps.toFixed(1) : '—'} | ${note} |`);
      }
    }
    return lines.join('\n');
  }

  function filterRequests(list) {
    if (requestFilter === 'cold-miss') return list.filter(r => r.coldMiss);
    if (requestFilter === 'background-subagent') return list.filter(r => r.source !== 'main' || r.kind !== 'chat');
    if (requestFilter === 'slow-ttft') return list.filter(r => r.ttftMs !== null && r.ttftMs >= 3000);
    return list;
  }

  function setCopyFeedback(text) {
    copyFeedbackText = text;
    if (activeCopyBtn) writeText(activeCopyBtn, text);
  }
  function execCommandCopy(text) {
    if (typeof document.execCommand !== 'function' || !document.body?.appendChild) return false;
    const area = document.createElement('textarea');
    try {
      area.value = text;
      area.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none;';
      document.body.appendChild(area);
      area.focus?.();
      area.select?.();
      return Boolean(document.execCommand('copy'));
    } catch {
      return false;
    } finally {
      area.remove?.();
    }
  }
  function copyToClipboard(text, onDone) {
    const clip = window.navigator?.clipboard;
    if (typeof clip?.writeText === 'function') {
      Promise.resolve().then(() => clip.writeText(text)).then(
        () => onDone(true),
        () => onDone(execCommandCopy(text)),
      );
    } else {
      onDone(execCommandCopy(text));
    }
  }
  function renderRequestsTab(preserveScroll = true) {
    const body = tabPanels.requests;
    const prevScrollTop = preserveScroll && activeReqList ? (activeReqList.scrollTop ?? 0) : 0;
    activeReqList = null;
    activeCopyBtn = null;
    clearChildren(body);
    const allReqs = ensureDetails()?.requests ?? [];
    const toolbar = document.createElement('div'); toolbar.className = 'req-toolbar';
    const chips = document.createElement('div'); chips.className = 'chip-row';
    for (const [key, label] of [
      ['all', '全部'],
      ['cold-miss', '冷未命中'],
      ['background-subagent', '后台与子代理'],
      ['slow-ttft', '慢首字'],
    ]) {
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'chip-btn';
      btn.dataset.filter = key; btn.setAttribute('aria-pressed', String(requestFilter === key));
      btn.setAttribute('data-testid', `req-filter-${key}`);
      btn.textContent = label;
      listen(btn, 'click', event => {
        event.preventDefault(); event.stopPropagation();
        if (requestFilter === key) return;
        requestFilter = key; requestRenderLimit = 50;
        renderRequestsTab(false);
      }, undefined, []);
      chips.appendChild(btn);
    }
    const copyBtn = document.createElement('button'); copyBtn.type = 'button'; copyBtn.className = 'copy-btn';
    copyBtn.setAttribute('data-testid', 'copy-markdown-stats');
    copyBtn.textContent = copyFeedbackText;
    activeCopyBtn = copyBtn;
    listen(copyBtn, 'click', event => {
      event.preventDefault(); event.stopPropagation();
      const md = buildMarkdownReport();
      copyToClipboard(md, ok => {
        if (disposed) return;
        setCopyFeedback(ok ? '已复制' : '复制失败');
        window.clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = window.setTimeout(() => {
          copyFeedbackTimer = null;
          if (!disposed) setCopyFeedback('复制 Markdown');
        }, 1800);
      });
    }, undefined, []);
    toolbar.append(chips, copyBtn);
    body.appendChild(toolbar);

    const filtered = filterRequests(allReqs);
    if (!filtered.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state';
      empty.textContent = allReqs.length ? '当前筛选条件下无匹配请求' : '暂无请求明细';
      body.appendChild(empty);
      tabRenderedRevision.requests = dataRevision;
      renderedRequestState = `${requestFilter}:${requestRenderLimit}`;
      return;
    }

    const list = document.createElement('div'); list.className = 'req-list'; list.setAttribute('data-testid', 'requests-list');
    const visible = filtered.slice(0, requestRenderLimit);
    for (const req of visible) {
      const card = document.createElement('div'); card.className = 'req-card'; card.setAttribute('data-testid', 'request-row');
      const head = document.createElement('div'); head.className = 'req-head';
      const left = document.createElement('span'); left.className = 'req-left';
      const badge = document.createElement('span'); badge.className = 'src-badge';
      const badgeKey = req.kind === 'compaction' ? 'compaction' : req.source;
      writeAttribute(badge, 'data-src', badgeKey);
      badge.textContent = req.kind === 'compaction' ? '压缩' : req.source === 'subagent' ? '子代理' : req.source === 'background' ? '后台' : '主';
      const title = document.createElement('span'); title.className = 'model-name';
      title.textContent = `#${req.index + 1} ${req.modelLabel}${req.source === 'subagent' && req.agentName ? ` · ${req.agentName}` : ''}`;
      left.append(badge, title);
      const time = document.createElement('span'); time.className = 'model-calls'; time.textContent = formatClock(req.finishedAtMs);
      head.append(left, time);

      const mRow = document.createElement('div'); mRow.className = 'req-metrics';
      const items = [
        `输入 ${formatTokens(req.input + req.cache, 1)}`,
        `缓存 ${req.hitRate != null ? `${Math.round(req.hitRate * 100)}%` : '—'}`,
        `输出 ${formatTokens(req.output, 1)}${req.thinking > 0 ? `(思${formatTokens(req.thinking, 1)})` : ''}`,
        `首字 ${req.ttftMs != null ? `${(req.ttftMs / 1000).toFixed(1)}s` : '—'}`,
        `TPS ${req.tps != null ? req.tps.toFixed(1) : '—'}`,
      ];
      if (req.retries > 0) items.push(`重试 ${req.retries}`);
      for (const t of items) { const s = document.createElement('span'); s.textContent = t; mRow.appendChild(s); }
      if (req.coldMiss) {
        const miss = document.createElement('span'); miss.className = 'miss-tag';
        miss.textContent = missReasonLabels[req.missReason] ?? '冷未命中';
        mRow.appendChild(miss);
      }
      card.append(head, mRow);
      if (req.tools?.length) {
        const toolsRow = document.createElement('div'); toolsRow.className = 'req-tools';
        for (const tool of req.tools) {
          const chip = document.createElement('span'); chip.className = 'tool-chip'; chip.textContent = tool;
          toolsRow.appendChild(chip);
        }
        card.appendChild(toolsRow);
      }
      list.appendChild(card);
    }
    body.appendChild(list);
    activeReqList = list;
    if (prevScrollTop > 0) list.scrollTop = prevScrollTop;

    if (filtered.length > visible.length) {
      const more = document.createElement('button'); more.type = 'button'; more.className = 'load-more-btn';
      more.setAttribute('data-testid', 'requests-load-more');
      more.textContent = `展开更多（剩余 ${filtered.length - visible.length} 条）`;
      listen(more, 'click', event => {
        event.preventDefault(); event.stopPropagation();
        requestRenderLimit += 50;
        renderRequestsTab(true);
      }, undefined, []);
      body.appendChild(more);
    }
    tabRenderedRevision.requests = dataRevision;
    renderedRequestState = `${requestFilter}:${requestRenderLimit}`;
  }

  function renderActiveMetricsTab() {
    if (!metricsCard.open) return;
    if (activeTab === 'overview' && tabRenderedRevision.overview !== dataRevision) renderOverviewTab();
    else if (activeTab === 'cache' && tabRenderedRevision.cache !== dataRevision) renderCacheTab();
    else if (activeTab === 'models' && tabRenderedRevision.models !== dataRevision) renderModelsTab();
    else if (activeTab === 'requests' && (tabRenderedRevision.requests !== dataRevision || renderedRequestState !== `${requestFilter}:${requestRenderLimit}`)) renderRequestsTab();
  }

  listen(host, 'pointerdown', event => event.stopPropagation());
  listen(host, 'mousedown', event => event.stopPropagation());
  listen(host, 'click', event => event.stopPropagation());
  listen(metricsHost, 'pointerdown', event => event.stopPropagation());
  listen(metricsHost, 'mousedown', event => event.stopPropagation());
  listen(metricsHost, 'click', event => event.stopPropagation());

  function normalizeQuota(quota) {
    const fraction = quota?.remainingFraction;
    const resetAtMs = quota?.resetAtMs;
    return {remainingFraction:typeof fraction === 'number' && Number.isFinite(fraction) ? clampFraction(fraction) : null,
      resetAtMs:typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > 0 ? resetAtMs : null,
      disabled:quota?.disabled === true};
  }
  const sameQuota = (a, b) => a.remainingFraction === b.remainingFraction && a.resetAtMs === b.resetAtMs && a.disabled === b.disabled;
  function detailsSignature(snapshot) {
    const diag = snapshot?.cacheDiagnostics;
    const breakdown = snapshot?.modelBreakdown;
    const reqs = snapshot?.requests;
    if (!diag && !breakdown && !reqs) return '';
    const lastTurn = diag?.turns?.at(-1);
    const firstReq = reqs?.[0];
    const groups = breakdown?.groups ?? [];
    const groupSig = groups.map(g => `${g.source}:${g.modelLabel}:${g.calls}:${g.agentCount}:${g.input}:${g.cache}:${g.cacheWrite}:${g.output}:${g.thinking}:${g.avgTtftMs}:${g.avgTps}:${g.retries}`).join(';');
    const subSig = (breakdown?.subagents ?? []).map(s => `${s.id}:${s.name}:${s.calls}:${s.input}:${s.cache}:${s.output}:${s.thinking}:${s.avgTps}`).join(';');
    const toolTotal = reqs ? reqs.reduce((sum, r) => sum + (r.tools?.length ?? 0), 0) : 0;
    return [
      diag ? `${diag.cacheRead}|${diag.uncachedInput}|${diag.cacheWrite}|${diag.lastFinishedAtMs}|${diag.coldMissCount}|${diag.lastTurnColdMiss}|${diag.turns?.length ?? 0}|${lastTurn?.hitRate}|${lastTurn?.missReason}` : '',
      groupSig, subSig,
      reqs ? `${reqs.length}|${toolTotal}|${firstReq?.id}|${firstReq?.input}|${firstReq?.cache}|${firstReq?.output}|${firstReq?.tps}|${firstReq?.coldMiss}` : '',
    ].join('#');
  }
  function quotaResetText(quota, now = Date.now()) {
    if (!quota || quota.disabled || quota.resetAtMs === null) return '—';
    const reset = new Date(quota.resetAtMs), today = new Date(now);
    const pad = value => String(value).padStart(2, '0');
    const sameDay = reset.toDateString() === today.toDateString();
    const year = reset.getFullYear() === today.getFullYear() ? '' : `${reset.getFullYear()}/`;
    const date = sameDay ? '' : `${year}${pad(reset.getMonth() + 1)}/${pad(reset.getDate())} `;
    const time = `${date}${pad(reset.getHours())}:${pad(reset.getMinutes())}`;
    if (quota.resetAtMs <= now) return `${time}（已到恢复时间）`;
    const totalMinutes = Math.ceil((quota.resetAtMs - now) / 60000);
    const days = Math.floor(totalMinutes / 1440), hours = Math.floor(totalMinutes % 1440 / 60), minutes = totalMinutes % 60;
    const remaining = days || hours
      ? [days && `${days}天`, hours && `${hours}小时`, minutes && `${minutes}分`].filter(Boolean).join('')
      : `${minutes} 分钟`;
    return `${time}（${remaining}后）`;
  }
  function refreshQuotaCountdown() {
    window.clearTimeout(quotaResetTimer); quotaResetTimer = null;
    if (!active?.values?.resetAt) return;
    const quota = current?.[active.key === 'weekly' ? 'weeklyQuota' : 'fiveHourQuota'];
    const now = Date.now();
    writeText(active.values.resetAt.value, quotaResetText(quota, now));
    positionTooltip(active);
    if (!quota?.disabled && quota?.resetAtMs > now) {
      const delay = (quota.resetAtMs - now) % 60000 || 60000;
      quotaResetTimer = window.setTimeout(refreshQuotaCountdown, delay);
    }
  }
  function updateQuota(ring, quota) {
    const fraction = quota.disabled ? null : quota.remainingFraction;
    const text = fractionText(fraction);
    renderFraction(ring, fraction); writeText(ring.values.remaining.value, text);
    writeText(ring.values.resetAt.value, quotaResetText(quota));
    writeAttribute(ring.button, 'aria-label', `${ring.key === 'weekly' ? '每周额度' : '5 小时额度'}：剩余 ${text}`);
  }
  function updateContextHeader(next, modelLabel, snapshotLabel) {
    const hasModel = Boolean(modelLabel);
    const basis = snapshotLabel?.includes('后端估算') ? '后端估算' : snapshotLabel?.includes('模型统计') ? '模型统计' : '';
    ctxModelPill.hidden = !hasModel;
    if (hasModel) writeText(ctxModelPill, modelLabel);
    ctxBasisBadge.hidden = !basis;
    if (basis) writeText(ctxBasisBadge, basis);
    ctxMetaRow.hidden = !hasModel && !basis;

    const scale = Math.max(next.modelCapacity ?? 0, next.maxContext ?? 0, next.compactionReference ?? 0, next.used ?? 0);
    if (next.used !== null && scale > 0) {
      ctxProgress.hidden = false;
      const fillFrac = clampFraction(next.used / scale);
      const limit = next.maxContext > 0 ? next.maxContext : next.compactionReference > 0 ? next.compactionReference : scale;
      const toneFrac = clampFraction(next.used / limit);
      ctxProgressFill.style.width = `${(fillFrac * 100).toFixed(1)}%`;
      writeAttribute(ctxProgressFill, 'data-tone', toneFor('context', toneFrac));
      if (next.compactionReference > 0 && next.compactionReference < scale) {
        ctxThresholdMark.hidden = false;
        ctxThresholdMark.style.left = `${(clampFraction(next.compactionReference / scale) * 100).toFixed(1)}%`;
      } else {
        ctxThresholdMark.hidden = true;
      }
    } else {
      ctxProgress.hidden = true;
    }
  }
  function update(snapshot) {
    if (disposed) return false;
    const next = {};
    for (const key of numericKeys) {
      const value = snapshot?.[key];
      next[key] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    }
    next.weeklyQuota = normalizeQuota(snapshot?.weeklyQuota); next.fiveHourQuota = normalizeQuota(snapshot?.fiveHourQuota);
    const nextMetrics = {}, nextSubagentMetrics = snapshot?.subagentMetrics ? {} : null;
    for (const {key} of metrics) {
      for (const [source, target] of [[snapshot?.metrics, nextMetrics], [snapshot?.subagentMetrics, nextSubagentMetrics]]) {
        if (!target) continue;
        const value = source?.[key];
        target[key] = typeof value === 'number' && Number.isFinite(value) && value >= 0
          ? key === 'cacheHitRate' ? clampFraction(value) : value : null;
      }
    }
    if (nextSubagentMetrics) {
      nextSubagentMetrics.count = typeof snapshot.subagentMetrics.count === 'number' ? snapshot.subagentMetrics.count : 0;
      nextSubagentMetrics.conversationTokens = typeof snapshot.subagentMetrics.conversationTokens === 'number' ? snapshot.subagentMetrics.conversationTokens : null;
    }
    nextMetrics.conversationTokens = typeof snapshot?.metrics?.conversationTokens === 'number' ? snapshot.metrics.conversationTokens : null;
    const nextModelLabel = snapshot?.modelLabel ?? null;
    const nextSnapshotLabel = snapshot?.snapshotLabel ?? null;
    const nextConversationId = typeof snapshot?.conversationId === 'string' && snapshot.conversationId && snapshot.conversationId !== '_new'
      ? snapshot.conversationId : null;
    const hasDetailsRevision = typeof snapshot?.detailsRevision === 'number';
    const nextDetailsSig = hasDetailsRevision ? '' : detailsSignature(snapshot);

    const ringsChanged = !current || !numericKeys.every(key => current[key] === next[key]) ||
      !sameQuota(current.weeklyQuota, next.weeklyQuota) || !sameQuota(current.fiveHourQuota, next.fiveHourQuota) ||
      currentModelLabel !== nextModelLabel || currentSnapshotLabel !== nextSnapshotLabel;
    const metricsChanged = !currentMetrics || Boolean(currentSubagentMetrics) !== Boolean(nextSubagentMetrics) ||
      currentMetrics.conversationTokens !== nextMetrics.conversationTokens ||
      currentSubagentMetrics?.count !== nextSubagentMetrics?.count ||
      currentSubagentMetrics?.conversationTokens !== nextSubagentMetrics?.conversationTokens ||
      metrics.some(({key}) => currentMetrics[key] !== nextMetrics[key] || currentSubagentMetrics?.[key] !== nextSubagentMetrics?.[key]);
    const detailsChanged = hasDetailsRevision
      ? snapshot.detailsRevision !== currentDetailsRevision
      : (nextDetailsSig !== currentDetailsSig || currentDetailsRevision !== null);
    const conversationIdChanged = nextConversationId !== currentConversationId;
    const setting = snapshot?.contextSetting ?? null;
    const settingChanged = contextOverridesEnabled && (!current || current.maxContext !== next.maxContext || ['modelKey', 'modelLabel', 'defaultLimit', 'customLimit', 'effectiveLimit', 'maxLimit', 'pending', 'error', 'supported', 'message', 'nativeReady']
      .some(key => currentSetting?.[key] !== setting?.[key]));
    if (!ringsChanged && !metricsChanged && !detailsChanged && !settingChanged && !conversationIdChanged) return false;
    if (conversationIdChanged) {
      currentConversationId = nextConversationId;
      copyIdBtn.hidden = !currentConversationId;
      window.clearTimeout(copyIdFeedbackTimer);
      copyIdFeedbackTimer = null;
      writeText(copyIdBtn, '复制 ID');
      writeAttribute(copyIdBtn, 'title', currentConversationId ? `复制会话 ID: ${currentConversationId}` : '复制会话 ID');
    }
    if (settingChanged) updateSetting(setting, next.maxContext);
    if (ringsChanged) {
      current = next;
      currentModelLabel = nextModelLabel;
      currentSnapshotLabel = nextSnapshotLabel;
      const limit = next.maxContext > 0 ? next.maxContext : next.compactionReference > 0 ? next.compactionReference : null;
      const usedFraction = next.used !== null && limit !== null ? clampFraction(next.used / limit) : null;
      const text = fractionText(usedFraction);
      renderFraction(context, usedFraction);
      updateContextHeader(next, nextModelLabel, nextSnapshotLabel);
      for (const [key, field] of Object.entries(context.values)) {
        writeText(field.value, key === 'ratio' ? text : next[key] === null ? '—' : formatTokens(next[key]));
      }
      writeAttribute(context.button, 'aria-label', `上下文用量：${text}（已用 ${next.used === null ? '未返回' : formatTokens(next.used)}，压缩阈值 ${next.compactionReference === null ? '未返回' : formatTokens(next.compactionReference)}）`);
      updateQuota(weekly, next.weeklyQuota); updateQuota(fiveHour, next.fiveHourQuota);
    }
    if (metricsChanged || detailsChanged || ringsChanged) {
      if (metricsChanged) {
        currentMetrics = nextMetrics;
        currentSubagentMetrics = nextSubagentMetrics;
        for (const item of metrics) {
          const text = formatCompactMetric(nextMetrics[item.key], item.format);
          item.text = text;
          writeText(item.value, text);
        }
        const subCount = nextSubagentMetrics?.count ?? 0;
        if (nextSubagentMetrics && subCount > 0) writeText(subagentPill, `+${subCount} 子代理`);
        subagentPill.hidden = !hasVisibleSubagentPill();
        applyDensity();
      }
      if (detailsChanged) {
        if (hasDetailsRevision) {
          currentDetailsRevision = snapshot.detailsRevision;
          currentDetailsSig = '';
          currentCacheSummary = snapshot.cacheSummary ?? null;
          if (typeof snapshot.getDetails === 'function') {
            currentGetDetails = snapshot.getDetails;
            currentDetails = null;
          } else {
            currentGetDetails = null;
            currentDetails = (snapshot?.cacheDiagnostics || snapshot?.modelBreakdown || snapshot?.requests)
              ? {cacheDiagnostics:snapshot.cacheDiagnostics ?? null, modelBreakdown:snapshot.modelBreakdown ?? null, requests:snapshot.requests ?? []}
              : null;
          }
        } else {
          currentDetailsRevision = null;
          currentDetailsSig = nextDetailsSig;
          currentGetDetails = null;
          currentCacheSummary = snapshot?.cacheSummary ?? null;
          currentDetails = (snapshot?.cacheDiagnostics || snapshot?.modelBreakdown || snapshot?.requests)
            ? {cacheDiagnostics:snapshot.cacheDiagnostics ?? null, modelBreakdown:snapshot.modelBreakdown ?? null, requests:snapshot.requests ?? []}
            : null;
        }
        updateCacheDot();
      }
      dataRevision++;
      if (metricsCard.open) {
        ensureDetails();
        renderActiveMetricsTab();
        refreshCacheTtlTimer();
      }
    }
    if (active) positionTooltip(active);
    refreshQuotaCountdown();
    return true;
  }

  return {
    host,
    metricsHost,
    update,
    dispose() {
      if (disposed) return;
      if (active) dismiss(active);
      disposed = true;
      for (const ring of rings) clearHoverTimers(ring);
      clearHoverTimers(metricsCard);
      window.clearTimeout(applyFeedbackTimer);
      window.clearTimeout(quotaResetTimer);
      window.clearTimeout(cacheTtlTimer);
      window.clearTimeout(copyFeedbackTimer);
      window.clearTimeout(copyIdFeedbackTimer);
      metricsResize?.disconnect();
      currentGetDetails = null;
      currentDetails = null;
      currentCacheSummary = null;
      for (const remove of permanentListeners) remove();
      permanentListeners.length = 0;
      host.remove();
      metricsHost.remove();
    }
  };
});
