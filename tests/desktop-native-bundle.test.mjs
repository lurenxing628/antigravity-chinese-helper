import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { unwrapDesktopMainBundle, unwrapDesktopMainBundleBuffer, installDesktopMainBundle } from '../runtime/desktop-native-bundle.mjs';
import { installDesktopNativeUi } from '../runtime/desktop-native-ui.mjs';

test('unwrapDesktopMainBundle strips only the 2.39 Closure IIFE wrapper and leaves 2.38 or non-strict bundles intact', () => {
  const wrapped = `(function(){'use strict';var a=1;function Wrd(){return"Working"}}).call(this);\n`;
  const unwrapped = unwrapDesktopMainBundle(wrapped);
  assert.equal(unwrapped.changed, true);
  assert.equal(unwrapped.source, `'use strict';var a=1;function Wrd(){return"Working"}\n`);

  const plain238 = `'use strict';var a=1;function Wrd(){return"Working"}\n`;
  assert.deepEqual(unwrapDesktopMainBundle(plain238), { source: plain238, changed: false });

  const nonStrict = `(function(){var a=1;}).call(this);`;
  assert.deepEqual(unwrapDesktopMainBundle(nonStrict), { source: nonStrict, changed: false });
});

test('installDesktopMainBundle redirects only loopback main.js scripts, serves unwrapped JS, and cleans up on restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bundle-test-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  let upstream;
  let restore;
  try {
    execFileSync('/usr/bin/openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1',
    ], { stdio: 'ignore' });
    const wrappedJs = `(function(){'use strict';function Wrd(){return"Working"}}).call(this);\n`;
    upstream = createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
      if (req.url === '/main.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(wrappedJs);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const lsPort = upstream.address().port;

    let installedFilter = null;
    let installedHandler = null;
    const electron = {
      app: { isReady: () => true, whenReady: () => Promise.resolve() },
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest(filterOrNull, handler) {
              if (filterOrNull === null) {
                installedFilter = null;
                installedHandler = null;
              } else {
                installedFilter = filterOrNull;
                installedHandler = handler;
              }
            },
          },
        },
      },
    };
    const requireFn = createRequire(import.meta.url);
    // Run serialized just like backend-launch.mjs does inside Electron's main process.
    const serializedInstall = vm.runInNewContext(`(${installDesktopMainBundle})`, { Buffer, URL });
    restore = serializedInstall(electron, requireFn);

    assert.deepEqual(JSON.parse(JSON.stringify(installedFilter)), {
      urls: [
        'https://127.0.0.1:*/main.js*',
        'http://127.0.0.1:*/main.js*',
        'https://127.0.0.1:*/i18n/en.json*',
        'http://127.0.0.1:*/i18n/en.json*',
      ],
    });
    assert.equal(typeof installedHandler, 'function');

    // Non-script or unrelated URLs pass through untouched.
    const untouched = await new Promise(resolve => installedHandler(
      { url: `https://127.0.0.1:${lsPort}/main.js`, resourceType: 'xhr' }, resolve));
    assert.deepEqual(JSON.parse(JSON.stringify(untouched)), {});
    const external = await new Promise(resolve => installedHandler(
      { url: 'https://example.com/main.js', resourceType: 'script' }, resolve));
    assert.deepEqual(JSON.parse(JSON.stringify(external)), {});

    // Main bundle script redirects to the local unwrapper proxy and returns unwrapped JS.
    const redirected = await new Promise(resolve => installedHandler(
      { url: `https://127.0.0.1:${lsPort}/main.js`, resourceType: 'script' }, resolve));
    assert.match(redirected.redirectURL, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/bundle-main\?scheme=https&port=\d+$/);

    const response = await fetch(redirected.redirectURL);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(response.headers.get('access-control-allow-origin'), `https://127.0.0.1:${lsPort}`);
    assert.equal(await response.text(), `'use strict';function Wrd(){return"Working"}\n`);

    // Invalid token or scheme is rejected.
    const badUrl = redirected.redirectURL.replace(/\/[0-9a-f]{32}\//, '/00000000000000000000000000000000/');
    assert.equal((await fetch(badUrl)).status, 404);
    const badSchemeUrl = redirected.redirectURL.replace('scheme=https', 'scheme=ftp');
    assert.equal((await fetch(badSchemeUrl)).status, 404);

    restore();
    restore = null;
    assert.equal(installedFilter, null);
    assert.equal(installedHandler, null);
  } finally {
    restore?.();
    upstream?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installDesktopMainBundle supports Antigravity 2.40+ HTTP loopback main.js', async () => {
  const wrappedJs = `(function(){'use strict';function Wrd(){return"Working"}}).call(this);\n`;
  let upstream;
  let restore;
  try {
    upstream = createHttpServer((req, res) => {
      if (req.url === '/main.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(wrappedJs);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const lsPort = upstream.address().port;

    let installedHandler = null;
    const electron = {
      app: { isReady: () => true, whenReady: () => Promise.resolve() },
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest(filterOrNull, handler) {
              installedHandler = filterOrNull === null ? null : handler;
            },
          },
        },
      },
    };
    const requireFn = createRequire(import.meta.url);
    const serializedInstall = vm.runInNewContext(`(${installDesktopMainBundle})`, { Buffer, URL });
    restore = serializedInstall(electron, requireFn);

    const redirected = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/main.js`, resourceType: 'script' }, resolve));
    assert.match(redirected.redirectURL, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/bundle-main\?scheme=http&port=\d+$/);

    const response = await fetch(redirected.redirectURL);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), `http://127.0.0.1:${lsPort}`);
    assert.equal(await response.text(), `'use strict';function Wrd(){return"Working"}\n`);
  } finally {
    restore?.();
    upstream?.close();
  }
});

test('installDesktopMainBundle handles Antigravity 2.41+ versioned main.js?v= and i18n/en.json?v= redirect with fallback', async () => {
  const wrappedJs = `(function(){'use strict';function YGc(){return"quota-progress-circle"}}).call(this);\n`;
    const zhCatalog = JSON.stringify({
      '100': { message: '已汉化消息' },
      '3801948519340837677': { message: '{COUNT, plural, =1 {Preparing tool calls (#)} other {Preparing tool calls (#)}}' },
    });
    const enCatalog = JSON.stringify({ '100': { message: 'English message' } });
    const i18nOverrides = {
      'i18n:{COUNT, plural, =1 {Preparing tool calls (#)} other {Preparing tool calls (#)}}':
        '{COUNT, plural, =1 {正在准备工具调用 (#)} other {正在准备工具调用 (#)}}',
    };
  let serveZh = true;
  let upstream;
  let restore;
  try {
    upstream = createHttpServer((req, res) => {
      if (req.url === '/main.js?v=6fc52447') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(wrappedJs);
      } else if (req.url === '/i18n/zh-CN.json?v=6fc52447' && serveZh) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(zhCatalog);
      } else if (req.url === '/i18n/en.json?v=6fc52447') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(enCatalog);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const lsPort = upstream.address().port;

    let installedHandler = null;
    const electron = {
      app: { isReady: () => true, whenReady: () => Promise.resolve() },
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest(filterOrNull, handler) {
              installedHandler = filterOrNull === null ? null : handler;
            },
          },
        },
      },
    };
    const requireFn = createRequire(import.meta.url);
    const serializedInstall = vm.runInNewContext(`(${installDesktopMainBundle})`, { Buffer, URL });
    restore = serializedInstall(electron, requireFn, key => i18nOverrides[key]);

    // Must NOT intercept source maps or sibling files.
    const mapRes = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/main.js.map`, resourceType: 'script' }, resolve));
    assert.deepEqual(JSON.parse(JSON.stringify(mapRes)), {});

    // Versioned main.js?v=... is redirected and unwrapped.
    const redirectedJs = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/main.js?v=6fc52447`, resourceType: 'script' }, resolve));
    assert.match(redirectedJs.redirectURL, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/bundle-main\?scheme=http&port=\d+&path=%2Fmain\.js%3Fv%3D6fc52447$/);
    const jsResp = await fetch(redirectedJs.redirectURL);
    assert.equal(jsResp.status, 200);
    assert.equal(jsResp.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(await jsResp.text(), `'use strict';function YGc(){return"quota-progress-circle"}\n`);

    // Versioned /i18n/en.json?v=... redirects to zh-CN.json with credentials-compatible CORS headers.
    const redirectedI18n = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/i18n/en.json?v=6fc52447`, resourceType: 'xhr' }, resolve));
    assert.match(redirectedI18n.redirectURL, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/i18n\/zh-CN\.json\?scheme=http&port=\d+&q=%3Fv%3D6fc52447$/);
    const zhResp = await fetch(redirectedI18n.redirectURL);
    assert.equal(zhResp.status, 200);
    assert.equal(zhResp.headers.get('access-control-allow-origin'), `http://127.0.0.1:${lsPort}`);
    assert.equal(zhResp.headers.get('access-control-allow-credentials'), 'true');
    const parsedZh = await zhResp.json();
    assert.equal(parsedZh['100'].message, '已汉化消息');
    assert.equal(
      parsedZh['3801948519340837677'].message,
      '{COUNT, plural, =1 {正在准备工具调用 (#)} other {正在准备工具调用 (#)}}',
    );

    // Rejects path traversal attempts.
    const badPath = redirectedJs.redirectURL.replace(/path=[^&]+/, 'path=%2Fetc%2Fpasswd');
    assert.equal((await fetch(badPath)).status, 404);
  } finally {
    restore?.();
    upstream?.close();
  }
});

test('installDesktopMainBundle caches localized i18n catalogs and desktop-native-ui refresh invalidates the cache', async () => {
  let upstreamHits = 0;
  let upstream;
  let ui;
  try {
    upstream = createHttpServer((req, res) => {
      if (req.url === '/i18n/zh-CN.json?v=1') {
        upstreamHits++;
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ '1': { message: 'Original English' } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const lsPort = upstream.address().port;

    let installedHandler = null;
    const electron = {
      app: { isReady: () => true, whenReady: () => Promise.resolve() },
      dialog: {},
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest(filterOrNull, handler) {
              installedHandler = filterOrNull === null ? null : handler;
            },
          },
        },
      },
    };
    const requireFn = createRequire(import.meta.url);
    const serializedUi = vm.runInNewContext(`(${installDesktopNativeUi})`, { console });
    const serializedBundle = vm.runInNewContext(`(${installDesktopMainBundle})`, { Buffer, URL });
    ui = serializedUi(
      electron,
      { 'i18n:Original English': '首次汉化' },
      () => ({ refresh() {}, restore() {} }),
      () => () => {},
      serializedBundle,
      requireFn,
    );

    const redirected = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/i18n/en.json?v=1`, resourceType: 'xhr' }, resolve));
    const first = await (await fetch(redirected.redirectURL)).json();
    const second = await (await fetch(redirected.redirectURL)).json();
    assert.equal(first['1'].message, '首次汉化');
    assert.equal(second['1'].message, '首次汉化');
    assert.equal(upstreamHits, 1, 'second fetch should hit in-memory catalog cache');

    ui.refresh({ 'i18n:Original English': '刷新后汉化' });
    const third = await (await fetch(redirected.redirectURL)).json();
    assert.equal(third['1'].message, '刷新后汉化');
    assert.equal(upstreamHits, 2, 'refresh(next) must invalidate cached catalog');
  } finally {
    ui?.uninstall();
    upstream?.close();
  }
});

test('unwrapDesktopMainBundleBuffer strips wrapper via zero-copy Buffer.subarray', () => {
  const withNewline = Buffer.from(`(function(){'use strict';var a="中文";function Wrd(){}}).call(this);\n`, 'utf8');
  const res1 = unwrapDesktopMainBundleBuffer(withNewline);
  assert.equal(res1.changed, true);
  assert.equal(res1.chunks.length, 2);
  assert.strictEqual(res1.chunks[0].buffer, withNewline.buffer, 'inner slice must share underlying ArrayBuffer (zero-copy)');
  assert.strictEqual(res1.chunks[1].buffer, withNewline.buffer, 'trailing whitespace slice must share underlying ArrayBuffer');
  assert.equal(Buffer.concat(res1.chunks, res1.byteLength).toString('utf8'), `'use strict';var a="中文";function Wrd(){}\n`);

  const noNewline = Buffer.from(`(function(){"use strict";var b=2;}).call(this);`, 'utf8');
  const res2 = unwrapDesktopMainBundleBuffer(noNewline);
  assert.equal(res2.changed, true);
  assert.equal(res2.chunks.length, 1);
  assert.strictEqual(res2.chunks[0].buffer, noNewline.buffer);
  assert.equal(res2.chunks[0].toString('utf8'), `"use strict";var b=2;`);

  const plain = Buffer.from(`'use strict';var a=1;\n`, 'utf8');
  const res3 = unwrapDesktopMainBundleBuffer(plain);
  assert.equal(res3.changed, false);
  assert.strictEqual(res3.chunks[0], plain);
});

test('installDesktopMainBundle supports gzip upstream responses and ETag/304 revalidation across catalog refreshes', async () => {
  const wrappedJs = `(function(){'use strict';function Zzz(){return"你好"}}).call(this);\n`;
  const gzippedJs = gzipSync(Buffer.from(wrappedJs, 'utf8'));
  const gzippedZh = gzipSync(Buffer.from(JSON.stringify({ '1': { message: 'Original English' } }), 'utf8'));
  let seenAcceptEncodings = [];
  let upstream;
  let ui;
  try {
    upstream = createHttpServer((req, res) => {
      seenAcceptEncodings.push(req.headers['accept-encoding']);
      if (req.url === '/main.js?v=gz1') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Encoding': 'gzip',
          'ETag': 'W/"upstream-gz1"',
        });
        res.end(gzippedJs);
      } else if (req.url === '/i18n/zh-CN.json?v=gz1') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Encoding': 'gzip',
        });
        res.end(gzippedZh);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const lsPort = upstream.address().port;

    let installedHandler = null;
    const electron = {
      app: { isReady: () => true, whenReady: () => Promise.resolve() },
      dialog: {},
      session: {
        defaultSession: {
          webRequest: {
            onBeforeRequest(filterOrNull, handler) {
              installedHandler = filterOrNull === null ? null : handler;
            },
          },
        },
      },
    };
    const requireFn = createRequire(import.meta.url);
    const serializedUi = vm.runInNewContext(`(${installDesktopNativeUi})`, { console });
    const serializedBundle = vm.runInNewContext(`(${installDesktopMainBundle})`, { Buffer, URL });
    ui = serializedUi(
      electron,
      { 'i18n:Original English': '首版汉化' },
      () => ({ refresh() {}, restore() {} }),
      () => () => {},
      serializedBundle,
      requireFn,
    );

    // 1. Gzipped main.js is decompressed, unwrapped, and tagged with ETag; If-None-Match returns 304.
    const jsRedirect = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/main.js?v=gz1`, resourceType: 'script' }, resolve));
    const jsResp1 = await fetch(jsRedirect.redirectURL);
    assert.equal(jsResp1.status, 200);
    assert.equal(await jsResp1.text(), `'use strict';function Zzz(){return"你好"}\n`);
    const jsEtag = jsResp1.headers.get('etag');
    assert.ok(jsEtag && jsEtag.includes('upstream-gz1'), 'main.js response must include ETag derived from upstream');

    const jsResp304 = await fetch(jsRedirect.redirectURL, { headers: { 'If-None-Match': jsEtag } });
    assert.equal(jsResp304.status, 304);
    assert.equal(await jsResp304.text(), '');
    assert.equal(jsResp304.headers.get('access-control-allow-origin'), `http://127.0.0.1:${lsPort}`);

    // 2. Gzipped /i18n/zh-CN.json supports no-cache + ETag + 304, and invalidates ETag on refresh().
    const i18nRedirect = await new Promise(resolve => installedHandler(
      { url: `http://127.0.0.1:${lsPort}/i18n/en.json?v=gz1`, resourceType: 'xhr' }, resolve));
    const i18nResp1 = await fetch(i18nRedirect.redirectURL);
    assert.equal(i18nResp1.status, 200);
    assert.equal(i18nResp1.headers.get('cache-control'), 'no-cache');
    const i18nEtag1 = i18nResp1.headers.get('etag');
    assert.ok(i18nEtag1, 'i18n response must include ETag');
    assert.equal((await i18nResp1.json())['1'].message, '首版汉化');

    const i18nResp304 = await fetch(i18nRedirect.redirectURL, { headers: { 'If-None-Match': i18nEtag1 } });
    assert.equal(i18nResp304.status, 304);
    assert.equal(i18nResp304.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(await i18nResp304.text(), '');

    ui.refresh({ 'i18n:Original English': '新版汉化' });
    const i18nResp2 = await fetch(i18nRedirect.redirectURL, { headers: { 'If-None-Match': i18nEtag1 } });
    assert.equal(i18nResp2.status, 200, 'stale ETag after dictionary refresh must return fresh 200');
    assert.notEqual(i18nResp2.headers.get('etag'), i18nEtag1);
    assert.equal((await i18nResp2.json())['1'].message, '新版汉化');
    assert.ok(seenAcceptEncodings.every(enc => enc === 'gzip'), 'upstream requests should advertise gzip');
  } finally {
    ui?.uninstall();
    upstream?.close();
  }
});
