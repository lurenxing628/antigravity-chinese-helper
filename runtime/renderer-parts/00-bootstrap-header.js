(function installAntigravityChinese(dictionary, runtimeOptions) {
  'use strict';
  if ((location.protocol !== 'https:' && location.protocol !== 'http:') || location.hostname !== '127.0.0.1' || window.top !== window) return null;
  if (typeof window.electronNative?.getZoomLevel !== 'function' || typeof window.nativeStorage?.getItems !== 'function') return null;
  // Support early document-start injection during loading so /i18n/zh-CN.json
  // can be prefetched before DOMContentLoaded; reject empty non-loading docs.
  const earlyBoot = !document.documentElement || !document.body;
  if (earlyBoot && (document.readyState !== 'loading' || typeof document.addEventListener !== 'function')) return null;
  window.__antigravityChineseHelper?.uninstall?.();

  const VERSION = '0.3.61';
  let strings, translationIndex;
  setStrings(dictionary);
  let stopped = false;
  let flushTask = null;
  let cleanupTimer = null;
  let batches = 0;
