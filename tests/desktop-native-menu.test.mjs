import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installDesktopNativeMenus } from '../runtime/desktop-native-menu.mjs';
import { installDesktopNativeUi } from '../runtime/desktop-native-ui.mjs';

test('native menus localize display without changing action labels, state or unrelated menus', async () => {
  class Menu {
    constructor(items) {
      this.items = items;
      this.commandsMap = Object.fromEntries(items.map((item, index) => [index, item]));
    }
    _getLabelForCommandId(id) { return this.commandsMap[id]?.label ?? ''; }
    static getApplicationMenu() { return application; }
    static setApplicationMenu(menu) { application = menu; applied.push(menu); }
  }
  const applied = [];
  const selected = [];
  const actions = {
    'Check for Updates':() => selected.push('check'),
    'Restart to Update':() => selected.push('install'),
  };
  const update = {id:'check-for-updates', label:'Check for Updates', click:item => actions[item.label]?.()};
  const appSection = new Menu([update]);
  let application = new Menu([{label:'Antigravity', submenu:appSection}]);
  let dockMenu = new Menu([{label:'New Window', accelerator:'Shift+Cmd+N'}]);
  const app = {
    isReady:() => true,
    whenReady:() => Promise.resolve(),
    getName:() => 'Antigravity',
    dock: {
      getMenu:() => dockMenu,
      setMenu(menu) { dockMenu = menu; applied.push(menu); },
    },
  };
  const count = {id:'running-agents', label:'No agents running', enabled:false};
  const trayGroup = new Menu([{label:'Review in Hub'}]);
  const tray = new Menu([count, {label:'Case file — TextEdit · Needs confirmation', submenu:trayGroup}, {label:'Stop all desktop agents'}]);
  const unrelated = new Menu([{label:'New Window'}]);
  const dictionary = {
    'desktop-native:menu:Check for Updates':'检查更新',
    'desktop-native:menu:Restart to Update':'重启以更新',
    'desktop-native:menu:New Window':'新建窗口',
    'desktop-native:menu:No agents running':'没有智能体正在运行',
    'desktop-native:menu:{count} agents running':'{count} 个智能体正在运行',
    'desktop-native:menu:computer-status:Needs confirmation':'等待确认',
    'desktop-native:menu:Review in Hub':'在主窗口中查看',
    'desktop-native:menu:Stop all desktop agents':'停止全部桌面代理',
  };
  // The inspector receives the functions' source and no module bindings.
  const installUi = vm.runInNewContext(`(${installDesktopNativeUi})`);
  const installMenus = vm.runInNewContext(`(${installDesktopNativeMenus})`);
  const original = Menu.prototype._getLabelForCommandId;
  const ui = installUi({app, Menu}, dictionary, installMenus, () => () => applied.push('dialogs restored'));
  await app.whenReady();
  assert.deepEqual(applied, [application, dockMenu]);
  assert.equal(dockMenu._getLabelForCommandId(0), '新建窗口');
  assert.equal(dockMenu.items[0].accelerator, 'Shift+Cmd+N');
  assert.equal(unrelated._getLabelForCommandId(0), 'New Window');
  assert.equal(appSection._getLabelForCommandId(0), '检查更新');
  update.click(update);
  update.label = 'Restart to Update';
  assert.equal(appSection._getLabelForCommandId(0), '重启以更新');
  update.click(update);
  assert.deepEqual(selected, ['check', 'install']);
  assert.equal(tray._getLabelForCommandId(0), '没有智能体正在运行');
  count.label = '1 agent running';
  assert.equal(tray._getLabelForCommandId(0), '1 个智能体正在运行');
  assert.equal(tray._getLabelForCommandId(1), 'Case file — TextEdit · 等待确认');
  assert.equal(trayGroup._getLabelForCommandId(0), '在主窗口中查看');
  assert.equal(tray._getLabelForCommandId(2), '停止全部桌面代理');
  assert.equal(count.enabled, false);
  ui.refresh({...dictionary, 'desktop-native:menu:Restart to Update':'重启安装更新'});
  assert.equal(appSection._getLabelForCommandId(0), '重启安装更新');
  ui.uninstall();
  assert.deepEqual(applied.slice(-3), ['dialogs restored', application, dockMenu]);
  assert.equal(Menu.prototype._getLabelForCommandId, original);
  assert.equal(appSection._getLabelForCommandId(0), 'Restart to Update');
});

test('native menus negatively cache non-target menus and cache app.getName()', async () => {
  let appMenuLookups = 0;
  let dockMenuLookups = 0;
  let appNameCalls = 0;
  let itemScans = 0;

  class Menu {
    constructor(items) {
      this.items = items;
      this.commandsMap = Object.fromEntries(items.map((item, index) => [index, item]));
    }
    _getLabelForCommandId(id) { return this.commandsMap[id]?.label ?? ''; }
    static getApplicationMenu() { appMenuLookups++; return application; }
    static setApplicationMenu(menu) { application = menu; }
  }
  const appSection = new Menu([{ label: 'Quit Antigravity' }, { label: 'Hide Antigravity' }]);
  let application = new Menu([{ label: 'Antigravity', submenu: appSection }]);
  const dockMenu = new Menu([{ label: 'New Window' }]);
  const app = {
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    getName: () => { appNameCalls++; return 'Antigravity'; },
    dock: {
      getMenu: () => { dockMenuLookups++; return dockMenu; },
      setMenu() {},
    },
  };
  const unrelatedItems = [{ label: 'Cut' }, { label: 'Copy' }, { label: 'Paste' }];
  const unrelated = new Menu(unrelatedItems);
  unrelated.items = new Proxy(unrelatedItems, {
    get(target, prop, receiver) {
      if (prop === 'some') itemScans++;
      return Reflect.get(target, prop, receiver);
    },
  });

  const dictionary = {
    'desktop-native:menu:Quit {app}': '退出 {app}',
    'desktop-native:menu:Hide {app}': '隐藏 {app}',
  };
  const installUi = vm.runInNewContext(`(${installDesktopNativeUi})`);
  const installMenus = vm.runInNewContext(`(${installDesktopNativeMenus})`);
  const ui = installUi({ app, Menu }, dictionary, installMenus, () => () => {});
  await app.whenReady();

  // First lookup probes and negatively caches unrelated menu; subsequent lookups hit WeakMap(null).
  const baseAppLookups = appMenuLookups;
  const baseDockLookups = dockMenuLookups;
  assert.equal(unrelated._getLabelForCommandId(0), 'Cut');
  assert.equal(unrelated._getLabelForCommandId(1), 'Copy');
  assert.equal(unrelated._getLabelForCommandId(2), 'Paste');
  assert.equal(itemScans, 1, 'non-target menu items must only be scanned once');
  assert.equal(appMenuLookups - baseAppLookups, 1, 'non-target menu must not re-query application menu');
  assert.equal(dockMenuLookups - baseDockLookups, 1, 'non-target menu must not re-query dock menu');

  // app.getName() is cached across repeated command label lookups.
  assert.equal(appSection._getLabelForCommandId(0), '退出 Antigravity');
  assert.equal(appSection._getLabelForCommandId(1), '隐藏 Antigravity');
  assert.equal(appNameCalls, 1, 'app.getName() must be cached after first call');

  ui.uninstall();
});
