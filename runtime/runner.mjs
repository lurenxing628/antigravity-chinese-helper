#!/usr/bin/env node
import { createServer, request } from 'node:http';
import { watch } from 'node:fs';
import { readFile, writeFile, mkdir, stat, chmod, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CdpClient } from './cdp.mjs';
import { antigravityDataDirectories, createBackendManager } from './backend-manager.mjs';
import { CONTEXT_OVERRIDES_ENABLED } from './context-policy.mjs';
import { patchDesktopI18nCatalog, unwrapDesktopMainBundle, unwrapDesktopMainBundleBuffer } from './desktop-native-bundle.mjs';

const runtimeDir = dirname(fileURLToPath(import.meta.url));
const stateDir = join(homedir(), 'Library/Application Support/AntigravityChineseHelper');
const socketPath = join(stateDir, 'helper.sock');
const pidPath = join(stateDir, 'runner.pid');
const statusPath = join(stateDir, 'status.json');
const sourcePath = join(runtimeDir, 'renderer.js');
const minifiedSourcePath = join(runtimeDir, 'renderer.min.js');
const auxiliarySourcePath = join(runtimeDir, 'auxiliary-renderer.js');
const swarmSourcePath = join(runtimeDir, 'swarm-renderer.js');
const dictionaryPath = join(runtimeDir, 'translations.json');
const desktopDictionaryPath = join(runtimeDir, 'translations.desktop.json');
const helperKey = '__antigravityChineseHelper';
const backendBinding = '__aghBackendRequest';
const marketplaceBinding = '__aghRequestMarketplace';
const backendBridgeKey = '__antigravitySubagentContext';
const requestedShutdownTimeoutMs = Number(process.env.ANTIGRAVITY_HELPER_SHUTDOWN_TIMEOUT_MS ?? 8000);
const shutdownTimeoutMs = Number.isFinite(requestedShutdownTimeoutMs) && requestedShutdownTimeoutMs > 0 ? requestedShutdownTimeoutMs : 8000;
// Keep the returned script ID so shutdown can remove a registration in flight,
// and never cancel a resume sent to a newly auto-attached iframe.
const shutdownPreservedMethods = ['Page.addScriptToEvaluateOnNewDocument', 'Runtime.runIfWaitingForDebugger'];
const knownApp = `(location.protocol === 'https:' || location.protocol === 'http:') && location.hostname === '127.0.0.1' && globalThis.top === globalThis && typeof globalThis.electronNative?.getZoomLevel === 'function' && typeof globalThis.nativeStorage?.getItems === 'function'`;
const swarmLocation = `location.protocol === 'plugin:' && /^swarm--swarm_board-\\d+$/.test(location.hostname) && location.pathname === '/'`;
const knownSwarm = `(${swarmLocation}) && typeof globalThis.sidecar === 'object' && globalThis.sidecar !== null && Boolean(document.querySelector('[data-testid="swarm-loading"],[data-testid="swarm-board"],[data-testid="swarm-empty-state"]'))`;
const earlySwarm = `(${swarmLocation}) && document.readyState === 'loading' && typeof document.addEventListener === 'function'`;
// Electron auxiliary windows embed their own HTML in a data URL. Match the
// official page template before connecting, including on subsequent navigation.
const auxiliarySignatures = [
  ['wizard', ['<title>Welcome to Antigravity</title>', 'id="step-setup"', 'window.wizardAPI.completeWizard']],
  ['hud', ['<title>AGY Desktop HUD</title>', 'window.__agyHudSetAgents', 'agy-hud:stop-agent:']],
  ['ssh', ['<p class="context">Connecting to <span id="label"></span>', 'id="retry" class="note"', 'id="answer" type="password" maxlength="1023"']],
  ['disconnected', ['https://agy-ssh.invalid/close?page=', '<div class="buttons">', "default-src 'none'; style-src 'unsafe-inline'"]],
  ['passkeys', ['<title>Passkeys</title>', 'id="sheet-card" class="sheet-card"', '<div class="qr-centered-view">']],
].map(([kind, parts]) => [kind, parts.map(part => encodeURIComponent(part))]);
function auxiliaryPageKind(url, signatures = auxiliarySignatures) {
  if (!url.startsWith('data:text/html;charset=utf-8,')) return null;
  for (const [kind, parts] of signatures) {
    if (parts.every(part => url.includes(part))) return kind;
  }
  return null;
}
const auxiliaryIdentity = `globalThis.top === globalThis && location.protocol === 'data:' && (${auxiliaryPageKind.toString()})(location.href, ${JSON.stringify(auxiliarySignatures)})`;
const mainRetainedCliKeys = new Set(['cli-ui:\n\n*No log output recorded yet.*']);
const mainRetainedSwarmKeys = new Set([
  'swarm-ui:Swarm', 'swarm-ui:Plan', 'swarm-ui:Board', 'swarm-ui:Members',
  'swarm-ui:Coordinator', 'swarm-ui:Model switched', 'swarm-ui:slash-label',
  'swarm-ui:Open the Swarm UI',
  'swarm-ui:Working', 'swarm-ui:Waiting', 'swarm-ui:Killed', 'swarm-ui:stopped',
  'swarm-ui:worker', 'swarm-ui:coordinator', 'swarm-ui:narrator', 'swarm-ui:monitor',
  'swarm-ui:No swarm yet.', 'swarm-ui:Nothing to change.',
  'swarm-ui:seen just now', 'swarm-ui:minutes', 'swarm-ui:hours', 'swarm-ui:days',
  'swarm-ui:last seen {count}{unit} ago', 'swarm-ui:#{channel} (archived)',
  'swarm-ui:| channel | topic | created by | members |',
  'swarm-ui:| member | state | parked on | last post |',
  'swarm-ui:| #main | everyone | — | all |',
  'swarm-ui:Suggestions only. Any served model is accepted by add; use exactly the model the user asks for. Pass all:true to list every model.',
]);
const watchedBundleFiles = new Set([
  'renderer.js',
  'renderer.min.js',
  'swarm-renderer.js',
  'auxiliary-renderer.js',
  'translations.json',
  'translations.desktop.json',
]);
const rejectionBackoffMs = [200, 500, 1000, 2000, 5000, 10000];
const loadingRejectionDelayMs = 150;
const statusHeartbeatMs = 60000;
const unconnectedWaitingHeartbeatMs = 5000;
const bundleStatFallbackMs = 30000;
const steadyDiscoverIntervalMs = 20000;
const idleDiscoverIntervalMs = 10000;
const steadyBackendRefreshIntervalMs = 15000;
const steadyHealthCheckIntervalMs = 45000;
const fallbackHealthCheckIntervalMs = 15000;
const healthCheckTimeoutMs = 2000;
const discoverConcurrency = 4;
const cdpFetchCacheMaxEntries = 8;
const sessions = new Map();
const pendingChildTargets = new Set();
const rejectedTargets = new Map();
const discoveryClients = new Set();
const cdpFetchCache = new Map();
let bundle;
let stopping = false;
let discovering = false;
let rediscoverRequested = false;
let browserClient = null;
let browserClientPort = null;
let browserAutoAttachEnabled = false;
const browserChildren = new Set();
let discoverTriggerTimer = null;
let discoverTriggerDue = Infinity;
let bundleWatcher = null;
let bundleWatcherActive = false;
let bundleWatchTimer = null;
const portWatchers = [];
let lastBundleStatAt = 0;
let lastDiscoverAt = 0;
let lastBackendRefreshAt = 0;
let lastStatusCoreJson = null;
let lastStatusWriteAt = 0;
let discoverySettled = Promise.resolve();
let shutdownPromise = null;
let shutdownDeadline = null;
let reloading = false;
let reloadPromise = null;
let tickPromise = null;
let bundleError = null;
let currentPort;
let lastDiscovery = null;
let lastError = null;
let appReachable = false;
let lastRendererHealth = 0;
let interval;
let server;
let backend;
let resolveBackendInit;
let rejectBackendInit;
const backendInit = new Promise((resolve, reject) => {
  resolveBackendInit = resolve;
  rejectBackendInit = reject;
});
backendInit.catch(() => {});
const startedAt = new Date().toISOString();

// Child preferences, main-storage change notifications and runtime status share
// this bridge. Launching the App remains an explicit action on the helper socket.
function installBackendBridge() {
  if (globalThis.__antigravitySubagentContext) return;
  const pending = new Map(), listeners = new Set();
  let nextId = 0;
  function request(method, tokens) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('上下文服务未响应，请点击“重新加载词库”或退出后重新打开汉化助手再试')); }, 15000);
      pending.set(id, {resolve, reject, timer});
      try { globalThis.__aghBackendRequest(JSON.stringify({id, method, tokens})); }
      catch { clearTimeout(timer); pending.delete(id); reject(new Error('上下文服务未连接')); }
    });
  }
  const bridge = {
    getStatus:() => request('status'),
    setLimit:tokens => request('set-limit', tokens),
    mainSettingsChanged:() => request('main-settings-changed'),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    update(status) { for (const listener of listeners) { try { listener(status); } catch {} } },
    settle({id, result, error}) {
      const item = pending.get(id); if (!item) return;
      pending.delete(id); clearTimeout(item.timer);
      error ? item.reject(new Error(error)) : item.resolve(result);
    },
    dispose() {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('上下文服务已断开')); }
      pending.clear(); listeners.clear();
      if (globalThis.__antigravitySubagentContext === bridge) delete globalThis.__antigravitySubagentContext;
    },
  };
  globalThis.__antigravitySubagentContext = bridge;
}

async function publishBackendStatus() {
  const status = backend?.getStatus();
  if (!status || stopping) return;
  await Promise.allSettled([
    saveStatus(),
    ...[...sessions.values()].filter(session => session.kind === 'app').map(session => install(session, 'titles')),
    ...[...sessions.values()].filter(session => CONTEXT_OVERRIDES_ENABLED && session.kind === 'app').map(session => evaluate(session.client,
      `(() => { if (${knownApp}) globalThis.${backendBridgeKey}?.update(${JSON.stringify(status)}); })()`)),
  ]);
}

async function handleBackendRequest(session, event) {
  if (!CONTEXT_OVERRIDES_ENABLED || event.name !== backendBinding || stopping) return;
  let request;
  try { request = JSON.parse(event.payload); } catch { return; }
  if (!Number.isSafeInteger(request?.id) || request.id < 1 || !['status','set-limit','main-settings-changed'].includes(request.method)) return;
  const inContext = expression => session.client.call('Runtime.evaluate', {
    contextId:event.executionContextId, expression, returnByValue:true, awaitPromise:true,
  });
  // A binding may also exist in embedded frames. Only the native top-level App
  // document is allowed to change the helper's preference.
  const identity = await inContext(`Boolean(${knownApp})`);
  if (identity.result?.value !== true) return;
  let result, error;
  try {
    await backend.ready;
    if (request.method === 'status') result = backend.getStatus();
    else if (request.method === 'set-limit') result = await backend.setLimit(request.tokens);
    else result = await backend.mainSettingsChanged();
  } catch (failure) { error = failure.message || '无法同步上下文设置'; }
  await inContext(`globalThis.${backendBridgeKey}?.settle(${JSON.stringify({id:request.id, result, error})})`);
}

async function handleMarketplaceRequest(session, event) {
  if (event?.name !== marketplaceBinding || stopping || session.closing) return;
  if (!bundle?.marketplaceJson) return;
  const inContext = expression => session.client.call('Runtime.evaluate', {
    contextId: event.executionContextId, expression, returnByValue: true, awaitPromise: true,
  });
  const identity = await inContext(`Boolean(${knownApp})`);
  if (identity?.result?.value !== true || stopping || session.closing) return;
  const delivery = (session.operation ?? Promise.resolve()).catch(() => {}).then(async () => {
    if (stopping || session.closing || session.client?.connected === false) return;
    const latestJson = bundle?.marketplaceJson;
    if (!latestJson) return;
    const res = await inContext(`(() => {
      if (!(${knownApp})) return false;
      const helper = globalThis.${helperKey};
      if (!helper || typeof helper.mergeStrings !== 'function') return false;
      helper.mergeStrings(${latestJson});
      return true;
    })()`);
    if (res?.exceptionDetails) throw new Error('Marketplace merge failed');
    if (res?.result?.value !== false && !stopping && !session.closing) {
      session.marketplaceLoaded = true;
    }
  });
  session.operation = delivery;
  await delivery;
}

function snapshot() {
  const connected = [...sessions.values()].filter((session) => session.client.connected);
  const windows = connected.filter(session => session.kind === 'app');
  const error = bundleError ?? lastError;
  const backendStatus = backend?.getStatus();
  return {
    running: !stopping,
    pid: process.pid,
    startedAt,
    status: stopping ? 'stopped' : error ? 'error' : connected.length ? 'running' : 'waiting',
    state: stopping ? 'stopped' : connected.length ? 'connected' : appReachable ? 'waiting-for-window' : 'waiting-for-app',
    debugPortPresent: lastDiscovery?.debugPortPresent ?? null,
    discoveredAt: lastDiscovery?.startedAt ?? null,
    translatedWindows: windows.length,
    connectedWindows: windows.length,
    translatedSidecars: connected.filter(session => session.kind === 'swarm' && session.version).length,
    rendererVersion: windows.map((session) => session.version).find(Boolean) ?? connected.find(session => session.kind === 'swarm' && session.version)?.version ?? null,
    dictionaryLoadedAt: bundle?.loadedAt ?? null,
    lastError: error,
    nativeChineseTitles: backendStatus?.nativeChineseTitles ?? null,
    subagentContext: backendStatus ?? null,
  };
}

async function saveStatus(force = false) {
  const current = snapshot();
  const coreJson = JSON.stringify({
    ...current,
    discoveredAt: current.discoveredAt !== null,
  });
  const now = Date.now();
  const coreChanged = coreJson !== lastStatusCoreJson;
  const unconnectedDesktopWaiting = current.state === 'waiting-for-app' &&
    (current.nativeChineseTitles !== null || current.debugPortPresent === true);
  const shouldWrite = force || lastStatusWriteAt === 0 || coreChanged ||
    (unconnectedDesktopWaiting && now - lastStatusWriteAt >= unconnectedWaitingHeartbeatMs) ||
    (now - lastStatusWriteAt >= statusHeartbeatMs);
  if (!shouldWrite) return false;
  // This file intentionally contains no target URLs, titles, page text, or conversations.
  await writeFile(statusPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  lastStatusCoreJson = coreJson;
  lastStatusWriteAt = now;
  return true;
}

function ipc(command, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: `/${command}`, method: command === 'status' ? 'GET' : 'POST', agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(body);
          if (res.statusCode !== 200) reject(new Error(result.error ?? 'Helper command failed'));
          else resolve(result);
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Helper command timed out')));
    req.on('error', reject);
    req.end();
  });
}

async function evaluate(client, expression, timeoutMs) {
  const result = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
  if (result.exceptionDetails) throw new Error('Renderer evaluation failed');
  return result.result?.value;
}

function isMainSwarmKey(key) {
  return mainRetainedSwarmKeys.has(key) ||
    key.startsWith('swarm-ui:tool-') ||
    key.startsWith('swarm-ui:model-switch') ||
    key.startsWith('swarm-ui:skill-description:') ||
    key.startsWith('swarm-ui:plugin-description:') ||
    key.startsWith('swarm-ui:sidecar-description:');
}

function isMainDictionaryKey(key) {
  if (key.startsWith('desktop-native:') || key.startsWith('aux-ui:') || key.startsWith('marketplace:')) return false;
  if (key.startsWith('swarm-ui:') && !isMainSwarmKey(key)) return false;
  if (/^cli-[a-z-]+:/.test(key) && !mainRetainedCliKeys.has(key)) return false;
  return true;
}

function pruneMainDictionary(dictionary) {
  if (dictionary.strings && typeof dictionary.strings === 'object' && !Array.isArray(dictionary.strings)) {
    const mainStrings = Object.fromEntries(Object.entries(dictionary.strings).filter(([key]) => isMainDictionaryKey(key)));
    return { ...dictionary, strings: mainStrings };
  }
  if (Array.isArray(dictionary)) return dictionary;
  return Object.fromEntries(Object.entries(dictionary).filter(([key]) => isMainDictionaryKey(key)));
}

function extractRendererVersion(source) {
  if (typeof source !== 'string') return null;
  return source.match(/\bVERSION\s*=\s*(['"])([^'"]+)\1/)?.[2] ?? null;
}

function isFreshAssetStat(candidateStat, baseStat) {
  return typeof candidateStat?.mtimeMs === 'number' &&
    Number.isFinite(candidateStat.mtimeMs) &&
    candidateStat.mtimeMs >= baseStat.mtimeMs;
}

async function loadBundle() {
  const [source, swarmSource, auxiliarySource, sourceStat, minifiedSourceStat, swarmSourceStat, auxiliarySourceStat, dictionaryStat, desktopDictionaryStat] = await Promise.all([
    readFile(sourcePath, 'utf8'), readFile(swarmSourcePath, 'utf8'), readFile(auxiliarySourcePath, 'utf8'),
    stat(sourcePath), stat(minifiedSourcePath).catch(() => null),
    stat(swarmSourcePath), stat(auxiliarySourcePath),
    stat(dictionaryPath), stat(desktopDictionaryPath).catch(() => null),
  ]);
  // Prefer the pre-sliced Desktop dictionary when fresh to avoid parsing CLI-only keys.
  let dictionary = null;
  let usingDesktopDictionary = false;
  if (isFreshAssetStat(desktopDictionaryStat, dictionaryStat)) {
    try {
      const desktopText = await readFile(desktopDictionaryPath, 'utf8');
      const parsed = JSON.parse(desktopText);
      if (parsed && typeof parsed === 'object') {
        dictionary = parsed;
        usingDesktopDictionary = true;
      }
    } catch { /* Fall back seamlessly to full translations.json. */ }
  }
  if (!dictionary) {
    // Parse before replacing a working bundle so a half-written dictionary leaves it active.
    const dictionaryText = await readFile(dictionaryPath, 'utf8');
    dictionary = JSON.parse(dictionaryText);
    if (!dictionary || typeof dictionary !== 'object') throw new Error('Dictionary must be an object or array');
  }
  const mainDictionary = pruneMainDictionary(dictionary);
  const mainDictionaryJson = JSON.stringify(mainDictionary);
  const rendererVersion = extractRendererVersion(source);
  let activeSource = source;
  let usingMinifiedSource = false;
  if (rendererVersion && isFreshAssetStat(minifiedSourceStat, sourceStat)) {
    try {
      const minSource = await readFile(minifiedSourcePath, 'utf8');
      const trimmedMin = typeof minSource === 'string' ? minSource.trim().replace(/;\s*$/, '') : '';
      if (trimmedMin && extractRendererVersion(trimmedMin) === rendererVersion) {
        new Function(`return (${trimmedMin});`);
        activeSource = trimmedMin;
        usingMinifiedSource = true;
      }
    } catch { /* Fall back seamlessly to unminified renderer.js. */ }
  }
  const expression = `(fallbackTitles => {
    const install = () => {
      if (!(${knownApp})) return;
      if (${CONTEXT_OVERRIDES_ENABLED}) (${installBackendBridge.toString()})();
      else globalThis.${backendBridgeKey}?.dispose();
      const existing = globalThis.${helperKey};
      if (existing?.version === ${JSON.stringify(rendererVersion)} && existing?.contextOverridesEnabled === ${CONTEXT_OVERRIDES_ENABLED}) {
        existing.setFallbackTitles(fallbackTitles);
        return;
      }
      if (existing) { existing.uninstall?.(); delete globalThis.${helperKey}; }
      globalThis.${helperKey} = (${activeSource.trim().replace(/;\s*$/, '')})(${mainDictionaryJson}, {contextOverridesEnabled:${CONTEXT_OVERRIDES_ENABLED}, fallbackTitles});
    };
    if ((location.protocol !== 'https:' && location.protocol !== 'http:') || location.hostname !== '127.0.0.1' || globalThis.top !== globalThis) return;
    install();
    // Page.domContentEventFired retries after the native preload bridge is ready.
    // Keeping the retry in the runner lets --stop cancel it completely.
  })`;
  const rawStrings = dictionary.strings || dictionary;
  const marketplaceDictionary = Object.fromEntries(Object.entries(rawStrings).filter(([key]) => key.startsWith('marketplace:')));
  const marketplaceJson = Object.keys(marketplaceDictionary).length ? JSON.stringify(marketplaceDictionary) : null;
  const swarmStrings = Object.fromEntries(Object.entries(rawStrings).filter(([key]) => key.startsWith('swarm-ui:')));
  const swarmDictionary = Object.keys(swarmStrings).length ? { strings: swarmStrings } : dictionary;
  const swarmDictionaryJson = JSON.stringify(swarmDictionary);
  const swarmExpression = `(() => {
    if (!((${knownSwarm}) || (${earlySwarm})) || globalThis.${helperKey}) return;
    const helper = (${swarmSource.trim().replace(/;\s*$/, '')})(${swarmDictionaryJson});
    if (helper) globalThis.${helperKey} = helper;
  })()`;
  const auxiliaryDictionary = Object.fromEntries(Object.entries(rawStrings).filter(([key]) => key.startsWith('aux-ui:')));
  const auxiliaryDictionaryJson = JSON.stringify(auxiliaryDictionary);
  const nativeUiDictionary = Object.fromEntries(Object.entries(rawStrings).filter(([key]) => key.startsWith('desktop-native:') || key.startsWith('i18n:')));
  const auxiliaryExpression = `(() => {
    const kind = ${auxiliaryIdentity};
    if (!kind || (!document.body && !(document.readyState === 'loading' && typeof document.addEventListener === 'function')) || globalThis.${helperKey}) return;
    const helper = (${auxiliarySource.trim().replace(/;\s*$/, '')})(kind, ${auxiliaryDictionaryJson});
    if (helper) globalThis.${helperKey} = helper;
  })()`;
  new Function(auxiliaryExpression);
  // Syntax validation never executes the renderer in Node.
  new Function(expression);
  new Function(swarmExpression);
  const effectiveSourceMtime = usingMinifiedSource ? minifiedSourceStat.mtimeMs : sourceStat.mtimeMs;
  const effectiveDictionaryMtime = usingDesktopDictionary ? desktopDictionaryStat.mtimeMs : dictionaryStat.mtimeMs;
  return {
    expression, version: rendererVersion, dictionary: mainDictionary, dictionaryJson: mainDictionaryJson,
    marketplaceDictionary, marketplaceJson,
    nativeUiDictionary,
    sourceMtime: effectiveSourceMtime,
    rawSourceMtime: sourceStat.mtimeMs,
    minifiedSourceMtime: minifiedSourceStat?.mtimeMs ?? null,
    usingMinifiedSource,
    dictionaryMtime: effectiveDictionaryMtime,
    rawDictionaryMtime: dictionaryStat.mtimeMs,
    desktopDictionaryMtime: desktopDictionaryStat?.mtimeMs ?? null,
    usingDesktopDictionary,
    auxiliary: {
      expression: auxiliaryExpression, version: null, sourceMtime: auxiliarySourceStat.mtimeMs,
      dictionary: auxiliaryDictionary, dictionaryJson: auxiliaryDictionaryJson,
    },
    swarm: {
      expression: swarmExpression, version: null, sourceMtime: swarmSourceStat.mtimeMs,
      dictionary: swarmDictionary, dictionaryJson: swarmDictionaryJson,
    },
    loadedAt: new Date().toISOString(),
  };
}

function sessionRenderer(session, activeBundle = bundle) {
  return activeBundle[session.kind] || activeBundle;
}

function sessionIdentity(session) {
  if (session.kind === 'auxiliary') return auxiliaryIdentity;
  return session.kind === 'swarm' ? swarmLocation : knownApp;
}

async function installNow(session, mode) {
  if (session.closing || stopping) return false;
  const { client } = session;
  const activeBundle = bundle;
  const renderer = sessionRenderer(session, activeBundle);
  const identity = sessionIdentity(session);
  const mainWindow = session.kind === 'app';
  const fallbackTitles = mainWindow && backend?.getStatus().nativeChineseTitles === false;
  const titleModeChanged = mainWindow && session.fallbackTitles !== fallbackTitles;
  if (mode === 'titles' && !titleModeChanged) return true;
  const infoExpression = `(() => { const helper = globalThis.${helperKey}; return { active: Boolean(helper), version: typeof helper?.version === 'string' ? helper.version : null, contextOverridesEnabled: helper?.contextOverridesEnabled }; })()`;
  if (mode === 'ensure' && session.scriptId && session.sourceMtime === renderer.sourceMtime &&
      Boolean(session.usingMinifiedSource) === Boolean(renderer.usingMinifiedSource) &&
      session.dictionaryMtime === activeBundle.dictionaryMtime && !titleModeChanged) {
    const existingInfo = await evaluate(client, infoExpression);
    const versionMatches = (!renderer.version || existingInfo?.version === renderer.version) &&
      (!session.version || existingInfo?.version === session.version);
    const contextMatches = !mainWindow || existingInfo?.contextOverridesEnabled === undefined ||
      existingInfo?.contextOverridesEnabled === CONTEXT_OVERRIDES_ENABLED;
    if (existingInfo?.active && versionMatches && contextMatches) {
      session.version = existingInfo.version ?? null;
      return true;
    }
  }
  const expression = mainWindow ? `${renderer.expression}(${fallbackTitles})` : renderer.expression;
  if (mode === 'titles' && mainWindow && session.scriptId &&
      session.sourceMtime === renderer.sourceMtime &&
      Boolean(session.usingMinifiedSource) === Boolean(renderer.usingMinifiedSource)) {
    const versionCheck = renderer.version ? `helper.version !== ${JSON.stringify(renderer.version)}` : 'false';
    const updated = await evaluate(client, `(() => {
      if (!(${identity})) return null;
      const helper = globalThis.${helperKey};
      if (!helper || typeof helper.setFallbackTitles !== 'function' || ${versionCheck}) return null;
      helper.setFallbackTitles(${fallbackTitles});
      return { active: true, version: typeof helper.version === 'string' ? helper.version : null };
    })()`);
    if (updated?.active) {
      const oldScriptId = session.scriptId;
      session.scriptId = null;
      await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: oldScriptId });
      if (session.closing || stopping) return false;
      const result = await client.call('Page.addScriptToEvaluateOnNewDocument', { source: expression });
      session.scriptId = result.identifier;
      session.version = updated.version ?? null;
      session.fallbackTitles = fallbackTitles;
      return true;
    }
  }
  if (!(await evaluate(client, `Boolean(${identity})`))) return false;
  if (mainWindow) session.fallbackTitles = undefined;
  if (mode !== 'ensure' || titleModeChanged) {
    if (session.scriptId) await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId });
    session.scriptId = null;
  }
  if (mode === 'replace') {
    await evaluate(client, `(() => { if (${identity}) { globalThis.${helperKey}?.uninstall?.(); delete globalThis.${helperKey}; } })()`);
  }
  if (!session.scriptId) {
    const result = await client.call('Page.addScriptToEvaluateOnNewDocument', { source: expression });
    session.scriptId = result.identifier;
  }
  if (session.closing || stopping) return false;
  const shouldMergeMarketplace = mainWindow && (mode === 'refresh' || mode === 'replace') &&
    session.marketplaceLoaded && Boolean(activeBundle.marketplaceJson);
  if (mode === 'refresh') {
    const dictionaryJson = renderer.dictionaryJson ?? JSON.stringify(renderer.dictionary || activeBundle.dictionary);
    const marketplaceMerge = shouldMergeMarketplace
      ? `helper.mergeStrings?.(${activeBundle.marketplaceJson});`
      : '';
    const refreshed = await evaluate(client, `(() => {
      if (!(${identity})) return null;
      const helper = globalThis.${helperKey};
      if (!helper || typeof helper.refresh !== 'function') return null;
      helper.refresh(${dictionaryJson});
      ${marketplaceMerge}
      return { active: true, version: typeof helper.version === 'string' ? helper.version : null };
    })()`);
    if (refreshed?.active) {
      session.version = refreshed.version ?? null;
      session.sourceMtime = renderer.sourceMtime;
      session.usingMinifiedSource = renderer.usingMinifiedSource;
      session.dictionaryMtime = activeBundle.dictionaryMtime;
      if (mainWindow) session.fallbackTitles = fallbackTitles;
      return true;
    }
  }
  // Also installs into a document that navigated while the script was replaced.
  const evalExpression = shouldMergeMarketplace
    ? `(() => { ${expression}; if (${knownApp}) globalThis.${helperKey}?.mergeStrings?.(${activeBundle.marketplaceJson}); })()`
    : expression;
  await evaluate(client, evalExpression);
  const info = await evaluate(client, infoExpression);
  session.version = info?.version ?? null;
  if (info?.active) {
    session.sourceMtime = renderer.sourceMtime;
    session.usingMinifiedSource = renderer.usingMinifiedSource;
    session.dictionaryMtime = activeBundle.dictionaryMtime;
    if (mainWindow) session.fallbackTitles = fallbackTitles;
  }
  return Boolean(info?.active);
}

function install(session, mode = 'ensure') {
  session.operation = (session.operation ?? Promise.resolve()).catch(() => {}).then(() => installNow(session, mode));
  return session.operation;
}

function disconnect(session, restoreEnglish) {
  if (stopping && !session.cleanupStarted) session.client.cancelPending({ preserveMethods: shutdownPreservedMethods });
  if (session.disconnectPromise) return session.disconnectPromise;
  clearTimeout(session.navigationTimer);
  session.closing = true;
  session.disconnectPromise = (async () => {
    if (session.children?.size) {
      await Promise.allSettled([...session.children].map((child) => disconnect(child, restoreEnglish)));
    }
    await session.operation?.catch(() => {});
    session.cleanupStarted = true;
    try {
      if (restoreEnglish && session.client.connected) {
        const timeoutMs = stopping ? Math.max(0, shutdownDeadline - Date.now()) : undefined;
        if (timeoutMs !== 0) {
          // Send both removals together: a slow request must not hold up uninstall.
          const cleanup = [evaluate(session.client, `(() => { if (${sessionIdentity(session)}) { globalThis.${helperKey}?.uninstall?.(); delete globalThis.${helperKey}; } if (${knownApp}) globalThis.${backendBridgeKey}?.dispose(); })()`, timeoutMs)];
          if (session.scriptId) cleanup.push(session.client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.scriptId }, timeoutMs));
          if (session.fetchEnabled) cleanup.push(session.client.call('Fetch.disable', {}, timeoutMs));
          if (session.autoAttachEnabled) {
            cleanup.push(session.client.call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, timeoutMs));
          }
          await Promise.allSettled(cleanup);
        }
      }
      if (session.parentSession?.client.connected && session.sessionId) {
        const detachTimeout = stopping ? Math.max(0, shutdownDeadline - Date.now()) : 2000;
        if (detachTimeout !== 0) {
          await session.parentSession.client.call('Target.detachFromTarget', { sessionId: session.sessionId }, detachTimeout).catch(() => {});
        }
      }
    } finally { session.client.close(); }
  })();
  return session.disconnectPromise;
}

function scheduleInstall(session) {
  clearTimeout(session.navigationTimer);
  session.navigationTimer = setTimeout(() => {
    if (!stopping && !reloading && session.client.connected) {
      install(session)
        .then((active) => { if (active && session.kind === 'swarm' && !stopping) void saveStatus().catch(() => {}); })
        .catch(() => { lastError = 'renderer-reconnect-failed'; });
    }
  }, 0);
}

function handleDetachedChildTarget(appSession, event) {
  const sessionId = event?.sessionId;
  if (!sessionId || !appSession.children?.size) return;
  for (const child of appSession.children) {
    if (child.sessionId === sessionId) {
      child.client.close();
      break;
    }
  }
}

async function handleAttachedChildTarget(appSession, event) {
  const sessionId = event?.sessionId;
  const targetInfo = event?.targetInfo;
  const waitingForDebugger = Boolean(event?.waitingForDebugger);
  if (!sessionId) return;
  const resumeAndDetach = async () => {
    if (waitingForDebugger && appSession.client.connected) {
      const temp = appSession.client.session(sessionId);
      await temp.call('Runtime.runIfWaitingForDebugger', {}, 2000).catch(() => {});
      temp.close();
    }
    if (appSession.client.connected) {
      await appSession.client.call('Target.detachFromTarget', { sessionId }, 2000).catch(() => {});
    }
  };
  const isSwarmTarget = targetKind(targetInfo) === 'swarm';
  // Chromium creates brand-new OOPIF targets with an empty or about:blank URL
  // before the plugin:// navigation commits. Pre-register the URL-guarded Swarm
  // script before resuming so the very first paint is already localized, then
  // promote or detach as soon as the committed URL is known.
  const isUncommittedIframe = targetInfo?.type === 'iframe' && (!targetInfo.url || targetInfo.url === 'about:blank');
  if (stopping || appSession.closing || !targetInfo?.targetId || (!isSwarmTarget && !isUncommittedIframe)) {
    await resumeAndDetach();
    return;
  }
  const existing = sessions.get(targetInfo.targetId);
  if ((existing && existing.client.connected && !existing.closing) || pendingChildTargets.has(targetInfo.targetId)) {
    await resumeAndDetach();
    return;
  }
  const childClient = appSession.client.session(sessionId);
  const childSession = {
    client: childClient,
    kind: 'swarm',
    targetId: targetInfo.targetId,
    sessionId,
    parentSession: appSession,
    pendingSwarm: !isSwarmTarget,
    pendingTimer: null,
    attachedAt: Date.now(),
    scriptId: null,
    fetchEnabled: false,
    version: null,
    navigationTimer: null,
    closing: false,
    operation: Promise.resolve(),
  };
  const clearPending = () => {
    clearTimeout(childSession.pendingTimer);
    childSession.pendingTimer = null;
    pendingChildTargets.delete(targetInfo.targetId);
  };
  const promotePending = () => {
    if (!childSession.pendingSwarm || childSession.closing || stopping) return;
    childSession.pendingSwarm = false;
    clearPending();
    const active = sessions.get(targetInfo.targetId);
    if (active && active !== childSession && active.client.connected && !active.closing) {
      void disconnect(childSession, true);
      return;
    }
    childSession.attachedAt = Date.now();
    sessions.set(targetInfo.targetId, childSession);
    scheduleInstall(childSession);
  };
  const checkPendingUrl = (url) => {
    if (!childSession.pendingSwarm || childSession.closing || stopping) return;
    if (!url || url === 'about:blank') return;
    if (targetKind({ type: 'iframe', url }) === 'swarm') promotePending();
    else {
      clearPending();
      void disconnect(childSession, true);
    }
  };
  appSession.children.add(childSession);
  if (isSwarmTarget) {
    sessions.set(targetInfo.targetId, childSession);
  } else {
    pendingChildTargets.add(targetInfo.targetId);
    childSession.pendingTimer = setTimeout(() => {
      if (childSession.pendingSwarm && !childSession.closing) {
        clearPending();
        void disconnect(childSession, true);
      }
    }, 3000);
  }
  childClient.on('close', () => {
    clearPending();
    clearTimeout(childSession.navigationTimer);
    appSession.children.delete(childSession);
    if (sessions.get(targetInfo.targetId) === childSession) sessions.delete(targetInfo.targetId);
  });
  childClient.on('Page.domContentEventFired', () => {
    if (childSession.pendingSwarm) {
      void evaluate(childClient, 'typeof location !== "undefined" ? location.href : ""', 1500)
        .then(url => {
          if (typeof url === 'string' && targetKind({ type: 'iframe', url }) === 'swarm') promotePending();
          else if (childSession.pendingSwarm) { clearPending(); void disconnect(childSession, true); }
        })
        .catch(() => {});
      return;
    }
    scheduleInstall(childSession);
  });
  childClient.on('Page.frameNavigated', (params) => {
    if (childSession.pendingSwarm) {
      checkPendingUrl(params?.frame?.url);
      return;
    }
    scheduleInstall(childSession);
  });

  if (waitingForDebugger || !isSwarmTarget) {
    childSession.operation = (async () => {
      let resumed = !waitingForDebugger;
      try {
        const activeBundle = bundle;
        const renderer = sessionRenderer(childSession, activeBundle);
        const enablePromise = childClient.call('Page.enable');
        const scriptPromise = childClient.call('Page.addScriptToEvaluateOnNewDocument', { source: renderer.expression });
        const tasks = [enablePromise, scriptPromise];
        if (waitingForDebugger) {
          tasks.push(childClient.call('Runtime.runIfWaitingForDebugger').then(() => { resumed = true; }));
        }
        const [, scriptResult] = await Promise.all(tasks);
        childSession.scriptId = scriptResult?.identifier ?? null;
        childSession.sourceMtime = renderer.sourceMtime;
        childSession.dictionaryMtime = activeBundle?.dictionaryMtime;
        return true;
      } catch {
        if (!resumed && childClient.connected) {
          await childClient.call('Runtime.runIfWaitingForDebugger', {}, 2000).catch(() => {});
        }
        clearPending();
        await disconnect(childSession, true);
        return false;
      }
    })();
    return;
  }

  childSession.operation = (async () => {
    try {
      await childClient.call('Page.enable');
      const installed = await installNow(childSession, 'ensure');
      if (!installed && !(await evaluate(childClient, `Boolean((${swarmLocation}) && document.readyState === 'loading')`))) {
        throw new Error('Renderer did not initialize');
      }
      if (!stopping) void saveStatus().catch(() => {});
      return true;
    } catch {
      await disconnect(childSession, true);
      return false;
    }
  })();
}

async function portFromApp() {
  let missing = true;
  for (const directory of antigravityDataDirectories) {
    try {
      const contents = await readFile(join(directory, 'DevToolsActivePort'), 'utf8');
      const port = Number(contents.split(/\r?\n/, 1)[0]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
      missing = false;
    } catch (error) {
      if (error.code !== 'ENOENT') missing = false;
    }
  }
  return missing ? null : undefined;
}

function targetKind(target) {
  try {
    const page = new URL(target.url);
    if (target.type === 'page' && page.protocol === 'data:' && auxiliaryPageKind(target.url)) return 'auxiliary';
    if (target.type === 'page' && (page.protocol === 'https:' || page.protocol === 'http:') && page.hostname === '127.0.0.1') return 'app';
    if (target.type === 'iframe' && page.protocol === 'plugin:' && /^swarm--swarm_board-\d+$/.test(page.hostname) && page.pathname === '/') return 'swarm';
  } catch { /* Ignore unrelated or invalid targets. */ }
  return null;
}

function eligibleTarget(target, port, kind = targetKind(target)) {
  if (!kind) return false;
  try {
    const socket = new URL(target.webSocketDebuggerUrl);
    return socket.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(socket.hostname) && Number(socket.port) === port;
  } catch { return false; }
}

function cacheCdpFetchBody(key, base64Body) {
  if (cdpFetchCache.size >= cdpFetchCacheMaxEntries) {
    cdpFetchCache.delete(cdpFetchCache.keys().next().value);
  }
  cdpFetchCache.set(key, base64Body);
}

function recordRejection(targetId, loading) {
  const now = Date.now();
  const previous = rejectedTargets.get(targetId);
  if (loading) {
    rejectedTargets.set(targetId, { until: now + loadingRejectionDelayMs, attempts: previous?.attempts ?? 0 });
    scheduleDiscover(loadingRejectionDelayMs);
    return;
  }
  const attempts = previous?.attempts ?? 0;
  const delay = rejectionBackoffMs[Math.min(attempts, rejectionBackoffMs.length - 1)];
  rejectedTargets.set(targetId, { until: now + delay, attempts: Math.min(attempts + 1, rejectionBackoffMs.length) });
  if (delay <= 1000) scheduleDiscover(delay);
}

async function runConcurrent(items, limit, worker) {
  const list = [...items];
  if (!list.length) return [];
  const concurrency = Math.max(1, Math.min(limit, list.length));
  let cursor = 0;
  const results = new Array(list.length);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < list.length) {
      const index = cursor++;
      try { results[index] = { status: 'fulfilled', value: await worker(list[index], index) }; }
      catch (reason) { results[index] = { status: 'rejected', reason }; }
    }
  }));
  return results;
}

function scheduleDiscover(delayMs = 0) {
  if (stopping || reloading) return;
  if (discovering) {
    rediscoverRequested = true;
    return;
  }
  const due = Date.now() + delayMs;
  if (discoverTriggerTimer && due >= discoverTriggerDue) return;
  clearTimeout(discoverTriggerTimer);
  discoverTriggerDue = due;
  discoverTriggerTimer = setTimeout(() => {
    discoverTriggerTimer = null;
    discoverTriggerDue = Infinity;
    if (!stopping && !reloading) void discover().catch(() => {});
  }, delayMs);
}

function closeBrowserClient() {
  clearTimeout(discoverTriggerTimer);
  discoverTriggerTimer = null;
  discoverTriggerDue = Infinity;
  browserAutoAttachEnabled = false;
  browserChildren.clear();
  if (!browserClient) return;
  const client = browserClient;
  browserClient = null;
  browserClientPort = null;
  client.close();
}

async function enableAppAutoAttach(session) {
  const { client } = session;
  if (typeof client.session !== 'function' || session.autoAttachEnabled) return;
  if (!session.targetListenersAttached) {
    session.targetListenersAttached = true;
    client.on('Target.attachedToTarget', event => { void handleAttachedChildTarget(session, event); });
    client.on('Target.detachedFromTarget', event => { handleDetachedChildTarget(session, event); });
  }
  try {
    await client.call('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    });
    session.autoAttachEnabled = true;
  } catch { /* Non-Target CDP mocks or older engines fall back to polling. */ }
}

async function enableAppFetchInterceptor(session) {
  const { client } = session;
  if (session.fetchEnabled || backend?.isMainBundleManaged?.()) return;
  if (!session.fetchListenerAttached) {
    session.fetchListenerAttached = true;
    client.on('Fetch.requestPaused', event => {
      const { requestId, request: req, responseStatusCode, responseErrorReason, responseHeaders } = event;
      const passThrough = () => client.call('Fetch.continueResponse', { requestId }).catch(() => {});
      if (stopping || session.closing || responseErrorReason || responseStatusCode !== 200) {
        void passThrough();
        return;
      }
      let parsed;
      try { parsed = new URL(req?.url || ''); } catch { void passThrough(); return; }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname !== '127.0.0.1') {
        void passThrough();
        return;
      }
      void (async () => {
        try {
          if (parsed.pathname === '/main.js') {
            const cacheKey = `main:${parsed.href}`;
            let bodyBase64 = cdpFetchCache.get(cacheKey);
            if (bodyBase64 === undefined) {
              const body = await client.call('Fetch.getResponseBody', { requestId });
              if (body.base64Encoded) {
                const rawBuf = Buffer.from(body.body, 'base64');
                const unwrapped = unwrapDesktopMainBundleBuffer(rawBuf);
                if (!unwrapped.changed) { await passThrough(); return; }
                bodyBase64 = (unwrapped.chunks.length === 1
                  ? unwrapped.chunks[0]
                  : Buffer.concat(unwrapped.chunks, unwrapped.byteLength)).toString('base64');
              } else {
                const unwrapped = unwrapDesktopMainBundle(body.body);
                if (!unwrapped.changed) { await passThrough(); return; }
                bodyBase64 = Buffer.from(unwrapped.source, 'utf8').toString('base64');
              }
              cacheCdpFetchBody(cacheKey, bodyBase64);
            }
            const headers = (responseHeaders ?? []).filter(h => !['content-length', 'content-encoding'].includes(h.name?.toLowerCase()));
            await client.call('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: headers,
              body: bodyBase64,
            });
            return;
          }
          if (parsed.pathname === '/i18n/en.json') {
            const cacheKey = `i18n:${parsed.origin}${parsed.search}:${bundle?.dictionaryMtime ?? 0}`;
            let bodyBase64 = cdpFetchCache.get(cacheKey);
            if (bodyBase64 === undefined) {
              const zhResponse = await fetch(`${parsed.origin}/i18n/zh-CN.json${parsed.search}`, { signal: AbortSignal.timeout(5000) });
              if (!zhResponse.ok) { await passThrough(); return; }
              const dictStrings = bundle?.dictionary?.strings || bundle?.dictionary || {};
              const zhText = patchDesktopI18nCatalog(
                await zhResponse.text(),
                key => (Object.hasOwn(dictStrings, key) && typeof dictStrings[key] === 'string' ? dictStrings[key] : undefined),
              );
              bodyBase64 = Buffer.from(zhText, 'utf8').toString('base64');
              cacheCdpFetchBody(cacheKey, bodyBase64);
            }
            const headers = (responseHeaders ?? []).filter(h => !['content-length', 'content-encoding'].includes(h.name?.toLowerCase()));
            await client.call('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: headers,
              body: bodyBase64,
            });
            return;
          }
          await passThrough();
        } catch {
          await passThrough();
        }
      })();
    });
  }
  try {
    await client.call('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://127.0.0.1:*/main.js*', resourceType: 'Script', requestStage: 'Response' },
        { urlPattern: 'http://127.0.0.1:*/main.js*', resourceType: 'Script', requestStage: 'Response' },
        { urlPattern: 'https://127.0.0.1:*/i18n/en.json*', requestStage: 'Response' },
        { urlPattern: 'http://127.0.0.1:*/i18n/en.json*', requestStage: 'Response' },
      ],
    });
    session.fetchEnabled = true;
  } catch { /* Non-Fetch CDP mocks or older engines continue normally. */ }
}

async function enableAppMarketplaceBinding(session) {
  const { client } = session;
  if (!bundle?.marketplaceJson || session.marketplaceBindingEnabled || session.closing || stopping) return;
  if (typeof client.on !== 'function') return;
  if (session.marketplaceBindingPromise) return session.marketplaceBindingPromise;
  if (!session.marketplaceListenerAttached) {
    session.marketplaceListenerAttached = true;
    client.on('Runtime.bindingCalled', event => { void handleMarketplaceRequest(session, event).catch(() => {}); });
  }
  const promise = (async () => {
    try {
      await client.call('Runtime.addBinding', { name: marketplaceBinding });
      session.marketplaceBindingEnabled = true;
    } catch { /* Non-Runtime CDP mocks continue normally. */ }
    finally {
      if (session.marketplaceBindingPromise === promise) session.marketplaceBindingPromise = null;
    }
  })();
  session.marketplaceBindingPromise = promise;
  return promise;
}

async function enableAppInterceptors(session) {
  await enableAppAutoAttach(session);
  if (stopping || session.closing) return;
  await enableAppFetchInterceptor(session);
  if (stopping || session.closing) return;
  await enableAppMarketplaceBinding(session);
}

async function handleAttachedPageTarget(client, event) {
  const sessionId = event?.sessionId;
  const targetInfo = event?.targetInfo;
  const waitingForDebugger = Boolean(event?.waitingForDebugger);
  if (!sessionId) return;
  const resumeAndDetach = async () => {
    if (waitingForDebugger && client.connected) {
      const temp = client.session(sessionId);
      await temp.call('Runtime.runIfWaitingForDebugger', {}, 2000).catch(() => {});
      temp.close();
    }
    if (client.connected) {
      await client.call('Target.detachFromTarget', { sessionId }, 2000).catch(() => {});
    }
  };
  // Already-open pages at startup are handled by discover(); only intercept
  // newly created paused pages here so they are localized before first paint.
  if (!waitingForDebugger || stopping || !client.connected || !targetInfo?.targetId || targetInfo.type !== 'page') {
    await resumeAndDetach();
    return;
  }
  const initialKind = targetKind(targetInfo);
  const isUncommittedPage = !targetInfo.url || targetInfo.url === 'about:blank';
  if ((initialKind !== 'app' && initialKind !== 'auxiliary' && !isUncommittedPage) ||
      sessions.has(targetInfo.targetId) || pendingChildTargets.has(targetInfo.targetId)) {
    await resumeAndDetach();
    return;
  }

  const parentProxy = { client };
  const childClient = client.session(sessionId);
  const childSession = {
    client: childClient,
    kind: initialKind || 'auxiliary',
    targetId: targetInfo.targetId,
    sessionId,
    parentSession: parentProxy,
    pendingPage: !initialKind,
    pendingTimer: null,
    attachedAt: Date.now(),
    scriptId: null,
    fetchEnabled: false,
    autoAttachEnabled: false,
    marketplaceBindingEnabled: false,
    marketplaceLoaded: false,
    children: new Set(),
    version: null,
    navigationTimer: null,
    closing: false,
    operation: Promise.resolve(),
  };
  const clearPending = () => {
    clearTimeout(childSession.pendingTimer);
    childSession.pendingTimer = null;
    pendingChildTargets.delete(targetInfo.targetId);
  };
  const disableUnusedFetch = () => {
    if (!childSession.fetchEnabled || !childClient.connected) return;
    childSession.fetchEnabled = false;
    void childClient.call('Fetch.disable', {}, 2000).catch(() => {});
  };
  const promotePage = (resolvedKind) => {
    if (!childSession.pendingPage || childSession.closing || stopping) return;
    childSession.pendingPage = false;
    clearPending();
    const active = sessions.get(targetInfo.targetId);
    if (active && active !== childSession && active.client.connected && !active.closing) {
      void disconnect(childSession, true);
      return;
    }
    childSession.kind = resolvedKind;
    childSession.attachedAt = Date.now();
    const activeBundle = bundle;
    sessions.set(targetInfo.targetId, childSession);
    if (resolvedKind === 'app') {
      // Remove the tiny auxiliary preload script and immediately install the
      // main renderer while main.js is still downloading/parsing.
      const auxId = childSession.scriptId;
      childSession.scriptId = null;
      if (auxId && childClient.connected) {
        void childClient.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: auxId }, 2000).catch(() => {});
      }
      if (CONTEXT_OVERRIDES_ENABLED && !childSession.bindingAdded) {
        childSession.bindingAdded = true;
        childClient.on('Runtime.bindingCalled', ev => { void handleBackendRequest(childSession, ev).catch(() => {}); });
        void childClient.call('Runtime.addBinding', { name: backendBinding }, 2000).catch(() => {});
      }
      if (backend?.refresh) void backend.refresh({ hasDesktopWindow: true, verifyDesktop: true }).catch(() => {});
      if (bundle?.marketplaceJson && !childSession.marketplaceBindingEnabled) {
        const mpReady = enableAppMarketplaceBinding(childSession);
        childSession.operation = (childSession.operation ?? Promise.resolve()).catch(() => {}).then(() => mpReady);
      }
      void install(childSession).catch(() => { lastError = 'renderer-reconnect-failed'; });
      void enableAppInterceptors(childSession).catch(() => {});
    } else {
      disableUnusedFetch();
      childSession.sourceMtime = activeBundle?.auxiliary?.sourceMtime;
      childSession.dictionaryMtime = activeBundle?.dictionaryMtime;
      scheduleInstall(childSession);
    }
  };

  browserChildren.add(childSession);
  if (initialKind) {
    sessions.set(targetInfo.targetId, childSession);
  } else {
    pendingChildTargets.add(targetInfo.targetId);
    childSession.pendingTimer = setTimeout(() => {
      if (childSession.pendingPage && !childSession.closing) {
        clearPending();
        void disconnect(childSession, true);
      }
    }, 3000);
  }
  childClient.on('close', () => {
    clearPending();
    clearTimeout(childSession.navigationTimer);
    browserChildren.delete(childSession);
    if (sessions.get(targetInfo.targetId) === childSession) sessions.delete(targetInfo.targetId);
  });
  childClient.on('Page.frameNavigated', (params) => {
    if (params?.frame?.parentId) return;
    if (childSession.pendingPage) {
      const navUrl = params?.frame?.url || '';
      if (!navUrl || navUrl === 'about:blank') return;
      const resolvedKind = targetKind({ type: 'page', url: navUrl });
      if (resolvedKind === 'app' || resolvedKind === 'auxiliary') promotePage(resolvedKind);
      else {
        clearPending();
        void disconnect(childSession, true);
      }
      return;
    }
    scheduleInstall(childSession);
  });
  childClient.on('Page.domContentEventFired', () => {
    if (childSession.pendingPage) {
      void evaluate(childClient, 'typeof location !== "undefined" ? location.href : ""', 1500)
        .then(url => {
          const resolvedKind = typeof url === 'string' ? targetKind({ type: 'page', url }) : null;
          if (resolvedKind === 'app' || resolvedKind === 'auxiliary') promotePage(resolvedKind);
          else if (childSession.pendingPage) { clearPending(); void disconnect(childSession, true); }
        })
        .catch(() => {});
      return;
    }
    scheduleInstall(childSession);
  });

  childSession.operation = (async () => {
    let resumed = false;
    try {
      const activeBundle = bundle;
      const fallbackTitles = backend?.getStatus().nativeChineseTitles === false;
      const appExpr = `${activeBundle.expression}(${fallbackTitles})`;
      const auxExpr = activeBundle.auxiliary.expression;
      if (initialKind === 'app') {
        if (activeBundle?.marketplaceJson) {
          await enableAppMarketplaceBinding(childSession);
          if (childSession.closing || stopping) {
            if (!resumed && childClient.connected) {
              await childClient.call('Runtime.runIfWaitingForDebugger', {}, 2000).catch(() => {});
            }
            return false;
          }
        }
        const tasks = [childClient.call('Page.enable')];
        if (CONTEXT_OVERRIDES_ENABLED) {
          childSession.bindingAdded = true;
          tasks.push(childClient.call('Runtime.addBinding', { name: backendBinding }));
          childClient.on('Runtime.bindingCalled', ev => { void handleBackendRequest(childSession, ev).catch(() => {}); });
        }
        tasks.push(enableAppInterceptors(childSession));
        tasks.push(childClient.call('Page.addScriptToEvaluateOnNewDocument', { source: appExpr }));
        tasks.push(childClient.call('Runtime.runIfWaitingForDebugger').then(() => { resumed = true; }));
        const results = await Promise.all(tasks);
        const scriptResult = results[results.length - 2];
        childSession.scriptId = scriptResult?.identifier ?? null;
        childSession.sourceMtime = activeBundle.sourceMtime;
        childSession.usingMinifiedSource = activeBundle.usingMinifiedSource;
        childSession.dictionaryMtime = activeBundle.dictionaryMtime;
        childSession.fallbackTitles = fallbackTitles;
        if (backend?.refresh) void backend.refresh({ hasDesktopWindow: true, verifyDesktop: true }).catch(() => {});
      } else if (initialKind === 'auxiliary') {
        const tasks = [
          childClient.call('Page.enable'),
          childClient.call('Page.addScriptToEvaluateOnNewDocument', { source: auxExpr }),
          childClient.call('Runtime.runIfWaitingForDebugger').then(() => { resumed = true; }),
        ];
        const [, scriptResult] = await Promise.all(tasks);
        childSession.scriptId = scriptResult?.identifier ?? null;
        childSession.sourceMtime = activeBundle.auxiliary.sourceMtime;
        childSession.dictionaryMtime = activeBundle.dictionaryMtime;
      } else {
        // Uncommitted new page: only pre-register the tiny (~11 KB) auxiliary
        // script before resuming so blank/splash/DevTools/auxiliary pages never
        // receive the ~1.6 MB main app bundle. When backend does not manage
        // /main.js natively, enable strictly-scoped loopback Fetch before
        // resuming so a newly promoted app page never misses its first /main.js.
        const pageEnablePromise = childClient.call('Page.enable');
        const auxScriptPromise = childClient.call('Page.addScriptToEvaluateOnNewDocument', { source: auxExpr });
        const earlyFetchPromise = backend?.isMainBundleManaged?.()
          ? Promise.resolve()
          : enableAppFetchInterceptor(childSession);
        const resumePromise = childClient.call('Runtime.runIfWaitingForDebugger').then(() => { resumed = true; });
        const [, auxRes] = await Promise.all([pageEnablePromise, auxScriptPromise, earlyFetchPromise, resumePromise]);
        childSession.scriptId = auxRes?.identifier ?? null;
      }
      return true;
    } catch {
      if (!resumed && childClient.connected) {
        await childClient.call('Runtime.runIfWaitingForDebugger', {}, 2000).catch(() => {});
      }
      clearPending();
      await disconnect(childSession, true);
      return false;
    }
  })();
}

async function ensureBrowserWatcher(port) {
  if (!port || stopping) return;
  if (browserClient?.connected && browserClientPort === port) return;
  closeBrowserClient();
  let client;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!response?.ok) return;
    const info = await response.json();
    const wsUrl = info && !Array.isArray(info) && typeof info.webSocketDebuggerUrl === 'string' ? info.webSocketDebuggerUrl : null;
    if (!wsUrl) return;
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname) || Number(parsed.port) !== port) return;
    if (stopping || currentPort !== port) return;
    client = await CdpClient.connect(wsUrl, 2500);
    if (stopping || currentPort !== port) { client.close(); return; }
    const onTargetEvent = event => {
      if (stopping) return;
      const targetInfo = event?.targetInfo;
      if (!targetInfo?.targetId || sessions.has(targetInfo.targetId) || pendingChildTargets.has(targetInfo.targetId)) return;
      const kind = targetKind(targetInfo);
      if (kind === 'app' || kind === 'auxiliary' || kind === 'swarm') scheduleDiscover(0);
    };
    client.on('Target.targetCreated', onTargetEvent);
    client.on('Target.targetInfoChanged', onTargetEvent);
    if (typeof client.session === 'function') {
      client.on('Target.attachedToTarget', event => { void handleAttachedPageTarget(client, event); });
      client.on('Target.detachedFromTarget', event => {
        const sid = event?.sessionId;
        if (!sid) return;
        for (const child of browserChildren) {
          if (child.sessionId === sid) { child.client.close(); break; }
        }
      });
    }
    client.on('close', () => {
      if (browserClient === client) {
        browserClient = null;
        browserClientPort = null;
        browserAutoAttachEnabled = false;
        browserChildren.clear();
      }
    });
    await client.call('Target.setDiscoverTargets', { discover: true }, 2000);
    if (stopping || currentPort !== port) { client.close(); return; }
    browserClient = client;
    browserClientPort = port;
    if (typeof client.session === 'function') {
      // Non-blocking best-effort page auto-attach so brand-new auxiliary and
      // app windows are preloaded before first paint without delaying discovery.
      void client.call('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'page', exclude: false }],
      }, 2000).then(() => {
        if (browserClient === client && !stopping) browserAutoAttachEnabled = true;
      }).catch(() => {});
    }
  } catch {
    client?.close();
    /* Browser-level target discovery is best effort; polling remains as fallback. */
  }
}

async function discover() {
  if (discovering || stopping || reloading) return;
  discovering = true;
  const discoveryStartedAt = new Date().toISOString();
  let resolveDiscovery;
  discoverySettled = new Promise((resolve) => { resolveDiscovery = resolve; });
  try {
    const port = await portFromApp();
    if (port !== currentPort) {
      closeBrowserClient();
      await Promise.allSettled([...sessions.values()].map((session) => disconnect(session, true)));
      sessions.clear();
      pendingChildTargets.clear();
      rejectedTargets.clear();
      cdpFetchCache.clear();
      lastError = null;
      currentPort = port;
    }
    if (!port) { appReachable = false; closeBrowserClient(); return; }
    const fetchStartedAt = Date.now();
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new Error('CDP discovery unavailable');
    const targets = await response.json();
    if (!Array.isArray(targets)) throw new Error('CDP target list invalid');
    appReachable = true;
    void ensureBrowserWatcher(port);
    const eligibleEntries = [];
    const activeKinds = new Map();
    const seenIds = new Set();
    for (const target of targets) {
      if (target?.id) seenIds.add(target.id);
      const kind = targetKind(target);
      if (!eligibleTarget(target, port, kind)) continue;
      eligibleEntries.push({ target, kind });
      activeKinds.set(target.id, kind);
    }
    eligibleEntries.sort((a, b) => (a.kind === 'app' ? 0 : 1) - (b.kind === 'app' ? 0 : 1));
    for (const targetId of rejectedTargets.keys()) {
      if (!seenIds.has(targetId)) rejectedTargets.delete(targetId);
    }
    const staleSessions = [];
    for (const [id, session] of sessions) {
      if (session.parentSession && session.client.connected && session.attachedAt >= fetchStartedAt) continue;
      if (activeKinds.get(id) !== session.kind || !session.client.connected) {
        staleSessions.push([id, session]);
      }
    }
    if (staleSessions.length) {
      await Promise.allSettled(staleSessions.map(async ([id, session]) => {
        await disconnect(session, true);
        if (sessions.get(id) === session) sessions.delete(id);
      }));
    }
    const now = Date.now();
    const pendingEntries = eligibleEntries.filter(({ target }) =>
      !sessions.has(target.id) && !pendingChildTargets.has(target.id) && (rejectedTargets.get(target.id)?.until ?? 0) <= now);
    const pendingBackendRefreshes = [];
    await runConcurrent(pendingEntries, discoverConcurrency, async ({ target, kind }) => {
      if (stopping || sessions.has(target.id)) return;
      let client;
      let session;
      try {
        client = await CdpClient.connect(target.webSocketDebuggerUrl);
        discoveryClients.add(client);
        if (stopping) { client.close(); return; }
        // The native bridge identifies the main App. Swarm's exact plugin
        // address also admits a loading document so its DOM-ready event can install.
        const identity = sessionIdentity({ kind });
        const identityResult = await evaluate(
          client,
          `Boolean(${identity}) ? true : (typeof document !== 'undefined' && document.readyState === 'loading' ? 'loading' : false)`,
        );
        if (identityResult !== true) {
          recordRejection(target.id, identityResult === 'loading');
          client.close();
          return;
        }
        if (stopping) { client.close(); return; }
        if (kind === 'app' && backend?.refresh) {
          pendingBackendRefreshes.push(backend.refresh({ hasDesktopWindow: true, verifyDesktop: true }).catch(() => {}));
        }
        session = {
          client, kind, scriptId: null, fetchEnabled: false, autoAttachEnabled: false,
          marketplaceBindingEnabled: false, marketplaceLoaded: false,
          children: new Set(), version: null, navigationTimer: null, closing: false, operation: Promise.resolve(),
        };
        if (CONTEXT_OVERRIDES_ENABLED && kind === 'app') {
          await client.call('Runtime.addBinding', { name: backendBinding });
          client.on('Runtime.bindingCalled', event => { void handleBackendRequest(session, event).catch(() => {}); });
        }
        await client.call('Page.enable');
        if (kind === 'app' && bundle?.marketplaceJson) {
          await enableAppMarketplaceBinding(session);
          if (stopping) { await disconnect(session, true); return; }
        }
        client.on('Page.domContentEventFired', () => scheduleInstall(session));
        client.on('Page.frameNavigated', (params) => { if (kind === 'swarm' || !params.frame?.parentId) scheduleInstall(session); });
        client.on('close', () => {
          clearTimeout(session.navigationTimer);
          if (sessions.get(target.id) === session) sessions.delete(target.id);
        });
        if (!(await install(session)) && !(kind !== 'app' && await evaluate(client, `Boolean((${identity}) && document.readyState === 'loading')`)))
          throw new Error('Renderer did not initialize');
        if (stopping) { await disconnect(session, true); return; }
        if (kind === 'app') {
          await enableAppInterceptors(session);
          if (stopping) { await disconnect(session, true); return; }
        }
        rejectedTargets.delete(target.id);
        sessions.set(target.id, session);
        lastError = null;
      } catch {
        if (session) await disconnect(session, true);
        else client?.close();
        if (!stopping) lastError = 'window-connect-failed';
      } finally {
        if (client) discoveryClients.delete(client);
      }
    });
    if (pendingBackendRefreshes.length) await Promise.allSettled(pendingBackendRefreshes);
    if (stopping) return;
    // A backend change can arrive while a new window is still being registered.
    // Read the current policy again after admission, including failed updates.
    const fallbackTitles = backend?.getStatus().nativeChineseTitles === false;
    await Promise.allSettled(
      [...sessions.values()]
        .filter(session => session.kind === 'app' && session.fallbackTitles !== fallbackTitles)
        .map(session => install(session, 'titles')),
    );
    const healthIntervalMs = browserClient?.connected ? steadyHealthCheckIntervalMs : fallbackHealthCheckIntervalMs;
    if (lastRendererHealth === 0 && sessions.size > 0) {
      lastRendererHealth = Date.now();
    } else if (sessions.size > 0 && Date.now() - lastRendererHealth >= healthIntervalMs) {
      lastRendererHealth = Date.now();
      await runConcurrent([...sessions.entries()], discoverConcurrency, async ([id, session]) => {
        if (stopping || session.closing) return;
        try {
          const active = await evaluate(
            session.client,
            `Boolean((${sessionIdentity(session)}) && globalThis.${helperKey})`,
            healthCheckTimeoutMs,
          );
          if (!active && !stopping && !session.closing) await install(session);
        } catch {
          await disconnect(session, false);
          if (sessions.get(id) === session) sessions.delete(id);
        }
      });
    }
    lastError = sessions.size ? null : lastError;
  } catch {
    appReachable = false;
    closeBrowserClient();
    // Closing Antigravity is an expected waiting state, not an error to report.
  } finally {
    discovering = false;
    lastDiscoverAt = Date.now();
    lastDiscovery = { startedAt: discoveryStartedAt, debugPortPresent: currentPort === undefined ? null : currentPort !== null };
    if (!stopping) await saveStatus().catch(() => {});
    resolveDiscovery();
    if (rediscoverRequested && !stopping && !reloading) {
      rediscoverRequested = false;
      scheduleDiscover(0);
    }
  }
}

function reload() {
  if (reloadPromise) return reloadPromise;
  reloading = true;
  reloadPromise = (async () => {
    let nextBundle;
    try {
      // Load completely before replacing the working bundle or touching a page.
      nextBundle = await loadBundle();
    } catch (error) {
      bundleError = 'dictionary-reload-failed';
      await saveStatus().catch(() => {});
      throw error;
    }
    bundle = nextBundle;
    bundleError = null;
    cdpFetchCache.clear();
    // Wait for any in-flight discovery to settle before fanning out to sessions.
    await discoverySettled.catch(() => {});
    await Promise.all([
      backend?.refreshNativeUi?.(bundle.nativeUiDictionary)?.catch?.(() => { lastError = 'native-ui-reload-failed'; }),
      ...[...sessions.values()].map(async (session) => {
        try {
          if (session.kind === 'app' && bundle.marketplaceJson && !session.marketplaceBindingEnabled && !stopping && !session.closing) {
            await enableAppMarketplaceBinding(session);
          }
          const nextRenderer = sessionRenderer(session);
          const sameSource = session.sourceMtime === nextRenderer.sourceMtime &&
            Boolean(session.usingMinifiedSource) === Boolean(nextRenderer.usingMinifiedSource);
          await install(session, sameSource ? 'refresh' : 'replace');
        }
        catch { lastError = 'renderer-reload-failed'; }
      }),
    ]);
    await saveStatus();
    return snapshot();
  })().finally(() => {
    reloading = false;
    reloadPromise = null;
  });
  return reloadPromise;
}

async function checkBundleFiles() {
  lastBundleStatAt = Date.now();
  const [sourceStat, minifiedSourceStat, swarmSourceStat, auxiliarySourceStat, dictionaryStat, desktopDictionaryStat] = await Promise.all([
    stat(sourcePath), stat(minifiedSourcePath).catch(() => null),
    stat(swarmSourcePath), stat(auxiliarySourcePath),
    stat(dictionaryPath), stat(desktopDictionaryPath).catch(() => null),
  ]);
  const minFresh = isFreshAssetStat(minifiedSourceStat, sourceStat);
  const sourceChanged = bundle.usingMinifiedSource
    ? (!minFresh || minifiedSourceStat.mtimeMs !== bundle.sourceMtime ||
       (bundle.rawSourceMtime !== undefined && sourceStat.mtimeMs !== bundle.rawSourceMtime))
    : (sourceStat.mtimeMs !== bundle.sourceMtime ||
       (bundle.minifiedSourceMtime !== undefined && minFresh && minifiedSourceStat.mtimeMs !== bundle.minifiedSourceMtime));
  const desktopDictFresh = isFreshAssetStat(desktopDictionaryStat, dictionaryStat);
  const dictionaryChanged = bundle.usingDesktopDictionary
    ? (!desktopDictFresh || desktopDictionaryStat.mtimeMs !== bundle.dictionaryMtime ||
       (bundle.rawDictionaryMtime !== undefined && dictionaryStat.mtimeMs !== bundle.rawDictionaryMtime))
    : (dictionaryStat.mtimeMs !== bundle.dictionaryMtime ||
       (bundle.desktopDictionaryMtime !== undefined && desktopDictFresh && desktopDictionaryStat.mtimeMs !== bundle.desktopDictionaryMtime));
  if (sourceChanged ||
      swarmSourceStat.mtimeMs !== bundle.swarm.sourceMtime ||
      auxiliarySourceStat.mtimeMs !== bundle.auxiliary.sourceMtime ||
      dictionaryChanged) {
    await reload();
  }
}

function startBundleWatcher() {
  if (typeof watch !== 'function' || bundleWatcher || stopping) return;
  try {
    const watcher = watch(runtimeDir, { persistent: false }, (_eventType, filename) => {
      if (stopping) return;
      if (filename && !watchedBundleFiles.has(String(filename))) return;
      clearTimeout(bundleWatchTimer);
      bundleWatchTimer = setTimeout(() => {
        bundleWatchTimer = null;
        if (!stopping) void checkBundleFiles().catch(() => { bundleError = 'dictionary-reload-failed'; });
      }, 200);
    });
    watcher.on('error', () => {
      if (bundleWatcher === watcher) {
        bundleWatcher = null;
        bundleWatcherActive = false;
      }
      try { watcher.close(); } catch {}
    });
    bundleWatcher = watcher;
    bundleWatcherActive = true;
    lastBundleStatAt = Date.now();
  } catch {
    bundleWatcherActive = false;
  }
}

function stopBundleWatcher() {
  clearTimeout(bundleWatchTimer);
  bundleWatchTimer = null;
  bundleWatcherActive = false;
  if (!bundleWatcher) return;
  const watcher = bundleWatcher;
  bundleWatcher = null;
  try { watcher.close(); } catch {}
}

function tick({ periodic = false } = {}) {
  if (tickPromise) return tickPromise;
  if (stopping) return Promise.resolve();
  tickPromise = (async () => {
    try {
      if (!bundleWatcherActive || Date.now() - lastBundleStatAt >= bundleStatFallbackMs) {
        await checkBundleFiles();
      }
    } catch { bundleError = 'dictionary-reload-failed'; }
    const now = Date.now();
    const steadyState = Boolean(
      browserClient?.connected &&
      sessions.size > 0 &&
      rejectedTargets.size === 0 &&
      pendingChildTargets.size === 0,
    );
    const idleWatched = Boolean(
      portWatchers.length > 0 &&
      currentPort === null &&
      !appReachable &&
      sessions.size === 0 &&
      rejectedTargets.size === 0,
    );
    const shouldDiscover = !periodic || (steadyState
      ? now - lastDiscoverAt >= steadyDiscoverIntervalMs
      : idleWatched
        ? now - lastDiscoverAt >= idleDiscoverIntervalMs
        : true);
    const shouldRefreshBackend = !periodic || !steadyState || (now - lastBackendRefreshAt >= steadyBackendRefreshIntervalMs);
    const tasks = [];
    if (shouldRefreshBackend && backend?.refresh) {
      lastBackendRefreshAt = now;
      const hasDesktopWindow = appReachable || [...sessions.values()].some(session => session.kind === 'app' && session.client.connected);
      tasks.push(backend.refresh({ hasDesktopWindow }));
    }
    if (shouldDiscover) {
      tasks.push(discover());
    }
    if (tasks.length) await Promise.all(tasks);
  })().finally(() => { tickPromise = null; });
  return tickPromise;
}

function startPortWatchers() {
  if (typeof watch !== 'function' || portWatchers.length || stopping) return;
  for (const directory of antigravityDataDirectories) {
    try {
      const watcher = watch(directory, { persistent: false }, (_eventType, filename) => {
        if (stopping) return;
        if (filename && String(filename) !== 'DevToolsActivePort') return;
        scheduleDiscover(0);
      });
      watcher.on('error', () => {
        const index = portWatchers.indexOf(watcher);
        if (index !== -1) portWatchers.splice(index, 1);
        try { watcher.close(); } catch {}
      });
      portWatchers.push(watcher);
    } catch { /* Directory may not exist yet; polling remains fallback. */ }
  }
}

function stopPortWatchers() {
  for (const watcher of portWatchers.splice(0)) {
    try { watcher.close(); } catch {}
  }
}

function stop() {
  if (shutdownPromise) return shutdownPromise;
  stopping = true;
  if (!backend) rejectBackendInit(new Error('汉化助手正在停止'));
  shutdownDeadline = Date.now() + shutdownTimeoutMs;
  clearInterval(interval);
  stopBundleWatcher();
  stopPortWatchers();
  // Reject pending installation work without closing its socket; cleanup needs it.
  for (const client of discoveryClients) {
    client.cancelPending({ preserveMethods: shutdownPreservedMethods });
  }
  shutdownPromise = (async () => {
    const activeSessions = new Set([...sessions.values(), ...browserChildren]);
    await Promise.all([
      discoverySettled,
      ...[...activeSessions].map((session) => disconnect(session, true)),
      backend?.dispose(),
    ]);
    if (browserClient?.connected && browserAutoAttachEnabled) {
      const timeoutMs = Math.max(0, shutdownDeadline - Date.now());
      if (timeoutMs !== 0) {
        await browserClient.call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, timeoutMs).catch(() => {});
      }
    }
    closeBrowserClient();
    sessions.clear();
    pendingChildTargets.clear();
    await saveStatus(true).catch(() => {});
    await unlink(pidPath).catch(() => {});
    // Node owns removal of a bound Unix socket when this server closes.
    if (server) server.close();
    process.exitCode = 0;
  })();
  return shutdownPromise;
}

async function collect() {
  const windows = [];
  for (const session of sessions.values()) {
    if (session.kind !== 'app') continue;
    try {
      const unknown = await evaluate(session.client, `(() => { if (!(${knownApp})) return []; return globalThis.${helperKey}?.collectUnknown?.() ?? []; })()`);
      // Renderer owns the UI-only selection: no DOM scan or conversation capture here.
      windows.push({ unknown });
    } catch { windows.push({ error: 'window-unavailable' }); }
  }
  return { windows };
}

async function startServer() {
  server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      let result;
      if (req.method === 'GET' && req.url === '/status') result = snapshot();
      else if (req.method === 'POST' && req.url === '/reload') result = await reload();
      else if (req.method === 'POST' && req.url === '/collect') result = await collect();
      else if (req.method === 'POST' && req.url === '/launch') {
        const mgr = backend ?? await backendInit;
        await mgr.ready;
        result = await mgr.launch();
      }
      else if (req.method === 'POST' && req.url === '/stop') {
        await stop();
        res.end(JSON.stringify(snapshot()));
        return;
      } else {
        res.statusCode = 404;
        result = { error: 'unknown-command' };
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: req.url === '/launch' ? error.message : 'command-failed' }));
    }
  });
  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
  });
  try { await listen(); }
  catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    try {
      const existing = await ipc('status');
      process.stdout.write(`${JSON.stringify(existing, null, 2)}\n`);
      return false;
    } catch (probeError) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(probeError.code)) throw probeError;
      await unlink(socketPath).catch(() => {});
      await listen();
    }
  }
  await chmod(socketPath, 0o600);
  return true;
}

async function main() {
  const command = process.argv[2];
  if (command) {
    const commands = { '--status': 'status', '--stop': 'stop', '--collect': 'collect', '--reload': 'reload', '--launch':'launch' };
    if (!commands[command]) {
      process.stderr.write('用法：node runner.mjs [--status | --stop | --collect | --reload | --launch]\n');
      process.exitCode = 2;
      return;
    }
    try { process.stdout.write(`${JSON.stringify(await ipc(commands[command], command === '--launch' ? 90000 : 15000), null, 2)}\n`); }
    catch (error) {
      if (command === '--launch') { process.stderr.write(`${error.message || '无法启动 Antigravity'}\n`); process.exitCode = 1; }
      else if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) process.stdout.write(`${JSON.stringify({ running: false, status: 'stopped', state: 'stopped', translatedWindows: 0, connectedWindows: 0 }, null, 2)}\n`);
      else { process.stderr.write('汉化助手命令执行失败。\n'); process.exitCode = 1; }
    }
    return;
  }
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  bundle = await loadBundle();
  if (!(await startServer())) return;
  try {
    backend = createBackendManager({stateDir, runtimeDir, contextOverridesEnabled:CONTEXT_OVERRIDES_ENABLED,
      nativeUiDictionary:bundle.nativeUiDictionary,
      onChange:() => { void publishBackendStatus(); }});
    resolveBackendInit(backend);
  } catch (error) {
    rejectBackendInit(error);
    throw error;
  }
  await backend.ready;
  await writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });
  process.once('SIGTERM', () => stop().catch(() => { process.exitCode = 1; }));
  process.once('SIGINT', () => stop().catch(() => { process.exitCode = 1; }));
  await discover();
  if (stopping) return;
  startBundleWatcher();
  startPortWatchers();
  interval = setInterval(() => tick({ periodic: true }).catch(() => { lastError = 'helper-refresh-failed'; }), 2000);
  process.stdout.write('Antigravity 汉化助手已启动。\n');
}

main().catch(async () => {
  process.stderr.write('汉化助手启动失败，请检查 renderer.js、translations.json 和本机 Node.js。\n');
  if (server?.listening) await stop();
  process.exitCode = 1;
});
