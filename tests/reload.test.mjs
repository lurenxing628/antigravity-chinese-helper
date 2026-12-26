import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

const runnerUrl = new URL('../runtime/runner.mjs', import.meta.url);
const runnerSource = readFileSync(runnerUrl, 'utf8')
  .replace(/^#!.*\n/, '')
  .replace(/^import .*;\n/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(runnerUrl.href))
  .split('\nmain().catch(')[0];

function page(protocol = 'https:') {
  const context = vm.createContext({
    location: { protocol, hostname: '127.0.0.1' },
    electronNative: { getZoomLevel() {} }, nativeStorage: { getItems() {} },
    installs: 0, uninstalls: 0,
  });
  vm.runInContext('globalThis.top = globalThis', context);
  return context;
}

async function fixture(preparePage, protocol = 'https:') {
  const files = {
    source: `(dictionary, options) => {
      const VERSION = 'fixture-1';
      installs++;
      return { version: VERSION, dictionary, contextOverridesEnabled:options.contextOverridesEnabled, history: new Map([[1, 'cached']]),
        fallbackTitles:options.fallbackTitles,
        setFallbackTitles(enabled) { this.fallbackTitles = enabled; },
        refresh(next) { this.dictionary = next; },
        uninstall() { uninstalls++; }
      };
    }`,
    dictionary: '{"strings":{"Hello":"你好"}}', sourceMtime: 1, dictionaryMtime: 1,
  };
  const current = page(protocol), scripts = new Map();
  preparePage?.(current);
  let scriptId = 0;
  const client = {
    connected: true,
    async call(method, params) {
      if (method === 'Runtime.evaluate') return { result: { value: vm.runInContext(params.expression, current) } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const identifier = String(++scriptId);
        scripts.set(identifier, params.source);
        return { identifier };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        assert.equal(scripts.delete(params.identifier), true);
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED:false,
    URL, dirname, join, fileURLToPath, homedir: () => '/mock-home',
    process: { env: {}, pid: 123 },
    readFile: async path => path.endsWith('renderer.js') ? files.source : files.dictionary,
    stat: async path => ({ mtimeMs: path.endsWith('renderer.js') ? files.sourceMtime : files.dictionaryMtime }),
    writeFile: async () => {},
  });
  const runner = vm.runInContext(runnerSource + `\n({
    reload, sessions, install, targetKind,
    changeBackend(nativeChineseTitles) {
      backend = {getStatus:() => ({nativeChineseTitles})};
      return publishBackendStatus();
    },
    async initialize() { bundle = await loadBundle(); }
  })`, context);
  await runner.initialize();
  const session = { client, kind:'app', scriptId: null, operation: Promise.resolve(), closing: false };
  runner.sessions.set('window', session);
  await runner.install(session);
  return { files, current, scripts, session, reload: runner.reload, ensure: () => runner.install(session),
    targetKind: runner.targetKind, changeBackend:runner.changeBackend };
}

test('当前主窗口和下次导航都按实际后端选择标题模式', async () => {
  const f = await fixture();
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.fallbackTitles, false, '后端尚未确认');
  for (const native of [false, null, false, true]) {
    await f.changeBackend(native);
    assert.strictEqual(f.current.__antigravityChineseHelper, helper);
    assert.equal(helper.fallbackTitles, native === false);
    assert.equal(f.scripts.size, 1);
    const nextPage = page();
    vm.runInContext([...f.scripts.values()][0], nextPage);
    assert.equal(nextPage.__antigravityChineseHelper.fallbackTitles, native === false);
  }
  assert.equal(f.current.installs, 1);
});

test('disabled startup replaces a leftover legacy helper and removes its send hook', async () => {
  let restored = false, bridgeDisposed = false;
  const send = request => request;
  const client = { sendUserCascadeMessage: request => send({...request, maxTokens:900000}) };
  const f = await fixture(current => {
    current.__antigravityChineseHelper = {version:'legacy', contextOverridesEnabled:false, uninstall() {
      restored = true; client.sendUserCascadeMessage = send;
    }};
    current.__antigravitySubagentContext = {dispose() {
      bridgeDisposed = true; delete current.__antigravitySubagentContext;
    }};
  });
  assert.equal(restored, true);
  assert.equal(bridgeDisposed, true);
  assert.strictEqual(client.sendUserCascadeMessage, send);
  assert.deepEqual(client.sendUserCascadeMessage({message:'native'}), {message:'native'});
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.contextOverridesEnabled, false);
  await f.ensure();
  assert.strictEqual(f.current.__antigravityChineseHelper, helper, 'matching policy keeps the current helper');
  assert.equal(f.current.installs, 1);
});

test('dictionary reload preserves the live helper and updates the next-document script', async () => {
  const f = await fixture();
  const helper = f.current.__antigravityChineseHelper;
  assert.equal(helper.contextOverridesEnabled, false);
  assert.equal(f.current.__antigravitySubagentContext, undefined, 'disabled customization installs no writable bridge');
  const history = helper.history;
  f.files.dictionary = '{"strings":{"Hello":"您好"}}';
  f.files.dictionaryMtime++;
  await f.reload();

  assert.strictEqual(f.current.__antigravityChineseHelper, helper);
  assert.strictEqual(helper.history, history);
  assert.equal(history.get(1), 'cached');
  assert.equal(helper.dictionary.strings.Hello, '您好');
  assert.equal(f.current.installs, 1);
  assert.equal(f.current.uninstalls, 0);
  assert.equal(f.scripts.size, 1);

  const navigated = page();
  vm.runInContext([...f.scripts.values()][0], navigated);
  assert.equal(navigated.__antigravityChineseHelper.dictionary.strings.Hello, '您好');
});

test('renderer source changes replace the helper and manual dictionary reload stays lightweight', async () => {
  const f = await fixture();
  const previous = f.current.__antigravityChineseHelper;
  f.files.source = f.files.source.replace('fixture-1', 'fixture-2');
  f.files.sourceMtime++;
  await f.reload();
  const replacement = f.current.__antigravityChineseHelper;
  assert.notStrictEqual(replacement, previous);
  assert.equal(replacement.version, 'fixture-2');
  assert.equal(f.current.installs, 2);
  assert.equal(f.current.uninstalls, 1);
  await f.reload();
  assert.strictEqual(f.current.__antigravityChineseHelper, replacement);
  assert.equal(f.current.uninstalls, 1);
  assert.equal(f.scripts.size, 1);
});

test('an invalid dictionary leaves both the current helper and navigation script intact', async () => {
  const f = await fixture();
  const previous = f.current.__antigravityChineseHelper;
  const script = [...f.scripts.entries()][0];
  f.files.dictionary = '{"strings":';
  f.files.dictionaryMtime++;
  await assert.rejects(f.reload(), { name: 'SyntaxError' });
  assert.strictEqual(f.current.__antigravityChineseHelper, previous);
  assert.deepEqual([...f.scripts.entries()], [script]);
  assert.equal(f.current.uninstalls, 0);
});

test('supports Antigravity 2.40+ HTTP loopback app targets and navigation scripts', async () => {
  const f = await fixture(undefined, 'http:');
  assert.equal(f.targetKind({ type: 'page', url: 'http://127.0.0.1:63962/c/test' }), 'app');
  assert.equal(f.targetKind({ type: 'page', url: 'https://127.0.0.1:63962/c/test' }), 'app');
  assert.equal(f.targetKind({ type: 'page', url: 'http://example.com/' }), null);
  assert.equal(f.current.installs, 1);
  assert.equal(f.current.__antigravityChineseHelper.version, 'fixture-1');
  const nextPage = page('http:');
  vm.runInContext([...f.scripts.values()][0], nextPage);
  assert.equal(nextPage.__antigravityChineseHelper.version, 'fixture-1');
});

test('main dictionary prunes unused desktop-native, aux-ui and cli-* keys while keeping retained keys', async () => {
  const fullDict = {
    version: '1',
    strings: {
      'Hello': '你好',
      'i18n:Working': '处理中',
      'swarm-ui:Board': '留言板',
      'swarm-ui:tool-models': '协作群模型',
      'swarm-ui:Looking for this conversation\'s swarm…': '正在查找协作群…',
      'swarm-ui:Filters (active)': '筛选（已启用）',
      'cli-ui:\n\n*No log output recorded yet.*': '\n\n*暂无日志输出。*',
      'cli-ui:Exit the CLI': '退出命令行',
      'cli-command:help': '帮助',
      'desktop-native:menu:Quit': '退出',
      'aux-ui:Allow again': '重新允许',
      'marketplace:plugin-desc': '插件市场描述',
    },
  };
  const evalCalls = [];
  const current = page();
  const scripts = new Map();
  let scriptId = 0;
  const client = {
    connected: true,
    async call(method, params) {
      if (method === 'Runtime.evaluate') {
        evalCalls.push(params.expression);
        return { result: { value: vm.runInContext(params.expression, current) } };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const identifier = String(++scriptId);
        scripts.set(identifier, params.source);
        return { identifier };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        assert.equal(scripts.delete(params.identifier), true);
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
  const files = {
    source: `(dictionary, options) => {
      const VERSION = 'fixture-1';
      installs++;
      return { version: VERSION, dictionary, contextOverridesEnabled: options.contextOverridesEnabled,
        fallbackTitles: options.fallbackTitles,
        setFallbackTitles(enabled) { this.fallbackTitles = enabled; },
        refresh(next) { this.dictionary = next; },
        uninstall() { uninstalls++; }
      };
    }`,
    dictionary: JSON.stringify(fullDict),
    sourceMtime: 1,
    dictionaryMtime: 1,
  };
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED: false,
    URL, dirname, join, fileURLToPath, homedir: () => '/mock-home',
    process: { env: {}, pid: 123 },
    readFile: async path => path.endsWith('renderer.js') ? files.source : files.dictionary,
    stat: async path => ({ mtimeMs: path.endsWith('renderer.js') ? files.sourceMtime : files.dictionaryMtime }),
    writeFile: async () => {},
  });
  const runner = vm.runInContext(runnerSource + `\n({
    reload, sessions, install,
    changeBackend(nativeChineseTitles) {
      backend = { getStatus: () => ({ nativeChineseTitles }) };
      return publishBackendStatus();
    },
    async initialize() { bundle = await loadBundle(); return bundle; }
  })`, context);
  const loaded = await runner.initialize();
  const mainKeys = Object.keys(loaded.dictionary.strings);
  const swarmKeys = Object.keys(loaded.swarm.dictionary.strings);
  assert.ok(mainKeys.includes('Hello'));
  assert.ok(mainKeys.includes('i18n:Working'));
  assert.ok(mainKeys.includes('swarm-ui:Board'));
  assert.ok(mainKeys.includes('swarm-ui:tool-models'));
  assert.equal(mainKeys.includes('swarm-ui:Looking for this conversation\'s swarm…'), false, 'sidecar-only swarm-ui keys must be pruned from main dictionary');
  assert.equal(mainKeys.includes('swarm-ui:Filters (active)'), false);
  assert.ok(swarmKeys.includes('swarm-ui:Looking for this conversation\'s swarm…'), 'sidecar swarm dictionary keeps all swarm-ui keys');
  assert.ok(swarmKeys.includes('swarm-ui:Filters (active)'));
  assert.ok(mainKeys.includes('cli-ui:\n\n*No log output recorded yet.*'));
  assert.equal(mainKeys.includes('cli-ui:Exit the CLI'), false);
  assert.equal(mainKeys.includes('cli-command:help'), false);
  assert.equal(mainKeys.includes('desktop-native:menu:Quit'), false);
  assert.equal(mainKeys.includes('aux-ui:Allow again'), false);
  assert.equal(mainKeys.includes('marketplace:plugin-desc'), false, 'marketplace keys must be pruned from main dictionary');
  assert.deepEqual(JSON.parse(JSON.stringify(loaded.marketplaceDictionary)), { 'marketplace:plugin-desc': '插件市场描述' });
  assert.equal(loaded.marketplaceJson, JSON.stringify({ 'marketplace:plugin-desc': '插件市场描述' }));
  assert.equal(typeof loaded.dictionaryJson, 'string');

  const session = { client, kind: 'app', scriptId: null, operation: Promise.resolve(), closing: false };
  runner.sessions.set('window', session);
  await runner.install(session);

  // ensure short-circuits without re-evaluating full expression.
  evalCalls.length = 0;
  await runner.install(session, 'ensure');
  assert.equal(evalCalls.length, 1, 'app ensure short-circuit only checks helper info');
  assert.equal(evalCalls[0].includes('installBackendBridge'), false);

  // titles fast-path updates setFallbackTitles without re-evaluating full expression.
  evalCalls.length = 0;
  await runner.changeBackend(false);
  assert.equal(current.__antigravityChineseHelper.fallbackTitles, true);
  assert.equal(evalCalls.some(expr => expr.includes('setFallbackTitles(true)')), true);
  assert.equal(evalCalls.some(expr => expr.includes('installBackendBridge')), false, 'titles mode must not re-run full expression');

  // refresh fast-path calls helper.refresh() and skips full expression.
  files.dictionary = JSON.stringify({ ...fullDict, strings: { ...fullDict.strings, Hello: '您好' } });
  files.dictionaryMtime++;
  evalCalls.length = 0;
  await runner.reload();
  assert.equal(current.__antigravityChineseHelper.dictionary.strings.Hello, '您好');
  assert.equal(evalCalls.some(expr => expr.includes('.refresh(')), true);
  assert.equal(evalCalls.some(expr => expr.includes('installBackendBridge')), false, 'refresh mode must not re-run full expression');
  assert.equal(evalCalls.some(expr => expr.includes('.mergeStrings?.(')), false, 'reload must not push marketplace strings when session has not loaded marketplace');
});

test('reload syncs updated marketplace dictionary only to app sessions with marketplaceLoaded', async () => {
  const fullDict = {
    version: '1',
    strings: {
      Hello: '你好',
      'marketplace:item-a': '插件甲',
    },
  };
  const mergedPayloads = [];
  const evalCalls = [];
  const current = page();
  const scripts = new Map();
  let scriptId = 0;
  const client = {
    connected: true,
    async call(method, params) {
      if (method === 'Runtime.evaluate') {
        evalCalls.push(params.expression);
        return { result: { value: vm.runInContext(params.expression, current) } };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        const identifier = String(++scriptId);
        scripts.set(identifier, params.source);
        return { identifier };
      }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
        assert.equal(scripts.delete(params.identifier), true);
        return {};
      }
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
  const files = {
    source: `(dictionary, options) => {
      const VERSION = 'fixture-1';
      installs++;
      return {
        version: VERSION,
        dictionary,
        merged: null,
        contextOverridesEnabled: options.contextOverridesEnabled,
        fallbackTitles: options.fallbackTitles,
        setFallbackTitles(enabled) { this.fallbackTitles = enabled; },
        refresh(next) { this.dictionary = next; this.merged = null; },
        mergeStrings(extra) { this.merged = extra; recordMerge(extra); },
        uninstall() { uninstalls++; }
      };
    }`,
    dictionary: JSON.stringify(fullDict),
    sourceMtime: 1,
    dictionaryMtime: 1,
  };
  current.recordMerge = extra => mergedPayloads.push(extra);
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED: false,
    URL, dirname, join, fileURLToPath, homedir: () => '/mock-home',
    process: { env: {}, pid: 123 },
    readFile: async path => path.endsWith('renderer.js') ? files.source : files.dictionary,
    stat: async path => ({ mtimeMs: path.endsWith('renderer.js') ? files.sourceMtime : files.dictionaryMtime }),
    writeFile: async () => {},
  });
  const runner = vm.runInContext(runnerSource + `\n({
    reload, sessions, install,
    async initialize() { bundle = await loadBundle(); return bundle; }
  })`, context);
  const loaded = await runner.initialize();
  assert.equal(loaded.dictionary.strings['marketplace:item-a'], undefined);
  assert.equal(loaded.marketplaceJson, JSON.stringify({ 'marketplace:item-a': '插件甲' }));

  const session = { client, kind: 'app', scriptId: null, operation: Promise.resolve(), closing: false, marketplaceLoaded: true };
  runner.sessions.set('window', session);
  await runner.install(session);

  // Dictionary reload (refresh mode) atomically refreshes + merges updated marketplace strings in ONE Runtime.evaluate.
  files.dictionary = JSON.stringify({
    version: '1',
    strings: { Hello: '您好', 'marketplace:item-a': '插件甲（新版）' },
  });
  files.dictionaryMtime++;
  evalCalls.length = 0;
  await runner.reload();
  assert.equal(current.__antigravityChineseHelper.dictionary.strings.Hello, '您好');
  assert.equal(current.__antigravityChineseHelper.dictionary.strings['marketplace:item-a'], undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(current.__antigravityChineseHelper.merged)), { 'marketplace:item-a': '插件甲（新版）' });
  assert.equal(mergedPayloads.length, 1);
  const atomicRefreshEvals = evalCalls.filter(expr => expr.includes('.refresh(') && expr.includes('.mergeStrings?.('));
  assert.equal(atomicRefreshEvals.length, 1, 'refresh mode must combine helper.refresh and helper.mergeStrings in a single Runtime.evaluate');
  assert.equal(evalCalls.filter(expr => expr.includes('.mergeStrings?.(')).length, 1, 'must not issue a second separate mergeStrings evaluate');

  // Renderer source reload (replace mode) also atomically installs + re-pushes marketplace strings in ONE Runtime.evaluate.
  files.source = files.source.replace('fixture-1', 'fixture-2');
  files.sourceMtime++;
  evalCalls.length = 0;
  await runner.reload();
  assert.equal(current.__antigravityChineseHelper.version, 'fixture-2');
  assert.deepEqual(JSON.parse(JSON.stringify(current.__antigravityChineseHelper.merged)), { 'marketplace:item-a': '插件甲（新版）' });
  assert.equal(mergedPayloads.length, 2);
  assert.equal(evalCalls.filter(expr => expr.includes('fixture-2') && expr.includes('.mergeStrings?.(')).length, 1,
    'replace mode must install and mergeStrings in a single Runtime.evaluate');

  // When dictionary has no marketplace keys, marketplaceJson is null and mergeStrings is not called.
  files.dictionary = JSON.stringify({ version: '1', strings: { Hello: '你好呀' } });
  files.dictionaryMtime++;
  const reloadedBundle = await runner.reload();
  assert.ok(reloadedBundle);
  assert.equal(mergedPayloads.length, 2);
});

test('runner prefers fresh renderer.min.js and translations.desktop.json and seamlessly falls back when stale, missing, mismatched, or invalid', async () => {
  const mkRenderer = (version, tag) => `(function(dictionary, options) {
    const VERSION = '${version}';
    installs++;
    return {
      version: VERSION,
      sourceTag: '${tag}',
      dictionary,
      contextOverridesEnabled: options.contextOverridesEnabled,
      fallbackTitles: options.fallbackTitles,
      setFallbackTitles(enabled) { this.fallbackTitles = enabled; },
      refresh(next) { this.dictionary = next; },
      uninstall() { uninstalls++; }
    };
  })`;
  const files = {
    'renderer.js': mkRenderer('0.3.61', 'full'),
    'renderer.min.js': mkRenderer('0.3.61', 'minified').replace(/\s+/g, ' '),
    'swarm-renderer.js': '(() => null)',
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({ strings: { Hello: '完整词库你好', 'cli-ui:Exit': '退出' } }),
    'translations.desktop.json': JSON.stringify({ strings: { Hello: '桌面切片你好' } }),
  };
  const mtimes = {
    'renderer.js': 10,
    'renderer.min.js': 10,
    'swarm-renderer.js': 10,
    'auxiliary-renderer.js': 10,
    'translations.json': 10,
    'translations.desktop.json': 10,
  };
  const reads = [];
  const basename = p => String(p).split('/').at(-1);
  const current = page();
  let scriptId = 0;
  const client = {
    connected: true,
    async call(method, params) {
      if (method === 'Runtime.evaluate') return { result: { value: vm.runInContext(params.expression, current) } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: String(++scriptId) };
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    },
  };
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED: false,
    URL, dirname, join, fileURLToPath, homedir: () => '/mock-home',
    process: { env: {}, pid: 123 },
    readFile: async p => {
      const name = basename(p);
      reads.push(name);
      if (!(name in files) || files[name] === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[name];
    },
    stat: async p => {
      const name = basename(p);
      if (!(name in mtimes) || mtimes[name] === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { mtimeMs: mtimes[name] };
    },
    writeFile: async () => {},
  });
  const runner = vm.runInContext(runnerSource + `\n({
    loadBundle, reload, checkBundleFiles, sessions, install, watchedBundleFiles,
    getBundle: () => bundle,
    setBundle: next => { bundle = next; },
  })`, context);

  // Watched files include both source and optimized artifacts
  assert.equal(runner.watchedBundleFiles.has('renderer.js'), true);
  assert.equal(runner.watchedBundleFiles.has('renderer.min.js'), true);
  assert.equal(runner.watchedBundleFiles.has('translations.json'), true);
  assert.equal(runner.watchedBundleFiles.has('translations.desktop.json'), true);

  // 1. Fresh min + desktop dict: prefers renderer.min.js and skips reading full translations.json
  const b1 = await runner.loadBundle();
  runner.setBundle(b1);
  assert.equal(b1.usingMinifiedSource, true);
  assert.equal(b1.usingDesktopDictionary, true);
  assert.equal(b1.dictionary.strings.Hello, '桌面切片你好');
  assert.equal(reads.includes('translations.json'), false, 'must not read translations.json when translations.desktop.json is fresh');
  const session = { client, kind: 'app', scriptId: null, operation: Promise.resolve(), closing: false };
  runner.sessions.set('window', session);
  await runner.install(session);
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'minified');

  // 2. Stale renderer.min.js (older than renderer.js) & stale translations.desktop.json -> falls back seamlessly
  reads.length = 0;
  mtimes['renderer.js'] = 20;
  mtimes['translations.json'] = 20;
  await runner.checkBundleFiles();
  const b2 = runner.getBundle();
  assert.equal(b2.usingMinifiedSource, false, 'stale renderer.min.js falls back to renderer.js');
  assert.equal(b2.usingDesktopDictionary, false, 'stale translations.desktop.json falls back to translations.json');
  assert.equal(b2.dictionary.strings.Hello, '完整词库你好');
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'full');

  // 3. Version mismatch in fresh renderer.min.js -> falls back to renderer.js
  files['renderer.min.js'] = mkRenderer('0.3.60', 'wrong-ver');
  mtimes['renderer.min.js'] = 25;
  const b3 = await runner.loadBundle();
  assert.equal(b3.usingMinifiedSource, false, 'version-mismatched renderer.min.js falls back to renderer.js');

  // 4. Corrupt renderer.min.js and corrupt translations.desktop.json -> falls back cleanly
  files['renderer.min.js'] = 'const VERSION = "0.3.61"; (((broken';
  mtimes['renderer.min.js'] = 30;
  files['translations.desktop.json'] = '{"strings":';
  mtimes['translations.desktop.json'] = 30;
  const b4 = await runner.loadBundle();
  assert.equal(b4.usingMinifiedSource, false);
  assert.equal(b4.usingDesktopDictionary, false);
  assert.equal(b4.dictionary.strings.Hello, '完整词库你好');

  // 5. Missing renderer.min.js and missing translations.desktop.json -> falls back cleanly
  files['renderer.min.js'] = null; mtimes['renderer.min.js'] = null;
  files['translations.desktop.json'] = null; mtimes['translations.desktop.json'] = null;
  const b5 = await runner.loadBundle();
  assert.equal(b5.usingMinifiedSource, false);
  assert.equal(b5.usingDesktopDictionary, false);
  assert.equal(b5.dictionary.strings.Hello, '完整词库你好');

  // 6. Rebuilding fresh renderer.min.js and translations.desktop.json -> checkBundleFiles picks them back up
  runner.setBundle(b5);
  files['renderer.min.js'] = mkRenderer('0.3.61', 'minified-rebuilt').replace(/\s+/g, ' ');
  mtimes['renderer.min.js'] = 40;
  files['translations.desktop.json'] = JSON.stringify({ strings: { Hello: '桌面切片新版' } });
  mtimes['translations.desktop.json'] = 40;
  await runner.checkBundleFiles();
  const b6 = runner.getBundle();
  assert.equal(b6.usingMinifiedSource, true);
  assert.equal(b6.usingDesktopDictionary, true);
  assert.equal(b6.dictionary.strings.Hello, '桌面切片新版');
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'minified-rebuilt');

  // 7. P1 #4: Same-mtime fallback (renderer.min.js and renderer.js share exact mtimeMs T)
  // Removing renderer.min.js must trigger replace (not refresh) so the live helper switches to renderer.js!
  mtimes['renderer.js'] = 50;
  mtimes['renderer.min.js'] = 50;
  files['renderer.js'] = mkRenderer('0.3.61', 'raw-same-mtime');
  files['renderer.min.js'] = mkRenderer('0.3.61', 'min-same-mtime').replace(/\s+/g, ' ');
  await runner.checkBundleFiles();
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'min-same-mtime');
  const installsBeforeFallback = current.installs;

  // Delete renderer.min.js while renderer.js stays at the EXACT same mtimeMs = 50
  files['renderer.min.js'] = null;
  mtimes['renderer.min.js'] = null;
  await runner.checkBundleFiles();
  assert.equal(runner.getBundle().usingMinifiedSource, false);
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'raw-same-mtime',
    'same-mtime fallback from renderer.min.js to renderer.js must run replace, not refresh');
  assert.equal(current.installs, installsBeforeFallback + 1);

  // Re-add renderer.min.js at the EXACT same mtimeMs = 50 -> must also switch back via replace!
  files['renderer.min.js'] = mkRenderer('0.3.61', 'min-restored-same-mtime').replace(/\s+/g, ' ');
  mtimes['renderer.min.js'] = 50;
  await runner.checkBundleFiles();
  assert.equal(runner.getBundle().usingMinifiedSource, true);
  assert.equal(current.__antigravityChineseHelper.sourceTag, 'min-restored-same-mtime');
  assert.equal(current.installs, installsBeforeFallback + 2);
});
