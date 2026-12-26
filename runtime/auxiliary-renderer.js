(function installAuxiliaryChinese(kind, dictionary) {
  'use strict';
  const earlyBoot = !document.body && document.readyState === 'loading' && typeof document.addEventListener === 'function';
  if (!document.body && !earlyBoot) return null;

  // These are direct text children of UI-owned slots. The host prompt, password
  // field, QR payload, error details, links and app-supplied names stay opaque.
  const selectors = {
    wizard: 'title, #step-setup .text, #step-ask h1, #step-ask p, #step-ask label > span, #btn-skip',
    hud: 'title, #status, #stop, #resume, #agents .stop-agent, #agents .stopped-tag, #agents .agent .text',
    ssh: 'p.context, #title, #retry, #long, #cancel, #continue',
    disconnected: 'title, body > h1, body > p:last-of-type, .buttons > a.button',
    passkeys: 'title, .sheet-title, .mechanism-header, .mechanism-desc, .cancel-btn',
  };
  const selector = selectors[kind];
  if (!selector) return null;
  const fixedAttribute = {
    wizard: {selector:'#step-ask img[alt]', name:'alt', original:'Antigravity Icon'},
    hud: {selector:'#resume[title]', name:'title', original:'Let agents use this Mac again. The stopped task does not restart.'},
  }[kind];
  let strings = dictionary.strings || dictionary;
  const records = new Map();
  let originalLanguage;
  let langApplied = false;
  function ensureLanguage() {
    if (langApplied || !document.documentElement) return;
    originalLanguage = document.documentElement.getAttribute('lang');
    document.documentElement.lang = 'zh-CN';
    langApplied = true;
  }
  const exact = text => Object.hasOwn(strings, 'aux-ui:' + text) ? strings['aux-ui:' + text] : text;
  function format(key, value, original) {
    const text = exact(key);
    return text === key ? original : text.replace('{value}', () => value);
  }
  const templates = {
    hud:['AGY working in {value} (background)', '{value} AGY agents working', '{value} agents stopped'],
    ssh:['Current password for {value}', 'New password for {value}', 'Confirm new password for {value}', 'Passphrase for {value}',
      'PIN for {value}', 'Password for {value}', 'Verification code for {value}', 'Sign in to {value}'],
    disconnected:['Restarting the Antigravity server on {value}…', 'Reconnecting to {value}…', 'Disconnected from {value}',
      'Agents keep running on {value} unless its server stopped.', 'Its server on {value} stopped, and its agents with it.',
      'Its agents on {value} stopped with it.', 'Agents keep running on {value}.'],
    passkeys:['Scan this QR code with the camera on the device that has your passkey for {value}'],
  };
  const parsedTemplates = (templates[kind] || [])
    .slice()
    .sort((a, b) => b.length - a.length)
    .map(key => {
      const [prefix, suffix] = key.split('{value}');
      return [key, prefix, suffix, prefix.length + suffix.length];
    });
  function translate(raw) {
    if (kind === 'hud') {
      const row = /^Agent: ([\s\S]+) · ([\s\S]+) · (stopped|paused|foreground|background)$/.exec(raw);
      if (row) return format('Agent: {value}', row[1], 'Agent: ' + row[1]) + ' · ' + row[2] + ' · ' + exact(row[3]);
      const withStopped = /^(.+) \(\+(\d+) stopped\)$/.exec(raw);
      if (withStopped) return translate(withStopped[1]) + format(' (+{value} stopped)', withStopped[2], raw.slice(withStopped[1].length));
    }
    const direct = exact(raw);
    if (direct !== raw) return direct;
    for (const [key, prefix, suffix, minLength] of parsedTemplates) {
      if (raw.length > minLength && raw.startsWith(prefix) && raw.endsWith(suffix)) {
        return format(key, raw.slice(prefix.length, raw.length - suffix.length), raw);
      }
    }
    return raw;
  }
  let attributeRecord;
  let uninstalled = false;
  let applyScheduled = false;
  let observing = false;
  let needFullScan = false;
  let needAttrCheck = false;
  let needPrune = false;
  const dirtyElements = new Set();
  const dirtySubtrees = new Set();
  const enqueueMicrotask = typeof queueMicrotask === 'function'
    ? queueMicrotask
    : callback => Promise.resolve().then(callback);
  function translateElement(element) {
    if (!element?.childNodes) return;
    for (const node of element.childNodes) {
      if (node.nodeType !== 3) continue;
      const record = records.get(node);
      const raw = record && record.translated === node.data ? record.original : node.data;
      const trimmed = raw.trim();
      const translated = trimmed ? raw.replace(trimmed, () => translate(trimmed)) : raw;
      if (translated !== node.data) node.data = translated;
      if (translated === raw) records.delete(node);
      else records.set(node, {original:raw, translated});
    }
  }
  function applyFixedAttribute() {
    if (!fixedAttribute) return;
    const {selector: attrSelector, name, original} = fixedAttribute;
    const element = document.querySelector(attrSelector);
    const current = element?.getAttribute(name);
    const previous = attributeRecord?.element === element ? attributeRecord?.translated : undefined;
    if (element && (current === original || current === previous)) {
      const translated = exact(original);
      if (translated !== current) element.setAttribute(name, translated);
      attributeRecord = {element, translated};
    }
  }
  function apply(forceFull = false) {
    if (uninstalled) return;
    ensureLanguage();
    if (!document.documentElement) return;
    let full = forceFull || needFullScan;
    const checkAttr = full || needAttrCheck;
    const prune = full || needPrune;
    needFullScan = false;
    needAttrCheck = false;
    needPrune = false;
    if (!full && (dirtyElements.size > 0 || dirtySubtrees.size > 0)) {
      const visited = new Set();
      for (const element of dirtyElements) {
        if (!element || element.nodeType !== 1) continue;
        if (typeof element.matches !== 'function') { full = true; break; }
        if (!visited.has(element) && element.matches(selector)) {
          visited.add(element);
          translateElement(element);
        }
      }
      if (!full) {
        for (const root of dirtySubtrees) {
          if (!root || root.nodeType !== 1) continue;
          if (typeof root.matches !== 'function') { full = true; break; }
          if (!visited.has(root) && root.matches(selector)) {
            visited.add(root);
            translateElement(root);
          }
          if (typeof root.querySelectorAll === 'function' && (root.childElementCount === undefined || root.childElementCount > 0)) {
            for (const match of root.querySelectorAll(selector)) {
              if (!visited.has(match)) {
                visited.add(match);
                translateElement(match);
              }
            }
          }
        }
      }
    } else if (!full && !checkAttr && !prune) {
      full = true;
    }
    dirtyElements.clear();
    dirtySubtrees.clear();
    if (full) {
      for (const element of document.querySelectorAll(selector)) {
        translateElement(element);
      }
    }
    if (checkAttr || full) applyFixedAttribute();
    if (prune || full) {
      for (const node of records.keys()) if (!node.isConnected) records.delete(node);
    }
    observer.takeRecords?.();
  }
  function scheduleApply(mutations) {
    if (uninstalled) return;
    if (!Array.isArray(mutations) || mutations.length === 0) {
      needFullScan = true;
    } else if (!needFullScan) {
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          const parent = mutation.target?.parentNode;
          if (parent && parent.nodeType === 1) dirtyElements.add(parent);
          else needFullScan = true;
        } else if (mutation.type === 'childList') {
          if (mutation.target?.nodeType === 1) dirtyElements.add(mutation.target);
          if (mutation.addedNodes) {
            for (const added of mutation.addedNodes) {
              if (added.nodeType === 1) dirtySubtrees.add(added);
              else if (added.nodeType === 3 && added.parentNode?.nodeType === 1) dirtyElements.add(added.parentNode);
            }
          }
          if (mutation.removedNodes?.length) needPrune = true;
          if (fixedAttribute) needAttrCheck = true;
        } else if (mutation.type === 'attributes') {
          if (fixedAttribute) needAttrCheck = true;
        }
        if (dirtyElements.size + dirtySubtrees.size > 32) {
          needFullScan = true;
          break;
        }
      }
    }
    if (applyScheduled) return;
    applyScheduled = true;
    enqueueMicrotask(() => {
      applyScheduled = false;
      if (!uninstalled) apply(false);
    });
  }
  const observer = new MutationObserver(scheduleApply);
  function startObserving() {
    if (observing || uninstalled) return;
    const target = document.documentElement || (typeof document === 'object' ? document : null);
    if (!target) return;
    observing = true;
    const options = {childList:true, characterData:true, subtree:true};
    if (fixedAttribute) {
      options.attributes = true;
      options.attributeFilter = [fixedAttribute.name];
    }
    observer.observe(target, options);
  }
  let domReadyListener = null;
  ensureLanguage();
  startObserving();
  if (document.body) {
    apply(true);
  } else if (earlyBoot) {
    domReadyListener = () => {
      domReadyListener = null;
      if (uninstalled) return;
      ensureLanguage();
      startObserving();
      apply(true);
    };
    document.addEventListener('DOMContentLoaded', domReadyListener, {once:true});
  }
  return {
    version:'1', refresh(next) { strings = next.strings || next; apply(true); },
    uninstall() {
      uninstalled = true;
      if (domReadyListener && typeof document.removeEventListener === 'function') {
        document.removeEventListener('DOMContentLoaded', domReadyListener);
        domReadyListener = null;
      }
      observer.disconnect();
      for (const [node, record] of records) if (node.data === record.translated) node.data = record.original;
      records.clear();
      if (attributeRecord) {
        const {name, original} = fixedAttribute;
        const {element, translated} = attributeRecord;
        if (element.getAttribute(name) === translated && translated !== original) element.setAttribute(name, original);
        attributeRecord = undefined;
      }
      if (langApplied && document.documentElement?.lang === 'zh-CN') {
        if (originalLanguage === null) document.documentElement.removeAttribute('lang');
        else document.documentElement.lang = originalLanguage;
      }
    },
  };
})
