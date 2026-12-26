import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const rendererSource = readFileSync(new URL('../runtime/renderer.js', import.meta.url), 'utf8');
const dictionary = JSON.parse(readFileSync(new URL('../runtime/translations.json', import.meta.url), 'utf8'));

function createDomFixture(protocol = 'http:') {
  const attributes = new Map();
  class TextNode {
    constructor(data, parentElement) {
      this.nodeType = 3;
      this.data = data;
      this.parentElement = parentElement;
      this.parentNode = parentElement;
      this.isConnected = true;
    }
    get firstChild() { return null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
  }
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
    get firstElementChild() { return this.childNodes.find(c => c.nodeType === 1) ?? null; }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches(selector) {
      if (selector.includes('[data-testid="project-invites-close"]')) {
        return this.getAttribute('data-testid') === 'project-invites-close';
      }
      return false;
    }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const body = new ElementNode('body');
  const documentElement = new ElementNode('html');
  documentElement.appendChild(body);
  const document = {
    documentElement,
    body,
    title: 'Antigravity',
    createElement: tag => new ElementNode(tag),
    createTreeWalker(root) {
      const nodes = [];
      const walk = node => {
        for (const child of node.childNodes ?? []) {
          if (child.nodeType === 3) nodes.push(child);
          else walk(child);
        }
      };
      walk(root);
      let idx = -1;
      return { nextNode: () => (++idx < nodes.length ? nodes[idx] : null) };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  }

  const context = vm.createContext({
    location: { protocol, hostname: '127.0.0.1' },
    electronNative: { getZoomLevel: () => 1 },
    nativeStorage: { getItems: async () => ({}) },
    document,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_TEXT: 4 },
    CSS: { escape: s => s },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
    URL,
    Intl,
  });
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; document.defaultView = globalThis;', context);

  // Closure-compiled 2.40.0 browser action formatter using "Opening "+a instead of template literal.
  vm.runInContext(`
    function nativeBrowserAction240(action, b) {
      switch (action) {
        case "open": return (a = b?.host) ? "Opening "+a : "Opening page";
        case "back": return "Going back";
        case "forward": return "Going forward";
        case "dblclick-pixel": return "Double-clicking";
        case "select_option": return "Selecting option";
        default: return "Waiting";
      }
    }
  `, context);

  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);
  const helper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.ok(helper, 'renderer must install on 2.40 http://127.0.0.1 origin');

  function translateText(input, targetHelper = helper) {
    const span = new ElementNode('span');
    const text = new TextNode(input, span);
    span.appendChild(text);
    body.appendChild(span);
    targetHelper.refresh(dictionary);
    return text.data;
  }

  return { context, helper, ElementNode, body, translateText };
}

test('Antigravity 2.40.0 HTTP origin, browserAction Closure adapter, and new UI strings localize cleanly', () => {
  const f = createDomFixture('http:');
  try {
    // 1. Closure-compiled browserActionEntry adapter works in 2.40.0
    assert.equal(vm.runInContext('nativeBrowserAction240("open", { host: "example.com" })', f.context), '正在打开 example.com');
    assert.equal(vm.runInContext('nativeBrowserAction240("dblclick-pixel", {})', f.context), '正在双击');
    assert.equal(vm.runInContext('nativeBrowserAction240("select_option", {})', f.context), '正在选择选项');

    // 2. New 2.40.0 static strings
    assert.equal(f.translateText('Workspace Browser'), '工作区浏览器');
    assert.equal(f.translateText('Local Chrome'), '本地 Chrome');
    assert.equal(f.translateText('Checking Chrome profiles...'), '正在检查 Chrome 用户配置…');
    assert.equal(f.translateText('5-hour usage limit reached'), '已达到 5 小时用量上限');
    assert.equal(f.translateText('Higher limits on AI Pro'), '升级 AI Pro 获得更高额度');
    assert.equal(f.translateText('Take control'), '接管操作');
    assert.equal(f.translateText('Browser is working'), '浏览器正在运行');
    assert.equal(f.translateText('The browser session restarted; earlier tabs were closed.'), '浏览器会话已重启，之前的标签页已关闭。');
    assert.equal(f.translateText('Disabled by your organization'), '已被所属组织禁用');
    assert.equal(f.translateText('Installed plugins sync across your desktop and remote sessions.'), '已安装的插件会在桌面端与远程会话间同步。');
    assert.equal(f.translateText('Snooze conversation'), '稍后提醒此对话');
    assert.equal(f.translateText('Waiting on you'), '等待你的操作');
    assert.equal(f.translateText('Ready to review'), '待审阅');

    // 3. New 2.40.0 dynamic patterns
    assert.equal(
      f.translateText('Out of quota · resets in 2h 30m'),
      '额度已用尽 · 2小时 30分钟后恢复'
    );
    assert.equal(
      f.translateText('Imported 12 cookies from Chrome Work and reloaded github.com.'),
      '已从 Chrome Work 导入 12 个 Cookie，并已重新加载 github.com。'
    );
    assert.equal(
      f.translateText('No cookies found for github.com in Chrome.'),
      '在 Chrome 中找不到“github.com”的 Cookie。'
    );
    assert.equal(
      f.translateText('Until Tomorrow, 9:00 AM.'),
      '直到明天 9:00 AM'
    );
    assert.equal(
      f.translateText('Until Mon 9:00 AM.'),
      '直到周一 9:00 AM'
    );
    assert.equal(
      f.translateText('Allow stays disabled until the host verifies this app. You can wait, retry, or deny.'),
      '宿主应用完成验证前，暂不可点击“允许”。你可以等待、重试或拒绝。'
    );
    assert.equal(
      f.translateText('Couldn’t verify this app with Antigravity. Allow stays disabled — retry or deny.'),
      '无法通过 Antigravity 验证此应用，暂不可点击“允许”——请重试或拒绝。'
    );
    assert.equal(
      f.translateText('Live browser view unavailable: The browser has not started yet'),
      '实时浏览器视图不可用：浏览器尚未启动'
    );
    assert.equal(
      f.translateText('Show 3 more subagents'),
      '再显示 3 个子智能体'
    );
    assert.equal(
      f.translateText('Project Demo already exists for this folder. Would you like to continue using it or make a new one?'),
      '此文件夹已存在项目 Demo。要继续使用该项目，还是新建一个？'
    );
    assert.equal(
      f.translateText('Environment variable "PATH" is reserved by the system and cannot be used. Choose a different name.'),
      '环境变量“PATH”为系统保留，不能使用。请换一个名称。'
    );
    assert.equal(
      f.translateText('browser · paused'),
      '浏览器 · 已暂停'
    );
    assert.equal(
      f.translateText('Waiting for approval to run: npm test'),
      '正在等待你批准运行：npm test'
    );
    assert.equal(
      f.translateText('Waiting for approval to run (unsandboxed): rm -rf /tmp/foo'),
      '正在等待你批准在沙箱外运行：rm -rf /tmp/foo'
    );
    assert.equal(f.translateText('Question waiting'), '有问题待回答');
    assert.equal(f.translateText('Subagent needs approval'), '子智能体需要批准');
    assert.equal(f.translateText('Compacting'), '正在压缩上下文');
  } finally {
    f.helper.uninstall();
  }
});

test('2.40.0 zero-arg Yud() idle status hook and floating-composer-status NH persistKey localize task running', () => {
  const f = createDomFixture('http:');
  try {
    // Re-install with 2.40.0-style zero-arg Yud() and NH + I2 fixtures present in window
    f.helper.uninstall();
    vm.runInContext(`
      var React = {
        Fragment: Symbol.for('react.fragment'),
        createElement(type, props, ...children) { return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }; },
        cloneElement(node, props, ...children) { return { ...node, props: { ...node.props, ...(props || {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }; }
      };
      var F = React;
      var IdleCtx = { Provider: function(){} };
      function useContextMock() { return null; }
      F.useContext = useContextMock;
      var mockState = { d: 0, n: 1, c: 0, k: 0, l: "timer" };
      var Yud = () => {
        var { d, n, c, k, l } = mockState;
        var r = k > 0 ? k > 1 ? \`Waiting for \${k} timers\` : \`Waiting for \${l}\` : void 0;
        var z = [];
        r && z.push(r);
        var A = d + n;
        if (A > 0) {
          let B = d > 0, C = n > 0;
          z.push(\`\${A} \${B && C ? "subagents/tasks" : B ? d > 1 ? "subagents" : "subagent" : n > 1 ? "tasks" : "task"} running\`);
        }
        c > 0 && (d + n === 0 ? z.push(\`\${c} \${c > 1 ? "subagents" : "subagent"} blocked\`) : z.push(\`\${c} blocked\`));
        return { text: z.join(", "), mentionsSubagents: d + c > 0, mentionsTasks: n + k > 0, timerOnlyText: r };
      };
      var Xwd = () => {
        var { text: b, mentionsSubagents: c, mentionsTasks: d } = Yud();
        var ctx = (0, F.useContext)(IdleCtx);
        return F.createElement("div", { "data-testid": "idle-status-text", mentionsSubagents: c, mentionsTasks: d }, b || "Waiting for your approval");
      };
      // Minimal NH + I2 pair matching renderer.js prefixEntry/transitionEntry probes
      function NH(p) {
        return F.createElement(F.Fragment, null, F.createElement("span", { "data-persist": p.persistKey }, p.text));
      }
      function I2({ prefix: a, content: b, progressMessage: c, customTitle: d, tooltipText: f }) {
        return F.createElement("span", { title: f }, typeof a === "string" ? F.createElement(NH, { text: a }) : a, d ?? c ?? b);
      }
    `, f.context);
    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helper2 = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      assert.equal(vm.runInContext('Yud().text', f.context), '1 个任务运行中');
      assert.equal(vm.runInContext('Xwd().props.children', f.context), '1 个任务运行中');
      vm.runInContext('Object.assign(mockState, { d: 2, n: 0, c: 0, k: 0, l: "timer" });', f.context);
      assert.equal(vm.runInContext('Yud().text', f.context), '2 个子智能体运行中');
      vm.runInContext('Object.assign(mockState, { d: 0, n: 0, c: 0, k: 2, l: "timer" });', f.context);
      assert.equal(vm.runInContext('Yud().text', f.context), '正在等待 2 个倒计时');
      assert.equal(
        vm.runInContext('NH({ persistKey: "floating-composer-status-123", text: "1 task running" }).props.children.props.children', f.context),
        '1 个任务运行中'
      );
      assert.equal(
        vm.runInContext('NH({ persistKey: "floating-composer-status-123", text: "Compacting" }).props.children.props.children', f.context),
        '正在压缩上下文'
      );
    } finally {
      helper2.uninstall();
    }
  } finally {
    f.helper.uninstall();
  }
});

test('2.41.3 chrome.i18n.getMessage adapter uses zh-CN catalog + dictionary fallback and restores cleanly on uninstall', async () => {
  const f = createDomFixture('http:');
  try {
    f.helper.uninstall();
    const enMessages = {
      '100': { message: 'Microphone access for $HOST_NAME$ was denied.', placeholders: { HOST_NAME: { content: '$1' } } },
      '200': { message: 'Expand table' },
      '300': { message: 'Out of quota · resets in $1' },
      '400': { message: '{COUNT, plural, =1 {Preparing tool calls (#)} other {Preparing tool calls (#)}}' },
      '500': { message: '{COUNT, plural, =1 {# task running} other {# tasks running}}' },
    };
    const zhCatalog = {
      '100': { message: '$HOST_NAME$ 的麦克风访问权限已被拒绝。', placeholders: { HOST_NAME: { content: '$1' } } },
      '200': { message: 'Expand table' },
      '300': { message: 'Out of quota · resets in $1' },
      '400': { message: '{COUNT, plural, =1 {Preparing tool calls (#)} other {Preparing tool calls (#)}}' },
      '500': { message: '{COUNT, plural, =1 {# task running} other {# tasks running}}' },
    };
    f.context.fetch = async url => {
      assert.equal(url, '/i18n/zh-CN.json');
      return { ok: true, json: async () => zhCatalog };
    };
    f.context.chrome = {
      i18n: {
        getUILanguage: () => 'en',
        getMessage(id, subs) {
          const entry = enMessages[id];
          if (!entry) return '';
          const v = Array.isArray(subs) ? subs[0] : subs;
          return entry.message.replace('$HOST_NAME$', v ?? '').replace('$1', v ?? '');
        },
      },
    };
    const originalFn = f.context.chrome.i18n.getMessage;
    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helper2 = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      // Even synchronously before fetch resolves, ICU templates translate via i18n: overrides!
      assert.equal(
        f.context.chrome.i18n.getMessage('400'),
        '{COUNT, plural, =1 {正在准备工具调用 (#)} other {正在准备工具调用 (#)}}',
      );
      // Allow the mocked fetch promise microtask to settle
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(f.context.chrome.i18n.getMessage('100', ['devbox']), 'devbox 的麦克风访问权限已被拒绝。');
      assert.equal(f.context.chrome.i18n.getMessage('200'), '展开表格');
      assert.equal(f.context.chrome.i18n.getMessage('300', ['2h 30m']), '额度已用尽 · 2小时 30分钟后恢复');
      assert.equal(
        f.context.chrome.i18n.getMessage('400'),
        '{COUNT, plural, =1 {正在准备工具调用 (#)} other {正在准备工具调用 (#)}}',
      );
      assert.equal(
        f.context.chrome.i18n.getMessage('500'),
        '{COUNT, plural, =1 {# 个任务运行中} other {# 个任务运行中}}',
      );
      // Verify 2.41.3 step-plan-chip & preparing tool calls dynamic DOM rules
      assert.equal(f.translateText('3/6 steps', helper2), '已完成 3/6 步');
      assert.equal(f.translateText('1/7 steps · 2 failed · 1 skipped', helper2), '已完成 1/7 步 · 2 步失败 · 已跳过 1 步');
      assert.equal(f.translateText('Preparing tool calls (1)', helper2), '正在准备工具调用（1）');
      assert.equal(f.translateText('Worked for 6m · 2 updates', helper2), '耗时 6分钟 · 2 条更新');
    } finally {
      helper2.uninstall();
    }
    assert.strictEqual(f.context.chrome.i18n.getMessage, originalFn);
  } finally {
    f.helper.uninstall();
  }
});

test('earlyBoot prefetches /i18n/zh-CN.json before document.body exists and mounts on DOMContentLoaded', async () => {
  class TextNode {
    constructor(data, parent) {
      this.nodeType = 3;
      this.data = data;
      this.parentElement = parent;
      this.parentNode = parent;
      this.isConnected = true;
    }
    get firstChild() { return null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
  }
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
    get firstElementChild() { return this.childNodes.find(c => c.nodeType === 1) ?? null; }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches() { return false; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const documentElement = new ElementNode('html', { lang: 'en' });
  const listeners = new Map();
  let fetchCount = 0;
  let disconnectCount = 0;
  let takeRecordsCount = 0;
  let observerInstance = null;

  const doc = {
    readyState: 'loading',
    documentElement,
    body: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  class MutationObserver {
    constructor(cb) { this.cb = cb; observerInstance = this; }
    observe() { this.connected = true; }
    disconnect() { disconnectCount++; this.connected = false; }
    takeRecords() { takeRecordsCount++; return []; }
  }

  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1', href: 'http://127.0.0.1/' },
    electronNative: { getZoomLevel: () => 1 },
    nativeStorage: { getItems: async () => ({}) },
    document: doc,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Intl,
    fetch: async url => {
      fetchCount++;
      assert.equal(url, '/i18n/zh-CN.json');
      return { ok: true, json: async () => ({ '100': { message: '$HOST_NAME$ 已就绪', placeholders: { HOST_NAME: { content: '$1' } } } }) };
    },
    chrome: {
      i18n: {
        getMessage(id, subs) {
          if (id === '100') return `${Array.isArray(subs) ? subs[0] : subs} ready`;
          return '';
        },
      },
    },
  });
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; document.defaultView = globalThis;', context);

  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);
  const helper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.ok(helper, 'earlyBoot must not return null while document.readyState === loading and body is null');
  assert.equal(fetchCount, 1, 'earlyBoot must prefetch /i18n/zh-CN.json immediately');
  assert.equal(documentElement.getAttribute('lang'), 'zh-CN');

  // Simulate DOM ready with body and trigger DOMContentLoaded.
  const body = new ElementNode('body');
  const label = new ElementNode('span');
  const text = new TextNode('Settings', label);
  label.appendChild(text);
  body.appendChild(label);
  documentElement.appendChild(body);
  doc.body = body;
  doc.readyState = 'interactive';
  for (const fn of [...(listeners.get('DOMContentLoaded') ?? [])]) fn();

  assert.equal(fetchCount, 1, 'DOMContentLoaded must reuse prefetched /i18n/zh-CN.json without fetching twice');
  assert.equal(text.data, '设置');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(context.chrome.i18n.getMessage('100', ['devbox']), 'devbox 已就绪');

  // Small incremental mutation uses takeRecords() without disconnect/observe churn.
  const disconnectsBefore = disconnectCount;
  const takeRecordsBefore = takeRecordsCount;
  const incrementalSpan = new ElementNode('span');
  const incrementalText = new TextNode('Cancel', incrementalSpan);
  incrementalSpan.appendChild(incrementalText);
  body.appendChild(incrementalSpan);
  observerInstance.cb([{ type: 'childList', target: body, addedNodes: [incrementalSpan], removedNodes: [] }]);
  assert.equal(incrementalText.data, '取消');
  assert.equal(disconnectCount, disconnectsBefore, 'small incremental flush must not disconnect observer');
  assert.ok(takeRecordsCount > takeRecordsBefore, 'small incremental flush must drain mutations via takeRecords()');

  helper.uninstall();
  assert.equal(documentElement.getAttribute('lang'), 'en');
  assert.equal(text.data, 'Settings');
});

test('protected islands translate Computer Use and input status without bare p/:has(), while excluding terminal/diff/file outputs', () => {
  class TextNode {
    constructor(data, parent) {
      this.nodeType = 3;
      this.data = data;
      this.parentElement = parent;
      this.parentNode = parent;
      this.isConnected = true;
    }
    get firstChild() { return null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
  }
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
      this.value = attrs.value ?? '';
    }
    get id() { return this.getAttribute('id') ?? ''; }
    get className() { return this.getAttribute('class') ?? ''; }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
    get firstElementChild() { return this.childNodes.find(c => c.nodeType === 1) ?? null; }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    get textContent() { return this.childNodes.map(c => c.nodeType === 3 ? c.data : c.textContent).join(''); }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches(selector) {
      if (selector.includes(':has(')) throw new Error('must not use :has() selector: ' + selector);
      return selector.split(',').some(raw => {
        const branch = raw.trim();
        if (!branch) return false;
        const parts = branch.replace(/\s*>\s*/g, ' > ').split(/\s+/);
        const simple = (el, part) => {
          if (!el || el.nodeType !== 1) return false;
          if (part.includes(':not(') || part.includes(':is(')) return false;
          const tag = part.match(/^[a-z][\w-]*/i)?.[0];
          if (tag && el.tagName !== tag.toUpperCase()) return false;
          for (const [, id] of part.matchAll(/#([\w-]+)/g)) if (el.id !== id) return false;
          for (const [, cls] of part.matchAll(/\.([\w-]+)/g)) if (!el.className.split(/\s+/).includes(cls)) return false;
          for (const [, key, op, val] of part.matchAll(/\[([\w-]+)(?:([~*^]?)=["']?([^\]"']*)["']?)?\]/g)) {
            if (!el.hasAttribute(key)) return false;
            const actual = el.getAttribute(key);
            if (op === '' && val !== undefined && actual !== val) return false;
            if (op === '~' && !actual.split(/\s+/).includes(val)) return false;
            if (op === '*' && !actual.includes(val)) return false;
            if (op === '^' && !actual.startsWith(val)) return false;
          }
          return true;
        };
        let el = this, idx = parts.length - 1;
        if (!simple(el, parts[idx--])) return false;
        while (idx >= 0) {
          const direct = parts[idx] === '>';
          if (direct) idx--;
          el = el.parentElement;
          while (el && !simple(el, parts[idx])) {
            if (direct) return false;
            el = el.parentElement;
          }
          if (!el) return false;
          idx--;
        }
        return true;
      });
    }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      for (const child of this.children) {
        if (child.matches(selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  }

  const body = new ElementNode('body');
  const html = new ElementNode('html');
  html.appendChild(body);

  // Authored article containing: ordinary prose <p>, Computer Use card, and input status div.
  const article = new ElementNode('div', { role: 'article' });
  const proseP = new ElementNode('p');
  const proseText = new TextNode('Settings', proseP);
  proseP.appendChild(proseText);

  const cuCard = new ElementNode('div');
  const cuP = new ElementNode('p');
  const cuPromptText = new TextNode('Allow Computer Use to use "TextEdit"?', cuP);
  cuP.appendChild(cuPromptText);
  const cuForm = new ElementNode('form');
  const cuSelect = new ElementNode('select', { id: 'scope' });
  const cuOpt = new ElementNode('option', { value: 'once' });
  const cuOptText = new TextNode('Allow once', cuOpt);
  cuOpt.appendChild(cuOptText);
  cuSelect.appendChild(cuOpt);
  cuForm.appendChild(cuSelect);
  cuCard.appendChild(cuP);
  cuCard.appendChild(cuForm);

  const inputStatus = new ElementNode('div', { class: 'select-none' });
  const inputStatusText = new TextNode('Waiting for user input', inputStatus);
  const volatileSpan = new ElementNode('span', { 'data-screenshot-volatile': '' });
  inputStatus.appendChild(inputStatusText);
  inputStatus.appendChild(volatileSpan);

  article.appendChild(proseP);
  article.appendChild(cuCard);
  article.appendChild(inputStatus);

  // Terminal / diff / file outputs must stay completely untranslated (both text & attributes).
  const termOut = new ElementNode('div', { 'data-testid': 'my-terminal-output', title: 'Settings' });
  const termSpan = new ElementNode('span', { title: 'Settings' });
  const termText = new TextNode('Settings', termSpan);
  termSpan.appendChild(termText);
  termOut.appendChild(termSpan);

  const diffOut = new ElementNode('div', { 'data-testid': 'my-diff-content' });
  const diffSpan = new ElementNode('span', { title: 'Cancel' });
  const diffText = new TextNode('Cancel', diffSpan);
  diffSpan.appendChild(diffText);
  diffOut.appendChild(diffSpan);

  body.appendChild(article);
  body.appendChild(termOut);
  body.appendChild(diffOut);

  const doc = {
    documentElement: html,
    body,
    querySelector: sel => html.querySelector(sel),
    querySelectorAll: sel => html.querySelectorAll(sel),
  };
  class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    electronNative: { getZoomLevel: () => 1 },
    nativeStorage: { getItems: async () => ({}) },
    document: doc,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Intl,
  });
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; document.defaultView = globalThis;', context);
  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);
  const helper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  try {
    assert.equal(proseText.data, 'Settings', 'ordinary prose <p> inside [role="article"] must stay untranslated');
    assert.equal(cuPromptText.data, '是否允许电脑操作功能使用“TextEdit”？');
    assert.equal(cuOptText.data, '仅允许一次');
    assert.equal(inputStatusText.data, '等待用户输入');
    assert.equal(termText.data, 'Settings', 'terminal-output text must stay untranslated');
    assert.equal(termSpan.getAttribute('title'), 'Settings', 'terminal-output attributes must stay untranslated');
    assert.equal(diffText.data, 'Cancel', 'diff-content text must stay untranslated');
    assert.equal(diffSpan.getAttribute('title'), 'Cancel', 'diff-content attributes must stay untranslated');
  } finally {
    helper.uninstall();
  }
});

test('chrome.i18n static cache serves fast O(1) hits, respects escapeLt, and updates on refresh', async () => {
  const f = createDomFixture('http:');
  try {
    f.helper.uninstall();
    const enMessages = {
      '10': { message: 'Settings' },
      '11': { message: 'Use <tag>' },
      '12': { message: 'Open $1' },
    };
    const zhCatalog = {
      '10': { message: '设置' },
      '11': { message: '使用 <tag>' },
      '12': { message: '打开 $1' },
    };
    f.context.fetch = async () => ({ ok: true, json: async () => zhCatalog });
    f.context.chrome = {
      i18n: {
        getMessage(id, subs) {
          const entry = enMessages[id];
          if (!entry) return '';
          const v = Array.isArray(subs) ? subs[0] : subs;
          return entry.message.replace('$1', v ?? '');
        },
      },
    };
    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helper2 = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(f.context.chrome.i18n.getMessage('10'), '设置');
      assert.equal(f.context.chrome.i18n.getMessage('11'), '使用 <tag>');
      assert.equal(f.context.chrome.i18n.getMessage('11', undefined, { escapeLt: true }), '使用 &lt;tag>');
      assert.equal(f.context.chrome.i18n.getMessage('12', ['demo.ts']), '打开 demo.ts');
      // Refreshing dictionary with an i18n override rebuilds static cache cleanly.
      helper2.refresh({ ...dictionary, strings: { ...(dictionary.strings || dictionary), 'i18n:设置': '偏好设置' } });
      assert.equal(f.context.chrome.i18n.getMessage('10'), '偏好设置');
    } finally {
      helper2.uninstall();
    }
  } finally {
    f.helper.uninstall();
  }
});

test('AI streaming characterData mutations reuse persistent streamAllowedCache and invalidate on structural changes', () => {
  class TextNode {
    constructor(data, parent) {
      this.nodeType = 3;
      this.data = data;
      this.parentElement = parent;
      this.parentNode = parent;
      this.isConnected = true;
    }
    get firstChild() { return null; }
    get nextSibling() { return null; }
  }
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
      this.closestCalls = 0;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() {
      const siblings = this.parentNode?.childNodes ?? [];
      const idx = siblings.indexOf(this);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    }
    get firstElementChild() { return this.childNodes.find(c => c.nodeType === 1) ?? null; }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches(selector) {
      return selector.split(',').some(raw => {
        const part = raw.trim();
        if (part === '[role="article"]') return this.getAttribute('role') === 'article';
        if (part === 'div.select-none') return this.tagName === 'DIV' && (this.getAttribute('class') || '').split(/\s+/).includes('select-none');
        return false;
      });
    }
    closest(selector) {
      this.closestCalls++;
      for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const html = new ElementNode('html', { lang: 'en' });
  const body = new ElementNode('body');
  html.appendChild(body);
  const article = new ElementNode('div', { role: 'article' });
  const proseP = new ElementNode('p');
  const proseText = new TextNode('Settings', proseP);
  proseP.appendChild(proseText);
  article.appendChild(proseP);
  body.appendChild(article);

  let observerInstance = null;
  class MutationObserver {
    constructor(cb) { this.cb = cb; observerInstance = this; }
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const doc = { documentElement: html, body, querySelector: () => null, querySelectorAll: () => [] };
  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    electronNative: { getZoomLevel: () => 1 },
    nativeStorage: { getItems: async () => ({}) },
    document: doc,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Intl,
  });
  vm.runInContext('globalThis.window = globalThis; globalThis.top = globalThis; document.defaultView = globalThis;', context);
  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);
  const helper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  try {
    // Prime streamAllowedCache with first characterData mutation.
    proseText.data = 'Settings';
    observerInstance.cb([{ type: 'characterData', target: proseText }]);
    assert.equal(proseText.data, 'Settings');

    // Subsequent 50 streaming characterData mutations must hit streamAllowedCache with 0 closest() calls.
    const callsAfterFirst = proseP.closestCalls;
    for (let i = 0; i < 50; i++) {
      proseText.data = `Settings ${i}`;
      observerInstance.cb([{ type: 'characterData', target: proseText }]);
    }
    assert.equal(proseP.closestCalls, callsAfterFirst, 'streamed characterData mutations must reuse streamAllowedCache with zero closest() walks');

    // Structural change (moving proseP out of article) invalidates streamAllowedCache so UI translates again.
    article.childNodes = [];
    body.appendChild(proseP);
    proseText.data = 'Settings';
    observerInstance.cb([{ type: 'childList', target: body, addedNodes: [proseP], removedNodes: [] }]);
    assert.equal(proseText.data, '设置', 'structural mutation must invalidate streamAllowedCache');
  } finally {
    helper.uninstall();
  }
});

test('symbol cache accelerates warm boot, survives uninstall, and falls back on version or signature mismatch', () => {
  const storage = new Map();
  let mainScriptSrc = '/main.js?v=hash1';

  class TextNode {
    constructor(data, parent) {
      this.nodeType = 3;
      this.data = data;
      this.parentElement = parent;
      this.parentNode = parent;
      this.isConnected = true;
    }
    get firstChild() { return null; }
    get nextSibling() { return null; }
  }
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() { return null; }
    get firstElementChild() { return this.childNodes.find(c => c.nodeType === 1) ?? null; }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches() { return false; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const html = new ElementNode('html', { lang: 'en' });
  const body = new ElementNode('body');
  html.appendChild(body);
  const doc = {
    documentElement: html,
    body,
    querySelector: sel => sel === 'script[src*="/main.js"]' && mainScriptSrc
      ? { getAttribute: attr => attr === 'src' ? mainScriptSrc : null }
      : null,
    querySelectorAll: () => [],
  };
  class MutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  }
  const localStorageMock = {
    getItem: key => storage.has(key) ? storage.get(key) : null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: key => storage.delete(key),
  };

  let unrelatedGetterHits = 0;
  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1' },
    electronNative: { getZoomLevel: () => 1, showContextMenu: items => items },
    nativeStorage: { getItems: async () => ({}) },
    localStorage: localStorageMock,
    document: doc,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Intl,
  });
  vm.runInContext(`
    globalThis.window = globalThis;
    globalThis.top = globalThis;
    document.defaultView = globalThis;
    var React = {
      Fragment: Symbol.for('react.fragment'),
      createElement(type, props, ...children) {
        return { $$typeof: Symbol.for('react.element'), type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
      },
      isValidElement(v) { return Boolean(v && v.$$typeof === Symbol.for('react.element')); },
      cloneElement(v, props) { return { ...v, props: { ...v.props, ...(props || {}) } }; }
    };
    var ReactDOM = { createRoot() { return { render() {}, unmount() {} }; } };
    function NativeQuotaRing(p) {
      const remainingFraction = p.remainingFraction;
      return React.createElement('div', { 'data-testid': 'quota-progress-circle' }, remainingFraction);
    }
    var StartCascadeSchema = {
      kind: 'message',
      typeName: 'exa.language_server_pb.StartCascadeRequest',
      fields: [{ localName: 'trajectoryType', enum: { values: [{ localName: 'SIDE_QUESTION', number: 7 }] } }]
    };
    function openNativeMenu(items) { return window.electronNative.showContextMenu(items); }
    function nativeBrowserAction(action, b) {
      switch (action) {
        case "open": return (a = b?.host) ? "Opening "+a : "Opening page";
        case "back": return "Going back";
        case "forward": return "Going forward";
        case "dblclick-pixel": return "Double-clicking";
        case "select_option": return "Selecting option";
        default: return "Waiting";
      }
    }
    function nativeResultView() {
      return React.createElement('div', null,
        React.createElement('button', null, null, 'Show JavaScript Result'),
        React.createElement('p', null, 'No Javascript Result Output'));
    }
  `, context);

  // Add an unrelated window property with a getter trap to prove warm boot does NOT scan all window keys.
  Object.defineProperty(context, '__unrelatedTrap', {
    enumerable: true,
    configurable: true,
    get() { unrelatedGetterHits++; return () => 'noop'; },
  });

  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);

  // 1. Cold boot populates __agh_symbol_cache_v1
  const coldHelper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.equal(coldHelper.status().symbolCacheHit, false);
  assert.equal(coldHelper.status().statusAdapters, 2);
  assert.equal(coldHelper.status().nativeMenuAdapters, 1);
  assert.equal(vm.runInContext('nativeBrowserAction("forward", {})', context), '正在前进');
  assert.equal(vm.runInContext('nativeResultView().props.children[0].props.children[1]', context), '显示 JavaScript 结果');
  const cachedRaw = storage.get('__agh_symbol_cache_v1');
  assert.ok(cachedRaw, 'cold boot must write symbol cache to localStorage');
  const cachedObj = JSON.parse(cachedRaw);
  assert.ok(cachedObj.key.startsWith('/main.js?v=hash1|'));
  assert.equal(cachedObj.counts.status, 2);
  assert.equal(cachedObj.counts.menu, 1);
  assert.equal(cachedObj.counts.ring, 1);
  assert.equal(cachedObj.counts.ctxO, 1);

  // 2. uninstall() preserves symbol cache and restores originals
  coldHelper.uninstall();
  assert.ok(storage.has('__agh_symbol_cache_v1'), 'uninstall must preserve symbol cache for subsequent reloads');
  assert.equal(vm.runInContext('nativeBrowserAction("forward", {})', context), 'Going forward');

  // 3. Warm boot hits cache and skips scanning unrelated window keys
  const hitsBeforeWarm = unrelatedGetterHits;
  const warmHelper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.equal(warmHelper.status().symbolCacheHit, true);
  assert.equal(unrelatedGetterHits, hitsBeforeWarm, 'warm boot must not iterate unrelated window properties');
  assert.equal(warmHelper.status().statusAdapters, 2);
  assert.equal(warmHelper.status().nativeMenuAdapters, 1);
  assert.equal(vm.runInContext('nativeBrowserAction("forward", {})', context), '正在前进');
  assert.equal(vm.runInContext('nativeResultView().props.children[0].props.children[1]', context), '显示 JavaScript 结果');
  assert.equal(warmHelper.refresh(dictionary).statusAdapters, 2);
  warmHelper.uninstall();

  // 4. Version change (/main.js?v=hash2) invalidates cache and refreshes it
  mainScriptSrc = '/main.js?v=hash2';
  const v2Helper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.equal(v2Helper.status().symbolCacheHit, false);
  assert.equal(v2Helper.status().statusAdapters, 2);
  assert.ok(JSON.parse(storage.get('__agh_symbol_cache_v1')).key.startsWith('/main.js?v=hash2|'));
  v2Helper.uninstall();

  // 5. Signature mismatch on same bundle key triggers clean rollback & cold fallback
  const originalBrowserAction = context.nativeBrowserAction;
  vm.runInContext(`
    function nativeBrowserAction() { return "changed signature"; }
    function relocatedBrowserAction(action, b) {
      switch (action) {
        case "open": return (a = b?.host) ? "Opening "+a : "Opening page";
        case "back": return "Going back";
        case "forward": return "Going forward";
        case "dblclick-pixel": return "Double-clicking";
        case "select_option": return "Selecting option";
        default: return "Waiting";
      }
    }
  `, context);
  const fallbackHelper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.equal(fallbackHelper.status().symbolCacheHit, false, 'signature mismatch must roll back and fall back to cold scan');
  assert.equal(fallbackHelper.status().statusAdapters, 2);
  assert.equal(vm.runInContext('relocatedBrowserAction("forward")', context), '正在前进');
  assert.equal(vm.runInContext('nativeBrowserAction()', context), 'changed signature', 'rolled-back non-matching function must stay untouched');
  const repaired = JSON.parse(storage.get('__agh_symbol_cache_v1'));
  assert.ok(repaired.f.includes('relocatedBrowserAction'), 'fallback must update cache with newly discovered symbol');
  fallbackHelper.uninstall();

  // 6. Graceful fallback when no /main.js script tag or localStorage throws
  context.nativeBrowserAction = originalBrowserAction;
  mainScriptSrc = null;
  const noScriptHelper = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
  assert.equal(noScriptHelper.status().symbolCacheHit, false);
  assert.equal(noScriptHelper.status().statusAdapters, 2);
  noScriptHelper.uninstall();
});

test('marketplace lazy loading triggers __aghRequestMarketplace once and mergeStrings updates renderer & statusFormatters', () => {
  const f = createDomFixture('http:');
  try {
    f.helper.uninstall();
    const slimStrings = Object.fromEntries(
      Object.entries(dictionary.strings).filter(([k]) => !k.startsWith('marketplace:'))
    );
    const slimDict = { ...dictionary, strings: slimStrings };
    const pluginId = 'antigravity-plugins-official/plugin/firebase';
    const mpKeyName = `marketplace:${pluginId}:name:Firebase`;
    const mpKeyDesc = `marketplace:${pluginId}:description:Build with Firebase`;

    const requests = [];
    f.context.__aghRequestMarketplace = arg => requests.push(arg);
    vm.runInContext(`
      var React = {
        Fragment: Symbol.for('react.fragment'),
        createElement(type, props, ...children) {
          return { $$typeof: Symbol.for('react.element'), type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
        },
        isValidElement(v) { return Boolean(v && v.$$typeof === Symbol.for('react.element')); },
        cloneElement(v, props) { return { ...v, props: { ...v.props, ...(props || {}) } }; }
      };
      function CustomizationCard(props) {
        return React.createElement("div", { "data-testid": "customization-card", "data-card-name": props.name }, props.name, props.description);
      }
      function MarketplaceCatalog({ catalogEntries }) {
        return React.createElement('div', { 'data-testid': 'customizations-marketplace' },
          catalogEntries.map(e => React.createElement(CustomizationCard, {
            search: { marketplace: 'antigravity-plugins-official', id: e.id },
            name: e.name,
            description: e.description,
          })));
      }
    `, f.context);

    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helperSlim = install(slimDict, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      // Non-marketplace usage must NOT trigger lazy marketplace fetch (keep slimDict active).
      helperSlim.refresh(slimDict);
      assert.equal(requests.length, 0);

      // First marketplace render triggers __aghRequestMarketplace('') once.
      const card1 = vm.runInContext(`MarketplaceCatalog({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] }).props.children[0]`, f.context);
      assert.equal(card1.props.name, 'Firebase');
      assert.equal(requests.length, 1);
      assert.equal(requests[0], '');

      // Repeated marketplace query before mergeStrings arrives does NOT spam __aghRequestMarketplace.
      vm.runInContext(`MarketplaceCatalog({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] })`, f.context);
      assert.equal(requests.length, 1);

      // mergeStrings supports both plain dict and { strings: ... } wrapper and updates statusFormatters + DOM.
      helperSlim.mergeStrings({ [mpKeyName]: 'Firebase 插件' });
      helperSlim.mergeStrings({ strings: { [mpKeyDesc]: '使用 Firebase 构建应用' } });

      const card2 = vm.runInContext(`MarketplaceCatalog({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] }).props.children[0]`, f.context);
      assert.equal(card2.props.name, 'Firebase 插件');
      assert.equal(card2.props.description, '使用 Firebase 构建应用');
      assert.equal(requests.length, 1);
    } finally {
      helperSlim.uninstall();
    }

    // Full dictionary containing marketplace: keys must NEVER call __aghRequestMarketplace.
    requests.length = 0;
    const helperFull = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      vm.runInContext(`MarketplaceCatalog({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] })`, f.context);
      assert.equal(requests.length, 0, 'full dictionary already containing marketplace:* must make zero lazy requests');
    } finally {
      helperFull.uninstall();
    }
  } finally {
    f.helper.uninstall();
  }
});

test('curated i18n overrides clean up untranslated English and stiff machine translations in zh-CN.json', async () => {
  const f = createDomFixture('http:');
  try {
    f.helper.uninstall();
    const zhCatalog = {
      '1': { message: 'Enjoy the reset!' },
      '2': { message: 'Default Plugins' },
      '3': { message: 'Loading PDF viewer' },
      '4': { message: 'Skill（$COUNT$）', placeholders: { COUNT: { content: '$1' } } },
      '5': { message: '子代理' },
      '6': { message: '活跃 Skill' },
      '7': { message: '管理 Hook' },
      '8': { message: 'Sidecar' },
      '9': { message: '支线提问' },
      '10': { message: '自定义边栏' },
      '11': { message: '储备重置' },
      '12': { message: '模型配额' },
      '13': { message: '产物查看器' },
    };
    f.context.fetch = async () => ({ ok: true, json: async () => zhCatalog });
    f.context.chrome = {
      i18n: {
        getMessage(id, subs) {
          const entry = zhCatalog[id];
          if (!entry) return '';
          const v = Array.isArray(subs) ? subs[0] : subs;
          return entry.message.replace('$COUNT$', v ?? '');
        },
      },
    };
    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helper2 = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: false });
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(f.context.chrome.i18n.getMessage('1'), '额度已重置，祝使用愉快！');
      assert.equal(f.context.chrome.i18n.getMessage('2'), '默认插件');
      assert.equal(f.context.chrome.i18n.getMessage('3'), '正在加载 PDF 查看器');
      assert.equal(f.context.chrome.i18n.getMessage('4', ['5']), '技能（5）');
      assert.equal(f.context.chrome.i18n.getMessage('5'), '子智能体');
      assert.equal(f.context.chrome.i18n.getMessage('6'), '已启用的技能');
      assert.equal(f.context.chrome.i18n.getMessage('7'), '管理钩子');
      assert.equal(f.context.chrome.i18n.getMessage('8'), '辅助任务');
      assert.equal(f.context.chrome.i18n.getMessage('9'), '临时问题');
      assert.equal(f.context.chrome.i18n.getMessage('10'), '自定义侧边栏');
      assert.equal(f.context.chrome.i18n.getMessage('11'), '已存重置次数');
      assert.equal(f.context.chrome.i18n.getMessage('12'), '模型额度');
      assert.equal(f.context.chrome.i18n.getMessage('13'), '交付物查看器');
    } finally {
      helper2.uninstall();
    }
  } finally {
    f.helper.uninstall();
  }
});

test('symbol cache rollback with fallbackTitles preserves sideQuestionSupported and ignores unrelated memo components', () => {
  const storage = new Map();
  class ElementNode {
    constructor(tagName, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.attributesMap = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = true;
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() { return null; }
    appendChild(child) { child.parentElement = this; child.parentNode = this; this.childNodes.push(child); return child; }
    hasAttribute(name) { return this.attributesMap.has(name); }
    getAttribute(name) { return this.attributesMap.get(name) ?? null; }
    setAttribute(name, value) { this.attributesMap.set(name, String(value)); }
    removeAttribute(name) { this.attributesMap.delete(name); }
    matches() { return false; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }
  const html = new ElementNode('html', { lang: 'en' });
  const body = new ElementNode('body');
  html.appendChild(body);
  const doc = {
    documentElement: html,
    body,
    querySelector: sel => sel === 'script[src*="/main.js"]' ? { getAttribute: attr => attr === 'src' ? '/main.js?v=fb1' : null } : null,
    querySelectorAll: () => [],
  };
  class MutationObserver { observe() {} disconnect() {} takeRecords() { return []; } }
  const localStorageMock = {
    getItem: key => storage.has(key) ? storage.get(key) : null,
    setItem: (key, val) => storage.set(key, String(val)),
    removeItem: key => storage.delete(key),
  };
  const context = vm.createContext({
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/' },
    electronNative: { getZoomLevel: () => 1, showContextMenu: items => items },
    nativeStorage: { getItems: async () => ({}) },
    localStorage: localStorageMock,
    document: doc,
    MutationObserver,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    queueMicrotask: fn => fn(),
    setTimeout,
    clearTimeout,
    console,
    URL,
    Intl,
  });
  vm.runInContext(`
    globalThis.window = globalThis;
    globalThis.top = globalThis;
    document.defaultView = globalThis;
    var React = {
      Fragment: Symbol.for('react.fragment'),
      createElement(type, props, ...children) {
        return { $$typeof: Symbol.for('react.element'), type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
      },
      isValidElement(v) { return Boolean(v && v.$$typeof === Symbol.for('react.element')); },
      cloneElement(v, props) { return { ...v, props: { ...v.props, ...(props || {}) } }; }
    };
    var StartCascadeSchema = {
      kind: 'message',
      typeName: 'exa.language_server_pb.StartCascadeRequest',
      fields: [{ localName: 'trajectoryType', enum: { values: [{ localName: 'SIDE_QUESTION', number: 7 }] } }]
    };
    const UnrelatedMemo = {
      $$typeof: Symbol.for('react.memo'),
      type: function UnrelatedMemoInner() { return React.createElement('span', null, 'hello'); }
    };
    function UnrelatedHost() { return React.createElement(UnrelatedMemo, null); }
    function openNativeMenu(items) { return window.electronNative.showContextMenu(items); }
  `, context);

  const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, context);

  // 1. Cold boot with unrelated memo host and fallbackTitles: true
  const cold = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: true });
  assert.equal(cold.status().symbolCacheHit, false);
  assert.equal(cold.status().chineseTitles?.sideQuestionSupported, true);
  cold.uninstall();

  // 2. Warm boot hits cache even though UnrelatedHost -> UnrelatedMemo exists on the page
  const warm = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: true });
  assert.equal(warm.status().symbolCacheHit, true, 'unrelated memo component must not break warm boot cache hit');
  assert.equal(warm.status().chineseTitles?.sideQuestionSupported, true);
  warm.uninstall();

  // 3. Relocate StartCascadeSchema to a new key so warm probe misses it and rolls back to cold scan;
  //    sideQuestionSupported MUST remain true after rollback + cold fallback!
  vm.runInContext(`
    var RelocatedStartCascadeSchema = StartCascadeSchema;
    StartCascadeSchema = { kind: 'other', typeName: 'stale' };
  `, context);
  const rolledBack = install(dictionary, { contextOverridesEnabled: false, fallbackTitles: true });
  assert.equal(rolledBack.status().symbolCacheHit, false, 'stale schema must roll back to cold scan');
  assert.equal(rolledBack.status().chineseTitles?.sideQuestionSupported, true, 'fallbackTitles rollback must preserve sideQuestionSupported');
  rolledBack.uninstall();
});

test('marketplace route pre-warms, mergeStrings refreshes mounted marketplace fiber/DOM, and stopped guards block post-uninstall calls', () => {
  const f = createDomFixture('http:');
  try {
    f.helper.uninstall();
    const slimStrings = Object.fromEntries(
      Object.entries(dictionary.strings).filter(([k]) => !k.startsWith('marketplace:'))
    );
    const slimDict = { ...dictionary, strings: slimStrings };
    const pluginId = 'antigravity-plugins-official/plugin/firebase';
    const mpKeyName = `marketplace:${pluginId}:name:Firebase`;
    const mpKeyDesc = `marketplace:${pluginId}:description:Build with Firebase`;

    // 1. Pre-warm on /customizations route when binding is attached; do NOT lock when missing.
    f.context.location.pathname = '/customizations/marketplaces/antigravity-plugins-official';
    delete f.context.__aghRequestMarketplace;
    vm.runInContext(`
      var React = {
        Fragment: Symbol.for('react.fragment'),
        createElement(type, props, ...children) {
          return { $$typeof: Symbol.for('react.element'), type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } };
        },
        isValidElement(v) { return Boolean(v && v.$$typeof === Symbol.for('react.element')); },
        cloneElement(v, props) { return { ...v, props: { ...v.props, ...(props || {}) } }; }
      };
      function CustomizationCardLate(props) {
        return React.createElement("div", { "data-testid": "customization-card", "data-card-name": props.name }, props.name, props.description);
      }
      function MarketplaceCatalogLate({ catalogEntries }) {
        return React.createElement('div', { 'data-testid': 'customizations-marketplace' },
          catalogEntries.map(e => React.createElement(CustomizationCardLate, {
            search: { marketplace: 'antigravity-plugins-official', id: e.id },
            name: e.name,
            description: e.description,
          })));
      }
    `, f.context);

    const install = vm.runInContext(`(${rendererSource.trim().replace(/;\s*$/, '')})`, f.context);
    const helperLateBinding = install(slimDict, { contextOverridesEnabled: false, fallbackTitles: false });
    const requests = [];
    // Query while binding is still missing must NOT lock out future requests.
    vm.runInContext(`MarketplaceCatalogLate({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] })`, f.context);
    assert.equal(requests.length, 0);
    // Binding arrives AFTER start() and first query; next marketplace query immediately fetches!
    f.context.__aghRequestMarketplace = arg => requests.push(arg);
    vm.runInContext(`MarketplaceCatalogLate({ catalogEntries: [{ id: '${pluginId}', name: 'Firebase', description: 'Build with Firebase' }] })`, f.context);
    assert.deepEqual(requests, [''], 'missing binding must not lock out subsequent marketplace fetch');
    helperLateBinding.uninstall();

    // Now start() on /customizations route with binding ready -> pre-warms immediately.
    requests.length = 0;
    const helper = install(slimDict, { contextOverridesEnabled: false, fallbackTitles: false });
    assert.deepEqual(requests, [''], 'start() on /customizations route must pre-warm marketplace strings');

    // Mount a mock marketplace card with both an owning class Fiber (forceUpdate) and memoizedProps.search
    const cardEl = f.context.document.createElement('div');
    cardEl.setAttribute('data-testid', 'customization-card');
    const nameEl = f.context.document.createElement('span');
    const nameText = { nodeType: 3, data: 'Firebase', parentElement: nameEl, parentNode: nameEl, isConnected: true };
    nameEl.childNodes.push(nameText);
    const descEl = f.context.document.createElement('p');
    const descText = { nodeType: 3, data: 'Build with Firebase', parentElement: descEl, parentNode: descEl, isConnected: true };
    descEl.childNodes.push(descText);
    cardEl.appendChild(nameEl);
    cardEl.appendChild(descEl);
    f.body.appendChild(cardEl);

    let forceUpdates = 0;
    const ownerFiber = { stateNode: { forceUpdate() { forceUpdates++; } }, return: null };
    const cardFiber = {
      memoizedProps: {
        search: { marketplace: 'antigravity-plugins-official', id: pluginId },
        name: 'Firebase',
        description: 'Build with Firebase',
      },
      return: ownerFiber,
    };
    cardEl.__reactFiber$test = cardFiber;
    const origQueryAll = f.body.querySelectorAll;
    // Also add a plain card WITHOUT any __reactFiber$ to verify no crash when Fiber is absent.
    const plainCardEl = f.context.document.createElement('div');
    plainCardEl.setAttribute('data-testid', 'customization-card');
    f.body.querySelectorAll = selector => selector.includes('customization-card') ? [cardEl, plainCardEl] : [];

    helper.mergeStrings({ [mpKeyName]: 'Firebase 插件', [mpKeyDesc]: '使用 Firebase 构建应用' });
    assert.equal(forceUpdates, 1, 'mergeStrings with marketplace:* must trigger forceUpdate on owning Fiber');
    assert.equal(nameText.data, 'Firebase 插件', 'mounted official marketplace card name must update immediately');
    assert.equal(descText.data, '使用 Firebase 构建应用', 'mounted official marketplace card description must update immediately');

    // Uninstall restores DOM and blocks late mergeStrings() / refresh() via stopped guard.
    const entriesBeforeUninstall = helper.status().entries;
    helper.uninstall();
    f.body.querySelectorAll = origQueryAll;
    assert.equal(nameText.data, 'Firebase', 'uninstall must restore localized marketplace card text');
    assert.equal(helper.status().active, false);

    const afterMerge = helper.mergeStrings({ 'Late Post-Uninstall Key': '不应写入' });
    assert.equal(afterMerge.active, false);
    assert.equal(afterMerge.entries, entriesBeforeUninstall, 'mergeStrings after uninstall must be a no-op');

    const afterRefresh = helper.refresh({ strings: { 'Only Key': '不应覆盖' } });
    assert.equal(afterRefresh.active, false);
    assert.equal(afterRefresh.entries, entriesBeforeUninstall, 'refresh after uninstall must be a no-op');
    assert.equal(forceUpdates, 1, 'stopped helper must not trigger React updates');
  } finally {
    f.helper.uninstall();
  }
});
