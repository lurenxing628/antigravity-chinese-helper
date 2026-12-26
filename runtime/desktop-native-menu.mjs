// This function is serialized into the helper-owned Electron main process.
export function installDesktopNativeMenus({app, Menu}, translate) {
  const prototype = Menu?.prototype;
  const original = prototype?._getLabelForCommandId;
  if (typeof original !== 'function') return { refresh() {}, restore() {} };

  const menus = new WeakMap();
  let cachedAppName = null;
  function getApplicationName() {
    if (cachedAppName === null) {
      const name = app.getName?.();
      if (typeof name === 'string' && name) cachedAppName = name;
      else return name ?? '';
    }
    return cachedAppName;
  }
  function remember(menu, scope) {
    if (!menu || menus.get(menu) === scope) return;
    menus.set(menu, scope);
    if (scope) {
      for (const item of menu.items ?? []) remember(item.submenu, scope);
    }
  }
  function menuScope(menu) {
    if (menus.has(menu)) return menus.get(menu);
    let scope = null;
    if (menu === Menu.getApplicationMenu()) scope = 'application';
    else if (app.isReady() && menu === app.dock?.getMenu()) scope = 'dock';
    else if (menu.items?.some(item => item.id === 'running-agents')) scope = 'tray';
    if (scope) remember(menu, scope);
    else if (app.isReady()) menus.set(menu, null);
    return scope;
  }

  function copy(key) {
    return translate('desktop-native:menu:' + key);
  }
  function labelForCommand(id) {
    const label = original.call(this, id);
    const scope = menuScope(this);
    if (!scope || !label) return label;
    if (scope === 'tray') {
      const item = this.commandsMap?.[id];
      if (item?.id === 'running-agents') {
        const count = /^(\d+) agents? running$/.exec(label)?.[1];
        if (count !== undefined) return copy('{count} agents running')?.replace('{count}', () => count) ?? label;
      }
      // Computer-use row labels are agent/app names followed by a native
      // status. Keep the names verbatim and localize just the status.
      if (item?.enabled === false || item?.submenu) {
        const marker = label.lastIndexOf(' · ');
        if (marker >= 0) {
          const status = copy('computer-status:' + label.slice(marker + 3));
          return status ? label.slice(0, marker + 3) + status : label;
        }
      }
    }
    const applicationName = getApplicationName();
    if (applicationName && label.endsWith(applicationName)) {
      for (const prefix of ['About', 'Hide', 'Quit', 'Open']) {
        if (label === `${prefix} ${applicationName}`) {
          return copy(prefix + ' {app}')?.replace('{app}', () => applicationName) ?? label;
        }
      }
    }
    // Electron asks for the title at render time. MenuItem.label remains the
    // official value, including the updater's label-to-action lookup.
    return copy(label) ?? label;
  }
  prototype._getLabelForCommandId = labelForCommand;

  function refresh() {
    if (!app.isReady()) return;
    const appMenu = Menu.getApplicationMenu();
    const dockMenu = app.dock?.getMenu();
    if (appMenu) {
      remember(appMenu, 'application');
      Menu.setApplicationMenu(appMenu);
    }
    if (dockMenu) {
      remember(dockMenu, 'dock');
      app.dock.setMenu(dockMenu);
    }
  }
  return {
    refresh,
    restore() {
      if (prototype._getLabelForCommandId !== labelForCommand) return;
      prototype._getLabelForCommandId = original;
      refresh();
    },
  };
}
