import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import { CdpClient } from '../runtime/cdp.mjs';

const runnerUrl = new URL('../runtime/runner.mjs', import.meta.url);
// Run the real runner functions without invoking main or opening a local socket.
const runnerSource = readFileSync(runnerUrl, 'utf8')
  .replace(/^#!.*\n/, '')
  .replace(/^import .*;\n/gm, '')
  .replaceAll('import.meta.url', JSON.stringify(runnerUrl.href))
  .split('\nmain().catch(')[0];

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

class FakeSocket extends EventTarget {
  readyState = WebSocket.OPEN;
  sent = [];

  send(data) { this.sent.push(JSON.parse(data)); }
  reply(id, result = {}) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
  }
  close() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }
}

function runner(connect = () => { throw new Error('Unexpected connection'); }, overrides = {}) {
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED:true,
    CdpClient: { connect }, dirname, join, fileURLToPath,
    homedir: () => '/mock-home',
    antigravityDataDirectories: ['Antigravity', 'antigravity'].map(name =>
      join('/mock-home', 'Library/Application Support', name)),
    process: { env: { ANTIGRAVITY_HELPER_SHUTDOWN_TIMEOUT_MS: '9000' }, pid: 123, exitCode: null },
    readFile: async () => '9222\n',
    writeFile: async () => {}, unlink: async () => {},
    fetch: async () => ({ ok: true, json: async () => [{
      id: 'new-window', type: 'page', url: 'https://127.0.0.1/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/new-window',
    }] }),
    URL, AbortSignal, setTimeout, clearTimeout, clearInterval,
    ...overrides,
  });
  vm.runInContext(runnerSource + `\n globalThis.runnerTest = {
    sessions, stop, discover, disconnect, install, reload, loadBundle, snapshot, eligibleTarget, tick, publishBackendStatus,
    installBackendBridge, handleBackendRequest, handleMarketplaceRequest,
    setDiscoverySettled(value) { discoverySettled = value; },
    setBundle(value) { bundle = value; },
    setBackend(value) { backend = value; },
  };`, context, { filename: 'runtime/runner.mjs' });
  return context.runnerTest;
}

test('stop cancels ordinary work and sends cleanup before discovery or script removal completes', async () => {
  const socket = new FakeSocket();
  const client = new CdpClient(socket);
  const operation = client.call('Runtime.evaluate', { expression: 'ordinary-work' });
  const cancelled = assert.rejects(operation, /CDP request cancelled/);
  const session = { client, operation, scriptId: 'installed-script', navigationTimer: null };
  const discovery = deferred();
  const helper = runner();
  helper.sessions.set('existing-window', session);
  helper.setDiscoverySettled(discovery.promise);
  // Discovery may already be disconnecting this session when shutdown starts.
  const disconnecting = helper.disconnect(session, true);

  const stopped = helper.stop();
  assert.strictEqual(helper.stop(), stopped, 'Repeated stop must share the cleanup promise');
  let finished = false;
  stopped.then(() => { finished = true; });

  try {
    await cancelled;
    await nextTurn();
    const uninstall = socket.sent.find((request) => request.params.expression?.includes('.uninstall?.()'));
    const remove = socket.sent.find((request) => request.method === 'Page.removeScriptToEvaluateOnNewDocument');
    assert.ok(uninstall, 'Uninstall must be sent without waiting for discovery to settle');
    assert.ok(remove, 'Script removal must be sent alongside uninstall');
    assert.equal(finished, false);
    assert.strictEqual(helper.disconnect(session, true), disconnecting);

    // The cancelled request ID must stay retired while cleanup requests are active.
    socket.reply(socket.sent[0].id, { result: { value: 'late ordinary response' } });
    socket.reply(uninstall.id, { result: { value: true } });
    discovery.resolve();
    await nextTurn();
    assert.equal(finished, false, 'A late response must not resolve the pending script removal');

    socket.reply(remove.id);
    await stopped;
    assert.equal(socket.readyState, WebSocket.CLOSED);
  } finally {
    discovery.resolve();
    client.close();
    await stopped;
  }
});

test('Swarm frames use their own renderer lifecycle without receiving the main App settings bridge', async () => {
  const source = `(function installSwarm(dictionary) {
    globalThis.starts = (globalThis.starts ?? 0) + 1;
    globalThis.display = dictionary.strings.Board;
    return {version:'sidecar-v1',refresh(next) { globalThis.display = next.strings.Board; },
      uninstall() { globalThis.restores = (globalThis.restores ?? 0) + 1; globalThis.display = 'Board'; }};
  })`;
  const files = { 'renderer.js':'(function() { throw new Error("Main App renderer must not run in Swarm"); })',
    'swarm-renderer.js':source, 'auxiliary-renderer.js':'(() => null)', 'translations.json':JSON.stringify({strings:{Board:'看板'}}) };
  const mtimes = {'renderer.js':1,'swarm-renderer.js':2,'translations.json':3};
  const target = { id:'swarm', type:'iframe', url:'plugin://swarm--swarm_board-5000/?token=fixture',
    webSocketDebuggerUrl:'ws://127.0.0.1:9222/devtools/page/swarm' };
  let loaded = false;
  const page = vm.createContext({location:{protocol:'plugin:',hostname:'swarm--swarm_board-5000',pathname:'/'},
    top:{},sidecar:{},document:{readyState:'loading',querySelector:() => loaded ? {} : null}});
  const calls = [], handlers = new Map();
  let nextScript = 0;
  const client = {connected:true,
    async call(method,params) {
      calls.push({method,params});
      if (method === 'Runtime.evaluate') return {result:{value:vm.runInContext(params.expression,page)}};
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return {identifier:`script-${++nextScript}`};
      return {};
    },
    on(name,handler) { handlers.set(name,handler); },cancelPending() {},
    close() { this.connected=false;handlers.get('close')?.(); },
  };
  const basename = path => String(path).split('/').at(-1);
  const helper = runner(async () => client, {
    readFile:async path => files[basename(path)] ?? '9222\n',
    stat:async path => ({mtimeMs:mtimes[basename(path)]}),
    fetch:async () => ({ok:true,json:async () => [target]}),
  });
  assert.equal(helper.eligibleTarget(target,9222),true);
  for (const unrelated of [
    {...target,type:'page'},
    {...target,url:'plugin://other--swarm_board-5000/'},
    {...target,url:'plugin://swarm--swarm_board-5000/unrelated'},
    {...target,webSocketDebuggerUrl:'ws://outside.invalid:9222/devtools/page/swarm'},
  ]) assert.equal(helper.eligibleTarget(unrelated,9222),false);
  helper.setBundle(await helper.loadBundle());
  try {
    await helper.discover();
    const session = helper.sessions.get('swarm');
    assert.ok(session,'a loading Swarm frame keeps its DOM-ready installation');
    assert.equal(page.__antigravityChineseHelper,undefined);
    assert.equal(helper.snapshot().translatedSidecars,0);
    assert.equal(calls.some(call => call.method === 'Runtime.addBinding'),false);
    loaded=true;page.document.readyState='complete';
    handlers.get('Page.domContentEventFired')();
    await new Promise(resolve => setTimeout(resolve,120));
    const first = page.__antigravityChineseHelper;
    assert.equal(first.version,'sidecar-v1');assert.equal(page.display,'看板');
    assert.equal(page.__antigravitySubagentContext,undefined);
    assert.equal(helper.snapshot().connectedWindows,0);
    assert.equal(helper.snapshot().translatedSidecars,1);

    files['translations.json']=JSON.stringify({strings:{Board:'共享看板'}});mtimes['translations.json']++;
    await helper.reload();
    assert.equal(page.__antigravityChineseHelper,first,'a dictionary refresh retains the instance');
    assert.equal(page.display,'共享看板');assert.equal(page.starts,1);
    mtimes['renderer.js']++;
    await helper.reload();
    assert.equal(page.__antigravityChineseHelper,first,'a main renderer edit does not reinstall Swarm');
    files['swarm-renderer.js']=source.replace('sidecar-v1','sidecar-v2');mtimes['swarm-renderer.js']++;
    await helper.reload();
    assert.equal(page.__antigravityChineseHelper.version,'sidecar-v2');
    assert.equal(page.starts,2);assert.equal(page.restores,1);
    await helper.stop();
    assert.equal(page.__antigravityChineseHelper,undefined);
    assert.equal(page.display,'Board');assert.equal(page.restores,2);
    assert.ok(calls.some(call => call.method === 'Page.removeScriptToEvaluateOnNewDocument'));
  } finally { await helper.stop(); }
});

test('a connection completed after shutdown is closed without installing a renderer', async () => {
  const connection = deferred();
  const socket = new FakeSocket();
  const client = new CdpClient(socket);
  let connecting = false;
  const helper = runner(() => { connecting = true; return connection.promise; });
  const discovering = helper.discover();
  await nextTurn();
  assert.equal(connecting, true);

  const stopped = helper.stop();
  connection.resolve(client);
  await Promise.all([discovering, stopped]);
  assert.equal(socket.sent.length, 0, 'Shutdown must prevent identification and installation after connection');
  assert.equal(socket.readyState, WebSocket.CLOSED);
  assert.equal(helper.sessions.size, 0);
});

test('shutdown preserves a pending registration identifier and removes it without installing', async () => {
  const socket = new FakeSocket();
  const client = new CdpClient(socket);
  const helper = runner(async () => client);
  const expression = 'globalThis.mockRendererInstalled = true';
  helper.setBundle({ expression });
  const discovering = helper.discover();
  let stopped;

  try {
    // Let discovery identify the native window, bind settings, then enter installNow.
    for (const method of ['Runtime.evaluate', 'Runtime.addBinding', 'Page.enable', 'Runtime.evaluate']) {
      await nextTurn();
      const request = socket.sent.at(-1);
      assert.equal(request?.method, method);
      socket.reply(request.id, method === 'Runtime.evaluate' ? { result: { value: true } } : {});
    }
    await nextTurn();
    const registration = socket.sent.at(-1);
    assert.equal(registration.method, 'Page.addScriptToEvaluateOnNewDocument');

    const ordinary = client.call('Runtime.evaluate', { expression: 'ordinary-work' });
    const cancelled = assert.rejects(ordinary, /CDP request cancelled/);
    stopped = helper.stop();
    await cancelled;
    await nextTurn();
    assert.equal(client.connected, true, 'Registration must retain its connection until its response');
    assert.equal(socket.sent.some((request) => request.params.expression?.includes('.uninstall?.()')), false);

    socket.reply(registration.id, { identifier: 'late-registration-id' });
    await nextTurn();
    const uninstall = socket.sent.find((request) => request.params.expression?.includes('.uninstall?.()'));
    const remove = socket.sent.find((request) => request.method === 'Page.removeScriptToEvaluateOnNewDocument');
    assert.ok(uninstall, 'The registered window must still receive uninstall');
    assert.equal(remove?.params.identifier, 'late-registration-id', 'Cleanup must retain the late script ID');
    assert.equal(socket.sent.some((request) => request.params.expression === expression), false,
      'Shutdown must prevent renderer evaluation after registration completes');

    socket.reply(uninstall.id, { result: { value: true } });
    socket.reply(remove.id);
    await Promise.all([discovering, stopped]);
    assert.equal(socket.readyState, WebSocket.CLOSED);
  } finally {
    client.close();
    await Promise.allSettled([discovering, stopped]);
  }
});

test('页面不可达时仍检查后台，菜单状态不等待失联页面响应', async () => {
  for (const [readError, debugPortPresent] of [['ENOENT', false], ['EACCES', null], [null, true]]) {
    let status = {targetTokens:512000, active:true, error:null, message:''};
    const written = [];
    const helper = runner(undefined, {
      readFile:async () => {
        if (readError) throw Object.assign(new Error('读取页面调试端口失败'), {code:readError});
        return '9222\n';
      },
      fetch:async () => { throw new Error('页面调试连接已关闭'); },
      stat:async () => ({mtimeMs:1}),
      writeFile:async (_path, contents) => { written.push(JSON.parse(contents)); },
    });
    helper.setBundle({sourceMtime:1, swarm:{sourceMtime:1}, auxiliary:{sourceMtime:1}, dictionaryMtime:1});
    helper.setBackend({
      getStatus:() => status,
      async refresh() { status = {...status, active:false, message:'已保存，等待下次启动'}; },
    });
    await helper.tick();
    assert.equal(helper.snapshot().subagentContext.active, false);
    assert.equal(helper.snapshot().state, 'waiting-for-app');
    assert.equal(written.at(-1).debugPortPresent, debugPortPresent);
    assert.ok(Number.isFinite(Date.parse(written.at(-1).discoveredAt)));
    const response = deferred();
    helper.sessions.set('失联的旧窗口', {kind:'main', client:{connected:false, call:() => response.promise}});
    const publishing = helper.publishBackendStatus();
    await nextTurn();
    assert.equal(written.at(-1).subagentContext.active, false, '本机菜单状态不被页面消息阻塞');
    response.resolve({});
    await publishing;
  }
  let hasPort = true;
  const helper = runner(undefined, {readFile:async () => {
    if (hasPort) return '9222\n';
    throw Object.assign(new Error('端口已关闭'), {code:'ENOENT'});
  }});
  await helper.discover();
  assert.equal(helper.snapshot().lastError, 'window-connect-failed');
  hasPort = false;
  await helper.discover();
  assert.equal(helper.snapshot().status, 'waiting');
  assert.equal(helper.snapshot().debugPortPresent, false);
});

test('主设置通知只发送变更信号，manager重读后经同一bridge返回native状态', async () => {
  const helper = runner();
  const status = {targetTokens:null, active:false, nativeReady:true, mainOverrides:true, mainMessage:''};
  const operations = [];
  helper.setBackend({
    ready:Promise.resolve(),
    getStatus() { operations.push('status'); return status; },
    async setLimit(tokens) { operations.push(['set-limit', tokens]); return status; },
    async mainSettingsChanged() { operations.push('main-settings-changed'); return status; },
  });
  const page = vm.createContext({setTimeout, clearTimeout,
    location:{protocol:'https:',hostname:'127.0.0.1'},
    electronNative:{getZoomLevel() {}}, nativeStorage:{getItems() {}},
  });
  vm.runInContext('globalThis.top = globalThis;', page);
  const requests = [];
  const session = {client:{async call(method, params) {
    assert.equal(method, 'Runtime.evaluate');
    assert.equal(params.contextId, 7);
    return {result:{value:vm.runInContext(params.expression, page)}};
  }}};
  page.__aghBackendRequest = payload => {
    requests.push(JSON.parse(payload));
    void helper.handleBackendRequest(session, {name:'__aghBackendRequest', payload, executionContextId:7});
  };
  vm.runInContext(`(${helper.installBackendBridge.toString()})();`, page);
  const bridge = page.__antigravitySubagentContext;
  try {
    const result = await bridge.mainSettingsChanged();
    assert.deepEqual(JSON.parse(JSON.stringify(result)), status);
    assert.deepEqual(requests, [{id:1, method:'main-settings-changed'}], '主额度值和存在性不跨bridge复制');
    assert.deepEqual(operations, ['main-settings-changed']);
    await bridge.getStatus();
    await bridge.setLimit(512000);
    assert.deepEqual(operations, ['main-settings-changed', 'status', ['set-limit', 512000]]);
  } finally { bridge.dispose(); }
});

test('主设置通知不能在binding缺失时返回已生效，也不能从嵌入页面触发manager', async () => {
  const helper = runner();
  let notified = 0;
  helper.setBackend({ready:Promise.resolve(), async mainSettingsChanged() { notified++; return {}; }});
  const page = vm.createContext({setTimeout, clearTimeout});
  vm.runInContext(`(${helper.installBackendBridge.toString()})();`, page);
  const bridge = page.__antigravitySubagentContext;
  try { await assert.rejects(bridge.mainSettingsChanged(), /上下文服务未连接/); }
  finally { bridge.dispose(); }
  let calls = 0;
  const session = {client:{async call(method) {
    assert.equal(method, 'Runtime.evaluate'); calls++;
    return {result:{value:false}};
  }}};
  await helper.handleBackendRequest(session, {name:'__aghBackendRequest',
    payload:JSON.stringify({id:1, method:'main-settings-changed'}), executionContextId:8});
  assert.equal(calls, 1, '只检查发起页身份，不向非原生顶层页面settle');
  assert.equal(notified, 0);
});

test('auto-attached Swarm iframes receive filtered dictionary before resuming and clean up before parent closes', async () => {
  const socket = new FakeSocket();
  const appClient = new CdpClient(socket);
  const swarmSource = `(function installSwarm(dictionary) {
    globalThis.receivedKeys = Object.keys(dictionary.strings || dictionary);
    return { version: '0.3.50', refresh() {}, uninstall() { globalThis.uninstalled = true; } };
  })`;
  const files = {
    'renderer.js': `(function() { const VERSION = 'app-v1'; return { version: VERSION, setFallbackTitles() {}, refresh() {}, uninstall() {} }; })`,
    'swarm-renderer.js': swarmSource,
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({
      strings: {
        'swarm-ui:Board': '留言板',
        'swarm-ui:Swarm': '协作群',
        'desktop-native:Quit': '退出',
        'UnrelatedDesktopKey': '无关桌面文案',
      },
    }),
  };
  const mtimes = { 'renderer.js': 1, 'swarm-renderer.js': 2, 'auxiliary-renderer.js': 3, 'translations.json': 4 };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(async () => appClient, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async p => ({ mtimeMs: mtimes[basename(p)] ?? 1 }),
  });
  helper.setBundle(await helper.loadBundle());

  // Auto-reply to root app setup calls until Target.setAutoAttach is enabled.
  const autoReply = () => {
    for (const msg of socket.sent) {
      if (msg._replied) continue;
      if (msg.sessionId) continue;
      msg._replied = true;
      if (msg.method === 'Runtime.evaluate') {
        const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
        socket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'app-v1' } : true } });
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        socket.reply(msg.id, { identifier: 'app-script' });
      } else {
        socket.reply(msg.id, {});
      }
    }
  };
  const discovering = helper.discover();
  for (let i = 0; i < 12; i++) { await nextTurn(); autoReply(); }
  await discovering;

  const autoAttachCall = socket.sent.find(m => m.method === 'Target.setAutoAttach');
  assert.ok(autoAttachCall, 'app session must enable Target.setAutoAttach');
  assert.equal(autoAttachCall.params.waitForDebuggerOnStart, true);
  assert.equal(autoAttachCall.params.flatten, true);

  // 1. Non-swarm iframe must be resumed and detached immediately without installing.
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'other-sid',
        waitingForDebugger: true,
        targetInfo: { targetId: 'other-id', type: 'iframe', url: 'https://example.invalid/' },
      },
    }),
  }));
  await nextTurn();
  const otherResume = socket.sent.find(m => m.sessionId === 'other-sid' && m.method === 'Runtime.runIfWaitingForDebugger');
  assert.ok(otherResume, 'non-swarm paused iframe must be resumed immediately');
  socket.reply(otherResume.id, {});
  await nextTurn();
  const otherDetach = socket.sent.find(m => !m.sessionId && m.method === 'Target.detachFromTarget' && m.params.sessionId === 'other-sid');
  assert.ok(otherDetach, 'non-swarm iframe must be detached immediately');
  socket.reply(otherDetach.id, {});
  assert.equal(helper.sessions.has('other-id'), false);

  // 2. Brand-new Swarm iframe paused at start gets Page.enable + addScriptToEvaluateOnNewDocument (filtered dict!) + runIfWaitingForDebugger in one burst.
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'swarm-sid',
        waitingForDebugger: true,
        targetInfo: { targetId: 'swarm-id', type: 'iframe', url: 'plugin://swarm--swarm_board-56283/?token=abc' },
      },
    }),
  }));
  await nextTurn();
  const swarmSent = socket.sent.filter(m => m.sessionId === 'swarm-sid');
  assert.deepEqual(
    swarmSent.map(m => m.method),
    ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.runIfWaitingForDebugger'],
    'new paused Swarm iframe must pipeline enable, preload script, and resume in strict order',
  );
  const scriptSource = swarmSent[1].params.source;
  assert.ok(scriptSource.includes('swarm-ui:Board'), 'swarm script must include swarm-ui keys');
  assert.equal(scriptSource.includes('UnrelatedDesktopKey'), false, 'swarm script must not include unrelated desktop dictionary keys');
  assert.equal(scriptSource.includes('desktop-native:Quit'), false, 'swarm script must not include desktop-native keys');
  socket.reply(swarmSent[0].id, {});
  socket.reply(swarmSent[1].id, { identifier: 'swarm-script-1' });
  socket.reply(swarmSent[2].id, {});
  await nextTurn();
  assert.ok(helper.sessions.has('swarm-id'));

  // 3. Shutdown must uninstall child Swarm session and remove its script BEFORE closing parent socket.
  const stopped = helper.stop();
  await nextTurn();
  const childCleanup = socket.sent.filter(m => m.sessionId === 'swarm-sid' && (m.method === 'Runtime.evaluate' || m.method === 'Page.removeScriptToEvaluateOnNewDocument'));
  assert.equal(childCleanup.length, 2, 'child Swarm session must receive uninstall and script removal');
  assert.equal(socket.readyState, WebSocket.OPEN, 'parent socket must stay open while child Swarm session cleans up');
  for (const req of childCleanup) socket.reply(req.id, { result: { value: true } });
  await nextTurn();
  const swarmDetach = socket.sent.find(m => !m._replied && m.method === 'Target.detachFromTarget' && m.params.sessionId === 'swarm-sid');
  assert.ok(swarmDetach, 'child Swarm session must detach before parent cleans up');
  swarmDetach._replied = true;
  socket.reply(swarmDetach.id, {});
  await nextTurn();
  // Reply to parent cleanup calls (uninstall, removeScript, Fetch.disable, Target.setAutoAttach(false)).
  for (const msg of socket.sent) {
    if (!msg._replied && !msg.sessionId) {
      msg._replied = true;
      socket.reply(msg.id, { result: { value: true } });
    }
  }
  await stopped;
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test('saveStatus dirty check skips unchanged idle writes and writes on core state change', async () => {
  const written = [];
  let hasPort = false;
  const helper = runner(undefined, {
    readFile: async () => {
      if (hasPort) return '9222\n';
      throw Object.assign(new Error('no port'), { code: 'ENOENT' });
    },
    fetch: async () => ({ ok: true, json: async () => [] }),
    writeFile: async (_path, contents) => { written.push(JSON.parse(contents)); },
  });
  helper.setBundle({ sourceMtime: 1, swarm: { sourceMtime: 1 }, auxiliary: { sourceMtime: 1 }, dictionaryMtime: 1 });
  await helper.discover();
  assert.equal(written.length, 1, 'initial discovery writes status.json');
  await helper.discover();
  await helper.discover();
  assert.equal(written.length, 1, 'unchanged idle discoveries skip redundant disk writes');

  hasPort = true;
  await helper.discover();
  assert.equal(written.length, 2, 'debugPortPresent/state change triggers status.json write');
  assert.equal(written.at(-1).state, 'waiting-for-window');
});

test('rejectedTargets uses exponential backoff, fast loading retry, and prunes disappeared targets', async () => {
  let now = 10000;
  let evalResult = 'loading';
  let currentTargets = [{
    id: 'loading-tab', type: 'page', url: 'https://127.0.0.1/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/loading-tab',
  }];
  let connects = 0;
  const MockDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const helper = runner(async () => {
    connects++;
    return {
      connected: true,
      async call(method) {
        if (method === 'Runtime.evaluate') return { result: { value: evalResult } };
        return {};
      },
      on() {}, cancelPending() {}, close() { this.connected = false; },
    };
  }, {
    Date: MockDate,
    fetch: async url => url.endsWith('/json/version')
      ? { ok: false }
      : { ok: true, json: async () => currentTargets },
  });
  helper.setBundle({ expression: '() => {}', sourceMtime: 1, swarm: { sourceMtime: 1 }, auxiliary: { sourceMtime: 1 }, dictionaryMtime: 1 });

  await helper.discover();
  assert.equal(connects, 1);
  now += 100;
  await helper.discover();
  assert.equal(connects, 1, 'loading target backs off for 150ms');
  now += 60;
  evalResult = false;
  await helper.discover();
  assert.equal(connects, 2, 'loading target retries after 150ms');

  // Non-loading rejection: 200ms -> 500ms backoff.
  now += 150;
  await helper.discover();
  assert.equal(connects, 2, 'first rejection backs off for 200ms');
  now += 60;
  await helper.discover();
  assert.equal(connects, 3, 'retries after 200ms and sets 500ms backoff');
  now += 300;
  await helper.discover();
  assert.equal(connects, 3, 'second rejection backs off for 500ms');

  // Disappeared target is pruned; reappearing connects immediately.
  currentTargets = [];
  await helper.discover();
  currentTargets = [{
    id: 'loading-tab', type: 'page', url: 'https://127.0.0.1/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/loading-tab',
  }];
  await helper.discover();
  assert.equal(connects, 4, 'pruned target is no longer held by stale backoff');
});

test('browser-level Target.setDiscoverTargets triggers immediate discovery and skips CDP Fetch when backend manages main bundle', async () => {
  const browserSocket = new FakeSocket();
  const browserClient = new CdpClient(browserSocket);
  const appSocket = new FakeSocket();
  const appClient = new CdpClient(appSocket);
  let targets = [];
  let listCalls = 0;

  const helper = runner(async wsUrl => {
    if (wsUrl.includes('/devtools/browser/')) return browserClient;
    return appClient;
  }, {
    fetch: async url => {
      if (url.endsWith('/json/version')) {
        return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/root' }) };
      }
      listCalls++;
      return { ok: true, json: async () => targets };
    },
  });
  helper.setBundle({ expression: '() => {}', version: 'v1', sourceMtime: 1, dictionaryMtime: 1, swarm: { sourceMtime: 1 }, auxiliary: { sourceMtime: 1 } });
  helper.setBackend({
    getStatus: () => ({ nativeChineseTitles: true }),
    isMainBundleManaged: () => true,
    refresh: async () => {},
    dispose: async () => {},
  });

  const firstDiscover = helper.discover();
  await nextTurn();
  await nextTurn();
  const setDiscover = browserSocket.sent.find(m => m.method === 'Target.setDiscoverTargets');
  assert.ok(setDiscover, 'browser client must enable Target.setDiscoverTargets');
  assert.equal(setDiscover.params.discover, true);
  browserSocket.reply(setDiscover.id, {});
  await firstDiscover;
  assert.equal(listCalls, 1);

  // Simulate a new app window appearing via browser target event.
  targets = [{
    id: 'app-new', type: 'page', url: 'https://127.0.0.1:5000/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/app-new',
  }];
  browserSocket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'app-new', type: 'page', url: 'https://127.0.0.1:5000/' } },
    }),
  }));

  for (let i = 0; i < 15; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
    for (const msg of appSocket.sent) {
      if (msg._replied) continue;
      msg._replied = true;
      if (msg.method === 'Runtime.evaluate') {
        const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
        appSocket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'v1' } : true } });
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        appSocket.reply(msg.id, { identifier: 'app-script' });
      } else {
        appSocket.reply(msg.id, {});
      }
    }
    if (helper.sessions.has('app-new')) break;
  }
  assert.equal(helper.sessions.has('app-new'), true, 'Target.targetCreated must immediately discover and connect new app window');
  assert.equal(appSocket.sent.some(m => m.method === 'Fetch.enable'), false, 'CDP Fetch.enable must be skipped when backend manages main bundle');

  const stopping = helper.stop();
  await nextTurn();
  for (const msg of appSocket.sent) {
    if (!msg._replied) { msg._replied = true; appSocket.reply(msg.id, { result: { value: true } }); }
  }
  await stopping;
  assert.equal(browserSocket.readyState, WebSocket.CLOSED, 'browser watcher must close on stop');
});

test('auxiliary-renderer supports earlyBoot, microtask batching and takeRecords to avoid self-triggered double scans', async () => {
  const auxSource = readFileSync(new URL('../runtime/auxiliary-renderer.js', import.meta.url), 'utf8');
  let queryCalls = 0;
  let takeRecordsCalls = 0;
  let domReadyCallback = null;
  let observerCallback = null;
  const textNode = { nodeType: 3, data: 'Allow again', isConnected: true };
  const doc = {
    readyState: 'loading',
    body: null,
    documentElement: { lang: 'en', getAttribute() { return this.lang; } },
    addEventListener(event, fn) { if (event === 'DOMContentLoaded') domReadyCallback = fn; },
    removeEventListener(event, fn) { if (event === 'DOMContentLoaded' && domReadyCallback === fn) domReadyCallback = null; },
    querySelector: () => null,
    querySelectorAll: () => { queryCalls++; return doc.body ? [{ childNodes: [textNode] }] : []; },
  };
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() {}
    takeRecords() { takeRecordsCalls++; return []; }
  }
  const install = vm.runInNewContext(auxSource, { document: doc, MutationObserver: FakeMutationObserver });
  const helper = install('hud', { 'aux-ui:Allow again': '重新允许' });
  assert.ok(helper, 'auxiliary-renderer must install during earlyBoot before document.body exists');
  assert.equal(doc.documentElement.lang, 'zh-CN');
  assert.equal(queryCalls, 0, 'earlyBoot does not scan empty DOM before body exists');

  doc.body = {};
  doc.readyState = 'interactive';
  domReadyCallback();
  assert.equal(textNode.data, '重新允许');
  assert.equal(queryCalls, 1);
  assert.equal(takeRecordsCalls, 1, 'apply() drains observer records to avoid self-triggered double scan');

  // Multiple rapid mutations coalesce into a single microtask apply().
  observerCallback();
  observerCallback();
  observerCallback();
  assert.equal(queryCalls, 1, 'mutations are batched onto a microtask');
  await Promise.resolve();
  assert.equal(queryCalls, 2, 'three mutations trigger only one apply()');
  assert.equal(takeRecordsCalls, 2);

  helper.uninstall();
  assert.equal(textNode.data, 'Allow again');
  assert.equal(doc.documentElement.lang, 'en');
});

test('reload waits for in-flight discoverySettled so concurrently admitted sessions are not missed', async () => {
  const discovery = deferred();
  const files = {
    'renderer.js': `(function() { const VERSION = 'v1'; return { version: VERSION, setFallbackTitles() {}, refresh() {}, uninstall() {} }; })`,
    'swarm-renderer.js': '(() => null)',
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({ strings: { Hello: '你好' } }),
  };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(undefined, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async () => ({ mtimeMs: 1 }),
  });
  helper.setBundle(await helper.loadBundle());
  helper.setDiscoverySettled(discovery.promise);

  let refreshed = false;
  const reloading = helper.reload();
  await nextTurn();
  await nextTurn();
  // Session joins before discovery settles.
  helper.sessions.set('late-window', {
    kind: 'app',
    scriptId: 'script-1',
    sourceMtime: 1,
    dictionaryMtime: 1,
    fallbackTitles: false,
    closing: false,
    operation: Promise.resolve(),
    client: {
      connected: true,
      async call(method, params) {
        if (method === 'Runtime.evaluate') {
          if (params.expression.includes('.refresh(')) {
            refreshed = true;
            return { result: { value: { active: true, version: 'v1' } } };
          }
          return { result: { value: true } };
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-2' };
        return {};
      },
    },
  });
  discovery.resolve();
  await reloading;
  assert.equal(refreshed, true, 'session admitted before discoverySettled must receive reload refresh');
});

test('uncommitted OOPIF iframes (url="") get preloaded before resuming and promote to Swarm or detach on commit', async () => {
  const socket = new FakeSocket();
  const appClient = new CdpClient(socket);
  const files = {
    'renderer.js': `(function() { const VERSION = 'app-v1'; return { version: VERSION, setFallbackTitles() {}, refresh() {}, uninstall() {} }; })`,
    'swarm-renderer.js': `(function installSwarm() { return { version: '0.3.50', refresh() {}, uninstall() {} }; })`,
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({ strings: { 'swarm-ui:Swarm': '协作群' } }),
  };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(async () => appClient, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async () => ({ mtimeMs: 1 }),
  });
  helper.setBundle(await helper.loadBundle());

  const autoReply = () => {
    for (const msg of socket.sent) {
      if (msg._replied || msg.sessionId) continue;
      msg._replied = true;
      if (msg.method === 'Runtime.evaluate') {
        const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
        socket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'app-v1' } : true } });
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        socket.reply(msg.id, { identifier: 'app-script' });
      } else {
        socket.reply(msg.id, {});
      }
    }
  };
  const discovering = helper.discover();
  for (let i = 0; i < 12; i++) { await nextTurn(); autoReply(); }
  await discovering;

  // 1. Brand-new OOPIF arrives paused with url="" before navigation commits.
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'pending-swarm-sid',
        waitingForDebugger: true,
        targetInfo: { targetId: 'pending-swarm-id', type: 'iframe', url: '' },
      },
    }),
  }));
  await nextTurn();
  const sentSwarm = socket.sent.filter(m => m.sessionId === 'pending-swarm-sid');
  assert.deepEqual(
    sentSwarm.map(m => m.method),
    ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.runIfWaitingForDebugger'],
    'uncommitted OOPIF must register URL-guarded Swarm script BEFORE resuming',
  );
  assert.equal(helper.sessions.has('pending-swarm-id'), false, 'must not expose pending iframe in sessions before commit');
  socket.reply(sentSwarm[0].id, {});
  socket.reply(sentSwarm[1].id, { identifier: 'pending-script-1' });
  socket.reply(sentSwarm[2].id, {});
  await nextTurn();

  // Navigation commits to plugin://swarm--swarm_board-56283/ -> promotes immediately!
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      sessionId: 'pending-swarm-sid',
      method: 'Page.frameNavigated',
      params: { frame: { id: 'f1', url: 'plugin://swarm--swarm_board-56283/?token=abc' } },
    }),
  }));
  await nextTurn();
  assert.ok(helper.sessions.has('pending-swarm-id'), 'committed Swarm OOPIF must promote into sessions');

  // 2. Another uncommitted OOPIF commits to a non-swarm URL -> removes script and detaches cleanly.
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'pending-other-sid',
        waitingForDebugger: true,
        targetInfo: { targetId: 'pending-other-id', type: 'iframe', url: '' },
      },
    }),
  }));
  await nextTurn();
  const sentOther = socket.sent.filter(m => m.sessionId === 'pending-other-sid');
  socket.reply(sentOther[0].id, {});
  socket.reply(sentOther[1].id, { identifier: 'pending-script-2' });
  socket.reply(sentOther[2].id, {});
  await nextTurn();

  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      sessionId: 'pending-other-sid',
      method: 'Page.frameNavigated',
      params: { frame: { id: 'f2', url: 'https://unrelated.invalid/embed' } },
    }),
  }));
  await nextTurn();
  await nextTurn();
  const otherCleanup = socket.sent.filter(m => m.sessionId === 'pending-other-sid' && (m.method === 'Runtime.evaluate' || m.method === 'Page.removeScriptToEvaluateOnNewDocument'));
  assert.equal(otherCleanup.length, 2, 'non-swarm committed iframe must remove preloaded script');
  for (const req of otherCleanup) socket.reply(req.id, { result: { value: true } });
  await nextTurn();
  const detachOther = socket.sent.find(m => !m.sessionId && m.method === 'Target.detachFromTarget' && m.params.sessionId === 'pending-other-sid');
  assert.ok(detachOther, 'non-swarm committed iframe must detach cleanly');
  assert.equal(helper.sessions.has('pending-other-id'), false);
  socket.reply(detachOther.id, {});

  // Cleanup everything
  const stopped = helper.stop();
  for (let i = 0; i < 8; i++) {
    await nextTurn();
    for (const msg of socket.sent) {
      if (!msg._replied) { msg._replied = true; socket.reply(msg.id, { result: { value: true } }); }
    }
  }
  await stopped;
});

test('browser-level Target.setAutoAttach preloads uncommitted pages without sending 1.6MB appExpr to auxiliary/blank pages, and intercepts early app /main.js', async () => {
  const browserSocket = new FakeSocket();
  const browserClient = new CdpClient(browserSocket);
  const files = {
    'renderer.js': `(function() { const VERSION = 'app-v1'; return { version: VERSION, setFallbackTitles() {}, refresh() {}, uninstall() {} }; })`,
    'swarm-renderer.js': `(function() { return { version: '0.3.50', refresh() {}, uninstall() {} }; })`,
    'auxiliary-renderer.js': `(function() { return { version: '1', refresh() {}, uninstall() {} }; })`,
    'translations.json': JSON.stringify({ strings: { 'aux-ui:Passkeys': '通行密钥', 'Hello': '你好' } }),
  };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(async () => browserClient, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async () => ({ mtimeMs: 1 }),
    fetch: async url => {
      if (url.endsWith('/json/version')) {
        return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/root' }) };
      }
      return { ok: true, json: async () => [] };
    },
  });
  helper.setBundle(await helper.loadBundle());

  try {
    const discovering = helper.discover();
    for (let i = 0; i < 6; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied && !msg.sessionId) { msg._replied = true; browserSocket.reply(msg.id, {}); }
      }
    }
    await discovering;

    const pageAutoAttach = browserSocket.sent.find(m => m.method === 'Target.setAutoAttach');
    assert.ok(pageAutoAttach, 'browser watcher must enable page Target.setAutoAttach');
    assert.equal(pageAutoAttach.params.waitForDebuggerOnStart, true);

    // 1. Brand-new auxiliary window arrives paused with uncommitted url="".
    // Must only send tiny auxExpr (not full appExpr) + early Fetch.enable (since backend is not managing main bundle).
    const passkeysUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent('<title>Passkeys</title><div id="sheet-card" class="sheet-card"><div class="qr-centered-view"></div></div>');
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'aux-sid',
          waitingForDebugger: true,
          targetInfo: { targetId: 'aux-id', type: 'page', url: '' },
        },
      }),
    }));
    await nextTurn();
    const auxSent = browserSocket.sent.filter(m => m.sessionId === 'aux-sid');
    assert.deepEqual(
      auxSent.map(m => m.method),
      ['Page.enable', 'Page.addScriptToEvaluateOnNewDocument', 'Fetch.enable', 'Runtime.runIfWaitingForDebugger'],
      'uncommitted new page must register only tiny aux script + early Fetch before resuming',
    );
    assert.equal(auxSent[1].params.source.includes('app-v1'), false, 'must not send main app renderer to uncommitted page');
    for (const msg of auxSent) {
      msg._replied = true;
      browserSocket.reply(msg.id, msg.method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'aux-script-1' } : {});
    }
    await nextTurn();

    // Commits to passkeys auxiliary URL -> promotes to auxiliary and disables unused Fetch!
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        sessionId: 'aux-sid',
        method: 'Page.frameNavigated',
        params: { frame: { id: 'f-aux', url: passkeysUrl } },
      }),
    }));
    await nextTurn();
    assert.equal(helper.sessions.get('aux-id')?.kind, 'auxiliary', 'committed auxiliary page must promote');
    const disabledFetch = browserSocket.sent.find(m => m.sessionId === 'aux-sid' && m.method === 'Fetch.disable');
    assert.ok(disabledFetch, 'promoting to auxiliary must disable early Fetch interceptor');

    // 2. Brand-new app window arrives paused with uncommitted url="", then commits to 127.0.0.1.
    // Must remove aux script, keep early Fetch, add binding, enable Target.setAutoAttach, and install appExpr!
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'app-sid',
          waitingForDebugger: true,
          targetInfo: { targetId: 'app-id', type: 'page', url: '' },
        },
      }),
    }));
    await nextTurn();
    const appInitial = browserSocket.sent.filter(m => m.sessionId === 'app-sid');
    for (const msg of appInitial) {
      msg._replied = true;
      browserSocket.reply(msg.id, msg.method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'temp-aux-2' } : {});
    }
    await nextTurn();
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        sessionId: 'app-sid',
        method: 'Page.frameNavigated',
        params: { frame: { id: 'f-app', url: 'http://127.0.0.1:5000/c/new' } },
      }),
    }));
    for (let i = 0; i < 10; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied && msg.sessionId === 'app-sid') {
          msg._replied = true;
          if (msg.method === 'Runtime.evaluate') {
            const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
            browserSocket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'app-v1' } : true } });
          } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
            browserSocket.reply(msg.id, { identifier: 'app-script-2' });
          } else {
            browserSocket.reply(msg.id, {});
          }
        }
      }
    }
    assert.equal(helper.sessions.get('app-id')?.kind, 'app', 'committed app page must promote');
    assert.ok(browserSocket.sent.some(m => m.sessionId === 'app-sid' && m.method === 'Page.removeScriptToEvaluateOnNewDocument' && m.params.identifier === 'temp-aux-2'));
    assert.ok(browserSocket.sent.some(m => m.sessionId === 'app-sid' && m.method === 'Runtime.addBinding' && m.params.name === '__aghBackendRequest'));
    assert.ok(browserSocket.sent.some(m => m.sessionId === 'app-sid' && m.method === 'Target.setAutoAttach'));
    assert.ok(browserSocket.sent.some(m => m.sessionId === 'app-sid' && m.method === 'Page.addScriptToEvaluateOnNewDocument' && m.params.source.includes('app-v1')));

    // 3. Existing page (waitingForDebugger: false) detaches immediately so discover() owns it.
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'existing-sid',
          waitingForDebugger: false,
          targetInfo: { targetId: 'existing-id', type: 'page', url: 'http://127.0.0.1:5000/' },
        },
      }),
    }));
    await nextTurn();
    assert.ok(browserSocket.sent.some(m => !m.sessionId && m.method === 'Target.detachFromTarget' && m.params.sessionId === 'existing-sid'));
  } finally {
    const stopped = helper.stop();
    for (let i = 0; i < 10; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied) { msg._replied = true; browserSocket.reply(msg.id, { result: { value: true } }); }
      }
    }
    await stopped;
  }
});

test('steady-state periodic tick throttles /json/list polling and backend.refresh while explicit tick runs immediately', async () => {
  let now = 100000;
  const MockDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const browserSocket = new FakeSocket();
  const browserClient = new CdpClient(browserSocket);
  const appSocket = new FakeSocket();
  const appClient = new CdpClient(appSocket);
  let listCalls = 0;
  let backendRefreshCalls = 0;
  const targets = [{
    id: 'steady-app', type: 'page', url: 'https://127.0.0.1:5000/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/steady-app',
  }];
  const helper = runner(async wsUrl => wsUrl.includes('/devtools/browser/') ? browserClient : appClient, {
    Date: MockDate,
    stat: async () => ({ mtimeMs: 1 }),
    fetch: async url => {
      if (url.endsWith('/json/version')) {
        return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/root' }) };
      }
      listCalls++;
      return { ok: true, json: async () => targets };
    },
  });
  helper.setBundle({ expression: '() => {}', version: 'v1', sourceMtime: 1, dictionaryMtime: 1, swarm: { sourceMtime: 1 }, auxiliary: { sourceMtime: 1 } });
  helper.setBackend({
    getStatus: () => ({ nativeChineseTitles: true }),
    isMainBundleManaged: () => true,
    refresh: async () => { backendRefreshCalls++; },
    dispose: async () => {},
  });
  const replyAll = () => {
    for (const sock of [browserSocket, appSocket]) {
      for (const msg of sock.sent) {
        if (msg._replied) continue;
        msg._replied = true;
        if (msg.method === 'Runtime.evaluate') {
          const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
          sock.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'v1' } : true } });
        } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          sock.reply(msg.id, { identifier: 'steady-script' });
        } else {
          sock.reply(msg.id, {});
        }
      }
    }
  };

  try {
    const initial = helper.discover();
    for (let i = 0; i < 12; i++) { await nextTurn(); replyAll(); }
    await initial;
    assert.equal(helper.sessions.has('steady-app'), true);
    assert.equal(listCalls, 1);

    // Periodic tick within 20s steady-state window skips /json/list and backend.refresh (after first periodic refresh).
    backendRefreshCalls = 0;
    now += 2000;
    await helper.tick({ periodic: true });
    assert.equal(listCalls, 1, 'periodic tick in steady state skips /json/list within 20s');
    assert.equal(backendRefreshCalls, 1, 'first periodic tick runs backend.refresh');

    now += 2000;
    await helper.tick({ periodic: true });
    assert.equal(listCalls, 1, 'periodic tick still skips /json/list at +4s');
    assert.equal(backendRefreshCalls, 1, 'periodic tick skips backend.refresh within 15s');

    // Explicit non-periodic tick() still runs immediately for compatibility.
    await helper.tick();
    assert.equal(listCalls, 2, 'explicit tick() always runs discover()');
    assert.equal(backendRefreshCalls, 2, 'explicit tick() always runs backend.refresh()');

    // After 20s fallback interval, periodic tick runs both again.
    now += 21000;
    await helper.tick({ periodic: true });
    assert.equal(listCalls, 3, 'periodic tick runs /json/list fallback after 20s');
    assert.equal(backendRefreshCalls, 3, 'periodic tick runs backend.refresh after 15s');

    // If browser WS drops, periodic tick immediately resumes discovering on next 2s cycle.
    browserClient.close();
    now += 2000;
    const reconnectTick = helper.tick({ periodic: true });
    for (let i = 0; i < 6; i++) { await nextTurn(); replyAll(); }
    await reconnectTick;
    assert.equal(listCalls, 4, 'dropping browserClient exits steady-state throttling immediately');
  } finally {
    const stopped = helper.stop();
    for (let i = 0; i < 8; i++) { await nextTurn(); replyAll(); }
    await stopped;
  }
});

test('auxiliary-renderer performs incremental dirty-node updates without whole-document querySelectorAll and handles earlyBoot without documentElement', async () => {
  const auxSource = readFileSync(new URL('../runtime/auxiliary-renderer.js', import.meta.url), 'utf8');
  let docQueryCalls = 0;
  let observedTarget = null;
  let observedOptions = null;
  let observerCallback = null;
  let domReadyCallback = null;

  const statusText = { nodeType: 3, data: 'Allow again', isConnected: true };
  const statusEl = {
    nodeType: 1,
    childNodes: [statusText],
    matches: sel => sel.includes('#status'),
  };
  statusText.parentNode = statusEl;

  const agentText = { nodeType: 3, data: 'stopped', isConnected: true };
  const agentTag = {
    nodeType: 1,
    childNodes: [agentText],
    matches: sel => sel.includes('.stopped-tag'),
  };
  agentText.parentNode = agentTag;
  const addedRow = {
    nodeType: 1,
    childNodes: [agentTag],
    childElementCount: 1,
    matches: () => false,
    querySelectorAll: () => [agentTag],
  };

  const doc = {
    readyState: 'loading',
    documentElement: null,
    body: null,
    addEventListener(event, fn) { if (event === 'DOMContentLoaded') domReadyCallback = fn; },
    removeEventListener(event, fn) { if (event === 'DOMContentLoaded' && domReadyCallback === fn) domReadyCallback = null; },
    querySelector: () => null,
    querySelectorAll: () => { docQueryCalls++; return [statusEl]; },
  };
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb; }
    observe(target, options) { observedTarget = target; observedOptions = options; }
    disconnect() {}
    takeRecords() { return []; }
  }
  const install = vm.runInNewContext(auxSource, { document: doc, MutationObserver: FakeMutationObserver });
  const helper = install('hud', { 'aux-ui:Allow again': '重新允许', 'aux-ui:stopped': '已停止', 'aux-ui:Working': '运行中' });
  assert.ok(helper, 'must install even when documentElement is null at earlyBoot');
  assert.strictEqual(observedTarget, doc, 'must observe document when documentElement is not created yet');
  assert.deepEqual([...observedOptions.attributeFilter], ['title'], 'hud must observe fixedAttribute title changes');

  // HTML parser creates documentElement and body before DOMContentLoaded.
  doc.documentElement = { lang: 'en', getAttribute() { return this.lang; } };
  doc.body = {};
  domReadyCallback();
  assert.equal(doc.documentElement.lang, 'zh-CN');
  assert.equal(statusText.data, '重新允许');
  assert.equal(docQueryCalls, 1);

  // Incremental characterData mutation updates ONLY statusEl with 0 document.querySelectorAll calls!
  statusText.data = 'Working';
  observerCallback([{ type: 'characterData', target: statusText }]);
  await Promise.resolve();
  assert.equal(statusText.data, '运行中');
  assert.equal(docQueryCalls, 1, 'characterData mutation must not run whole-document querySelectorAll');

  // Incremental childList added subtree updates ONLY addedRow with 0 document.querySelectorAll calls!
  observerCallback([{ type: 'childList', target: { nodeType: 1, matches: () => false }, addedNodes: [addedRow], removedNodes: [] }]);
  await Promise.resolve();
  assert.equal(agentText.data, '已停止');
  assert.equal(docQueryCalls, 1, 'childList addition must only query added subtree, not whole document');

  helper.uninstall();
  assert.equal(statusText.data, 'Working');
  assert.equal(agentText.data, 'stopped');
});

test('CdpClient cleans up empty listener sets and rejects sessions created after close', async () => {
  const socket = new FakeSocket();
  const client = new CdpClient(socket);
  let calls = 0;
  const off = client.on('Page.loadEventFired', () => { calls++; });
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Page.loadEventFired' }) }));
  assert.equal(calls, 1);
  off();
  socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Page.loadEventFired' }) }));
  assert.equal(calls, 1, 'unsubscribed listener is not called');

  // Non-string frames are safely ignored.
  socket.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([1, 2, 3]) }));

  client.close();
  const deadSession = client.session('late-sid');
  assert.equal(deadSession.connected, false);
  await assert.rejects(deadSession.call('Page.enable'), /CDP connection closed/);
});

test('marketplace binding registers before install, validates knownApp context, rejects non-app contexts, and syncs atomically on reload', async () => {
  const socket = new FakeSocket();
  const appClient = new CdpClient(socket);
  const files = {
    'renderer.js': `(function(dictionary) {
      const VERSION = 'app-v1';
      return {
        version: VERSION,
        dictionary,
        merged: null,
        setFallbackTitles() {},
        refresh(next) { this.dictionary = next; },
        mergeStrings(extra) { this.merged = extra; },
        uninstall() {},
      };
    })`,
    'swarm-renderer.js': '(() => null)',
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({
      strings: {
        Hello: '你好',
        'marketplace:plugin-1': '官方插件一',
      },
    }),
  };
  const mtimes = { 'renderer.js': 1, 'swarm-renderer.js': 1, 'auxiliary-renderer.js': 1, 'translations.json': 1 };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(async () => appClient, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async p => ({ mtimeMs: mtimes[basename(p)] ?? 1 }),
  });
  const loadedBundle = await helper.loadBundle();
  assert.equal(loadedBundle.dictionary.strings['marketplace:plugin-1'], undefined, 'mainDictionary must exclude marketplace: keys');
  assert.equal(loadedBundle.marketplaceJson, JSON.stringify({ 'marketplace:plugin-1': '官方插件一' }));
  helper.setBundle(loadedBundle);

  const autoReply = (contextResults = new Map()) => {
    for (const msg of socket.sent) {
      if (msg._replied || msg.sessionId) continue;
      msg._replied = true;
      if (msg.method === 'Runtime.evaluate') {
        const ctx = msg.params?.contextId;
        if (ctx !== undefined && contextResults.has(ctx)) {
          socket.reply(msg.id, { result: { value: contextResults.get(ctx) } });
        } else {
          const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
          socket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'app-v1' } : true } });
        }
      } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
        socket.reply(msg.id, { identifier: 'app-script-1' });
      } else {
        socket.reply(msg.id, {});
      }
    }
  };

  try {
    const discovering = helper.discover();
    for (let i = 0; i < 12; i++) { await nextTurn(); autoReply(); }
    await discovering;

    const addScriptIndex = socket.sent.findIndex(m => m.method === 'Page.addScriptToEvaluateOnNewDocument');
    const mpBindingIndex = socket.sent.findIndex(m => m.method === 'Runtime.addBinding' && m.params?.name === '__aghRequestMarketplace');
    assert.ok(addScriptIndex >= 0, 'install must register document script');
    assert.ok(mpBindingIndex >= 0 && mpBindingIndex < addScriptIndex, '__aghRequestMarketplace binding must register before install');

    const session = helper.sessions.get('new-window');
    assert.equal(session.marketplaceBindingEnabled, true);
    assert.equal(session.marketplaceLoaded, false);

    // 1. Non-knownApp context (e.g. embedded iframe contextId 99) must be rejected.
    const mergeCallsBefore = socket.sent.filter(m => m.params?.expression?.includes('mergeStrings')).length;
    socket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: { name: '__aghRequestMarketplace', payload: '', executionContextId: 99 },
      }),
    }));
    await nextTurn();
    autoReply(new Map([[99, false]]));
    await nextTurn();
    assert.equal(session.marketplaceLoaded, false, 'non-knownApp context must not mark marketplaceLoaded');
    assert.equal(
      socket.sent.filter(m => m.params?.expression?.includes('mergeStrings')).length,
      mergeCallsBefore,
      'non-knownApp context must not receive marketplaceJson',
    );

    // 2. Authentic knownApp context (contextId 42) passes identity check and receives marketplaceJson.
    socket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: { name: '__aghRequestMarketplace', payload: '', executionContextId: 42 },
      }),
    }));
    for (let i = 0; i < 4; i++) { await nextTurn(); autoReply(new Map([[42, true]])); }
    assert.equal(session.marketplaceLoaded, true, 'knownApp context must mark marketplaceLoaded');
    const delivered = socket.sent.find(m => m.params?.contextId === 42 && m.params?.expression?.includes('mergeStrings'));
    assert.ok(delivered, 'knownApp context must receive mergeStrings call');
    assert.ok(delivered.params.expression.includes('"marketplace:plugin-1":"官方插件一"'));

    // 3. reload() pushes updated marketplaceJson to the loaded session.
    files['translations.json'] = JSON.stringify({
      strings: { Hello: '您好', 'marketplace:plugin-1': '官方插件一（更新）' },
    });
    mtimes['translations.json']++;
    const reloading = helper.reload();
    for (let i = 0; i < 10; i++) {
      await nextTurn();
      for (const msg of socket.sent) {
        if (msg._replied) continue;
        msg._replied = true;
        if (msg.method === 'Runtime.evaluate' && msg.params?.expression?.includes('.refresh(')) {
          socket.reply(msg.id, { result: { value: { active: true, version: 'app-v1' } } });
        } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          socket.reply(msg.id, { identifier: 'app-script-2' });
        } else {
          socket.reply(msg.id, { result: { value: true } });
        }
      }
    }
    await reloading;
    const reloadMerge = socket.sent.find(m => m.params?.expression?.includes('.refresh(') && m.params?.expression?.includes('mergeStrings') && m.params?.expression?.includes('官方插件一（更新）'));
    assert.ok(reloadMerge, 'reload() must atomically refresh and merge updated marketplaceJson in one Runtime.evaluate');
  } finally {
    const stopped = helper.stop();
    for (let i = 0; i < 8; i++) { await nextTurn(); autoReply(); }
    await stopped;
  }
});

test('handleMarketplaceRequest serializes through session.operation, re-reads latest bundle, and sets marketplaceLoaded only after delivery', async () => {
  const helper = runner();
  helper.setBundle({
    marketplaceJson: JSON.stringify({ 'marketplace:item': '旧版插件' }),
  });

  const gate = deferred();
  const evaluated = [];
  let failDelivery = false;
  const session = {
    kind: 'app',
    closing: false,
    marketplaceLoaded: false,
    operation: gate.promise,
    client: {
      connected: true,
      async call(method, params) {
        assert.equal(method, 'Runtime.evaluate');
        evaluated.push(params.expression);
        if (params.expression.includes('mergeStrings')) {
          if (failDelivery) return { exceptionDetails: { text: 'boom' } };
          return { result: { value: true } };
        }
        return { result: { value: true } };
      },
    },
  };

  // Start marketplace request while an earlier session.operation is still in flight.
  const firstReq = helper.handleMarketplaceRequest(session, {
    name: '__aghRequestMarketplace',
    payload: '',
    executionContextId: 7,
  });
  await nextTurn();
  // Identity check completed, but mergeStrings must wait for session.operation and not set marketplaceLoaded early.
  assert.equal(evaluated.length, 1, 'identity check runs first');
  assert.equal(session.marketplaceLoaded, false, 'marketplaceLoaded must remain false before delivery completes');

  // Bundle updates while the request is queued in session.operation.
  helper.setBundle({
    marketplaceJson: JSON.stringify({ 'marketplace:item': '新版插件' }),
  });
  gate.resolve();
  await firstReq;

  assert.equal(evaluated.length, 2, 'mergeStrings runs after prior session.operation settles');
  assert.ok(evaluated[1].includes('新版插件'), 'queued request must re-read latest bundle.marketplaceJson');
  assert.equal(evaluated[1].includes('旧版插件'), false, 'queued request must not deliver stale marketplaceJson');
  assert.equal(session.marketplaceLoaded, true, 'marketplaceLoaded must become true after successful delivery');

  // Failed delivery must not set marketplaceLoaded.
  const failingSession = {
    kind: 'app',
    closing: false,
    marketplaceLoaded: false,
    operation: Promise.resolve(),
    client: session.client,
  };
  failDelivery = true;
  await assert.rejects(
    helper.handleMarketplaceRequest(failingSession, {
      name: '__aghRequestMarketplace',
      payload: '',
      executionContextId: 7,
    }),
    /Marketplace merge failed/,
  );
  assert.equal(failingSession.marketplaceLoaded, false, 'failed delivery must leave marketplaceLoaded false');
});

test('auto-attached app pages bind __aghRequestMarketplace before script registration and resume', async () => {
  const browserSocket = new FakeSocket();
  const browserClient = new CdpClient(browserSocket);
  const files = {
    'renderer.js': `(function() { const VERSION = 'app-v1'; return { version: VERSION, setFallbackTitles() {}, refresh() {}, uninstall() {} }; })`,
    'swarm-renderer.js': '(() => null)',
    'auxiliary-renderer.js': '(() => null)',
    'translations.json': JSON.stringify({ strings: { Hello: '你好', 'marketplace:plugin-x': '插件X' } }),
  };
  const basename = p => String(p).split('/').at(-1);
  const helper = runner(async () => browserClient, {
    readFile: async p => files[basename(p)] ?? '9222\n',
    stat: async () => ({ mtimeMs: 1 }),
    fetch: async url => {
      if (url.endsWith('/json/version')) {
        return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/root' }) };
      }
      return { ok: true, json: async () => [] };
    },
  });
  helper.setBundle(await helper.loadBundle());

  try {
    const discovering = helper.discover();
    for (let i = 0; i < 6; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied && !msg.sessionId) { msg._replied = true; browserSocket.reply(msg.id, {}); }
      }
    }
    await discovering;

    // 1. Direct initialKind === 'app' paused page must bind __aghRequestMarketplace BEFORE addScript and resume.
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'direct-app-sid',
          waitingForDebugger: true,
          targetInfo: { targetId: 'direct-app-id', type: 'page', url: 'http://127.0.0.1:5000/' },
        },
      }),
    }));
    for (let i = 0; i < 8; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied && msg.sessionId === 'direct-app-sid') {
          msg._replied = true;
          browserSocket.reply(msg.id, msg.method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'direct-script' } : {});
        }
      }
    }
    const directMsgs = browserSocket.sent.filter(m => m.sessionId === 'direct-app-sid');
    const directMpIdx = directMsgs.findIndex(m => m.method === 'Runtime.addBinding' && m.params?.name === '__aghRequestMarketplace');
    const directAddIdx = directMsgs.findIndex(m => m.method === 'Page.addScriptToEvaluateOnNewDocument');
    const directResumeIdx = directMsgs.findIndex(m => m.method === 'Runtime.runIfWaitingForDebugger');
    assert.ok(directMpIdx >= 0 && directAddIdx > directMpIdx && directResumeIdx > directMpIdx,
      'initialKind=app must bind __aghRequestMarketplace before addScriptToEvaluateOnNewDocument and runIfWaitingForDebugger');

    // 2. Uncommitted page promoted to app must bind __aghRequestMarketplace BEFORE install registers app script.
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'promo-app-sid',
          waitingForDebugger: true,
          targetInfo: { targetId: 'promo-app-id', type: 'page', url: '' },
        },
      }),
    }));
    await nextTurn();
    for (const msg of browserSocket.sent) {
      if (!msg._replied && msg.sessionId === 'promo-app-sid') {
        msg._replied = true;
        browserSocket.reply(msg.id, msg.method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: 'aux-temp' } : {});
      }
    }
    await nextTurn();
    browserSocket.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({
        sessionId: 'promo-app-sid',
        method: 'Page.frameNavigated',
        params: { frame: { id: 'f-promo', url: 'http://127.0.0.1:5000/c/1' } },
      }),
    }));
    for (let i = 0; i < 12; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied && msg.sessionId === 'promo-app-sid') {
          msg._replied = true;
          if (msg.method === 'Runtime.evaluate') {
            const isInfo = msg.params?.expression?.includes('active: Boolean(helper)');
            browserSocket.reply(msg.id, { result: { value: isInfo ? { active: true, version: 'app-v1' } : true } });
          } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
            browserSocket.reply(msg.id, { identifier: 'promo-app-script' });
          } else {
            browserSocket.reply(msg.id, {});
          }
        }
      }
    }
    const promoMsgs = browserSocket.sent.filter(m => m.sessionId === 'promo-app-sid');
    const promoMpIdx = promoMsgs.findIndex(m => m.method === 'Runtime.addBinding' && m.params?.name === '__aghRequestMarketplace');
    const promoAppAddIdx = promoMsgs.findIndex(m => m.method === 'Page.addScriptToEvaluateOnNewDocument' && m.params?.source?.includes('app-v1'));
    assert.ok(promoMpIdx >= 0 && promoAppAddIdx > promoMpIdx,
      'promotePage(app) must bind __aghRequestMarketplace before installing main app script');
  } finally {
    const stopped = helper.stop();
    for (let i = 0; i < 10; i++) {
      await nextTurn();
      for (const msg of browserSocket.sent) {
        if (!msg._replied) { msg._replied = true; browserSocket.reply(msg.id, { result: { value: true } }); }
      }
    }
    await stopped;
  }
});

test('POST /launch waits for backendInit instead of failing with HTTP 500 during startup window', async () => {
  let requestHandler = null;
  const fakeServer = {
    listening: true,
    once() {},
    removeListener() {},
    listen(_path, cb) { cb(); },
    close() { this.listening = false; },
  };
  const context = vm.createContext({
    CONTEXT_OVERRIDES_ENABLED: true,
    CdpClient: { connect: () => { throw new Error('Unexpected'); } },
    createServer(handler) { requestHandler = handler; return fakeServer; },
    chmod: async () => {},
    dirname, join, fileURLToPath,
    homedir: () => '/mock-home',
    antigravityDataDirectories: [],
    process: { env: {}, pid: 123, exitCode: null },
    readFile: async () => '',
    writeFile: async () => {},
    unlink: async () => {},
    URL, AbortSignal, setTimeout, clearTimeout, clearInterval,
  });
  vm.runInContext(runnerSource + `\n globalThis.launchTest = {
    startServer,
    initBackend(mgr) { backend = mgr; resolveBackendInit(mgr); },
  };`, context, { filename: 'runtime/runner.mjs' });

  await context.launchTest.startServer();
  assert.equal(typeof requestHandler, 'function');

  // Issue POST /launch BEFORE backend is initialized.
  let statusCode = 200;
  let body = null;
  const resDone = deferred();
  const res = {
    setHeader() {},
    set statusCode(code) { statusCode = code; },
    get statusCode() { return statusCode; },
    end(chunk) { body = JSON.parse(chunk); resDone.resolve(); },
  };
  const launchHandling = requestHandler({ method: 'POST', url: '/launch' }, res);
  await nextTurn();
  assert.equal(body, null, '/launch must wait on backendInit rather than returning 500 immediately');

  // Now main() finishes initializing backend.
  context.launchTest.initBackend({
    ready: Promise.resolve(),
    launch: async () => ({ launched: true, message: 'ok' }),
  });
  await Promise.all([launchHandling, resDone.promise]);
  assert.equal(statusCode, 200);
  assert.deepEqual(body, { launched: true, message: 'ok' });
});
