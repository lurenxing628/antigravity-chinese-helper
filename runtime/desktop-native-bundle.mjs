const mainBundlePrefix = Buffer.from('(function(){');
const mainBundleSuffix = Buffer.from('}).call(this);');
const mainBundleStrictSingle = Buffer.from("'use strict';");
const mainBundleStrictDouble = Buffer.from('"use strict";');

function isAsciiWhitespace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0b || byte === 0x0c;
}

// Pure unwrapper shared by the Electron main-process hook and CDP Fetch fallback.
// Antigravity 2.39+ wraps its Closure-compiled main.js in an IIFE:
//   (function(){'use strict';...}).call(this);
// Removing only that outer wrapper restores the same top-level script scope as
// 2.38 so renderer.js can discover and wrap native status/UI adapters.
export function unwrapDesktopMainBundle(source) {
  if (typeof source !== 'string') return { source, changed: false };
  const prefix = '(function(){';
  const suffix = '}).call(this);';
  if (!source.startsWith(prefix)) return { source, changed: false };
  const trimmed = source.trimEnd();
  if (!trimmed.endsWith(suffix)) return { source, changed: false };
  const inner = trimmed.slice(prefix.length, trimmed.length - suffix.length);
  if (!inner.startsWith("'use strict';") && !inner.startsWith('"use strict";')) {
    return { source, changed: false };
  }
  return { source: inner + source.slice(trimmed.length), changed: true };
}

// Zero-copy Buffer variant: strips the 12-byte ASCII prefix and 14-byte ASCII
// suffix via Buffer.subarray() without decoding or re-encoding multi-MB UTF-8.
export function unwrapDesktopMainBundleBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return { chunks: [], byteLength: 0, changed: false };
  const prefixLen = mainBundlePrefix.length;
  const suffixLen = mainBundleSuffix.length;
  const strictLen = mainBundleStrictSingle.length;
  if (buffer.length < prefixLen + strictLen + suffixLen) {
    return { chunks: [buffer], byteLength: buffer.length, changed: false };
  }
  if (buffer.compare(mainBundlePrefix, 0, prefixLen, 0, prefixLen) !== 0) {
    return { chunks: [buffer], byteLength: buffer.length, changed: false };
  }
  const hasStrict =
    buffer.compare(mainBundleStrictSingle, 0, strictLen, prefixLen, prefixLen + strictLen) === 0 ||
    buffer.compare(mainBundleStrictDouble, 0, strictLen, prefixLen, prefixLen + strictLen) === 0;
  if (!hasStrict) {
    return { chunks: [buffer], byteLength: buffer.length, changed: false };
  }
  let end = buffer.length;
  while (end > prefixLen + strictLen && isAsciiWhitespace(buffer[end - 1])) end--;
  if (end < prefixLen + strictLen + suffixLen ||
      buffer.compare(mainBundleSuffix, 0, suffixLen, end - suffixLen, end) !== 0) {
    return { chunks: [buffer], byteLength: buffer.length, changed: false };
  }
  const inner = buffer.subarray(prefixLen, end - suffixLen);
  if (end === buffer.length) {
    return { chunks: [inner], byteLength: inner.length, changed: true };
  }
  const tail = buffer.subarray(end);
  return { chunks: [inner, tail], byteLength: inner.length + tail.length, changed: true };
}

// Patches any untranslated English entries (including placeholder / ICU plural
// templates) in Antigravity's /i18n/zh-CN.json catalog using the helper dictionary.
export function patchDesktopI18nCatalog(source, translate) {
  if (typeof source !== 'string' || typeof translate !== 'function') return source;
  try {
    const catalog = JSON.parse(source);
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return source;
    let changed = false;
    for (const entry of Object.values(catalog)) {
      if (!entry || typeof entry.message !== 'string') continue;
      const replacement = translate(`i18n:${entry.message}`) ??
        (!/[\u4e00-\u9fff]/.test(entry.message) ? translate(entry.message) : undefined);
      if (typeof replacement === 'string' && replacement && replacement !== entry.message) {
        entry.message = replacement;
        changed = true;
      }
    }
    return changed ? JSON.stringify(catalog) : source;
  } catch {
    return source;
  }
}

// This function is serialized into the helper-owned Electron main process.
// It must remain self-contained (no outer module bindings).
export function installDesktopMainBundle(electron, load, translate) {
  if (!electron?.app || typeof load !== 'function') return () => {};
  const http = load('http');
  const https = load('https');
  const crypto = load('crypto');
  const zlib = load('zlib');
  const token = crypto.randomBytes(16).toString('hex');
  const prefixBuf = Buffer.from('(function(){');
  const suffixBuf = Buffer.from('}).call(this);');
  const strictSingleBuf = Buffer.from("'use strict';");
  const strictDoubleBuf = Buffer.from('"use strict";');
  const cache = new Map();
  const catalogCache = new Map();
  let dictVersion = 0;
  let active = true;
  let proxyPort = 0;
  let webRequestInstalled = false;

  function isAsciiWs(byte) {
    return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === 0x0b || byte === 0x0c;
  }

  function hashChunks(chunks) {
    const hash = crypto.createHash('sha1');
    for (const chunk of chunks) hash.update(chunk);
    return hash.digest('hex').slice(0, 16);
  }

  function etagMatches(ifNoneMatch, etag) {
    if (typeof ifNoneMatch !== 'string' || !ifNoneMatch || !etag) return false;
    const trimmed = ifNoneMatch.trim();
    if (trimmed === '*') return true;
    const target = etag.replace(/^W\//i, '').trim();
    for (const part of trimmed.split(',')) {
      if (part.trim().replace(/^W\//i, '').trim() === target) return true;
    }
    return false;
  }

  function writeChunks(res, chunks) {
    if (chunks.length === 1) {
      res.end(chunks[0]);
      return;
    }
    for (let i = 0; i < chunks.length - 1; i++) res.write(chunks[i]);
    res.end(chunks[chunks.length - 1]);
  }

  // Zero-copy Buffer unwrap via Buffer.subarray(): avoids multi-MB UTF-8
  // decoding, string slicing, and re-encoding on every /main.js fetch.
  function unwrapBuffer(buffer, headers) {
    const prefixLen = prefixBuf.length;
    const suffixLen = suffixBuf.length;
    const strictLen = strictSingleBuf.length;
    let chunks = [buffer];
    let byteLength = buffer.length;
    if (buffer.length >= prefixLen + strictLen + suffixLen &&
        buffer.compare(prefixBuf, 0, prefixLen, 0, prefixLen) === 0 &&
        (buffer.compare(strictSingleBuf, 0, strictLen, prefixLen, prefixLen + strictLen) === 0 ||
          buffer.compare(strictDoubleBuf, 0, strictLen, prefixLen, prefixLen + strictLen) === 0)) {
      let end = buffer.length;
      while (end > prefixLen + strictLen && isAsciiWs(buffer[end - 1])) end--;
      if (end >= prefixLen + strictLen + suffixLen &&
          buffer.compare(suffixBuf, 0, suffixLen, end - suffixLen, end) === 0) {
        const inner = buffer.subarray(prefixLen, end - suffixLen);
        if (end === buffer.length) {
          chunks = [inner];
          byteLength = inner.length;
        } else {
          const tail = buffer.subarray(end);
          chunks = [inner, tail];
          byteLength = inner.length + tail.length;
        }
      }
    }
    const upstreamEtag = typeof headers?.etag === 'string'
      ? headers.etag.trim().replace(/^W\//i, '').replace(/"/g, '')
      : '';
    const etag = upstreamEtag ? `W/"agh-main-${upstreamEtag}"` : `W/"agh-main-${hashChunks(chunks)}"`;
    return { chunks, byteLength, etag };
  }

  function patchCatalog(source) {
    if (typeof translate !== 'function') return source;
    try {
      const catalog = JSON.parse(source);
      if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return source;
      let changed = false;
      for (const entry of Object.values(catalog)) {
        if (!entry || typeof entry.message !== 'string') continue;
        const replacement = translate(`i18n:${entry.message}`) ??
          (!/[\u4e00-\u9fff]/.test(entry.message) ? translate(entry.message) : undefined);
        if (typeof replacement === 'string' && replacement && replacement !== entry.message) {
          entry.message = replacement;
          changed = true;
        }
      }
      return changed ? JSON.stringify(catalog) : source;
    } catch {
      return source;
    }
  }

  function patchCatalogBuffer(buffer, version) {
    const text = buffer.toString('utf8');
    const patched = patchCatalog(text);
    const out = patched === text ? buffer : Buffer.from(patched, 'utf8');
    const etag = `W/"agh-i18n-v${version}-${hashChunks([out])}"`;
    return { chunks: [out], byteLength: out.length, etag };
  }

  function decompressBuffer(raw, encoding) {
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      return new Promise((resolve, reject) => {
        zlib.gunzip(raw, (err, out) => (err ? reject(err) : resolve(out)));
      });
    }
    if (encoding === 'deflate') {
      return new Promise((resolve, reject) => {
        zlib.inflate(raw, (err, out) => (err ? reject(err) : resolve(out)));
      });
    }
    return Promise.resolve(raw);
  }

  function fetchUpstream(scheme, lsPort, upstreamPath, transform, useCache = true) {
    const cacheKey = `${scheme}:${lsPort}:${upstreamPath}`;
    if (useCache) {
      const existing = cache.get(cacheKey);
      if (existing) return existing;
    }
    const transport = scheme === 'http' ? http : https;
    const options = {
      hostname: '127.0.0.1',
      port: lsPort,
      path: upstreamPath,
      method: 'GET',
      headers: { 'accept-encoding': 'gzip' },
    };
    if (scheme === 'https') options.rejectUnauthorized = false;
    const promise = new Promise((resolve, reject) => {
      const req = transport.request(options, res => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Upstream ${upstreamPath} returned ${res.statusCode}`));
          return;
        }
        const chunks = [];
        let totalLength = 0;
        res.on('data', chunk => {
          chunks.push(chunk);
          totalLength += chunk.length;
        });
        res.on('end', () => {
          const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLength);
          const encoding = String(res.headers['content-encoding'] || '').toLowerCase().trim();
          decompressBuffer(raw, encoding).then(
            decoded => resolve(transform ? transform(decoded, res.headers) : { chunks: [decoded], byteLength: decoded.length, etag: '' }),
            reject,
          );
        });
      });
      req.setTimeout(10000, () => req.destroy(new Error(`Upstream ${upstreamPath} timed out`)));
      req.on('error', reject);
      req.end();
    }).catch(error => {
      if (useCache && cache.get(cacheKey) === promise) cache.delete(cacheKey);
      throw error;
    });
    if (useCache) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(cacheKey, promise);
    }
    return promise;
  }

  function fetchUnwrapped(scheme, lsPort, upstreamPath) {
    return fetchUpstream(scheme, lsPort, upstreamPath, unwrapBuffer, true);
  }

  function fetchLocalizedCatalog(scheme, lsPort, query) {
    const version = dictVersion;
    const cacheKey = `${scheme}:${lsPort}:${query}:${version}`;
    const existing = catalogCache.get(cacheKey);
    if (existing) return existing;
    const transform = buf => patchCatalogBuffer(buf, version);
    const promise = fetchUpstream(scheme, lsPort, `/i18n/zh-CN.json${query}`, transform, false)
      .catch(() => fetchUpstream(scheme, lsPort, `/i18n/en.json${query}`, transform, false))
      .catch(error => {
        if (catalogCache.get(cacheKey) === promise) catalogCache.delete(cacheKey);
        throw error;
      });
    if (catalogCache.size >= 8) catalogCache.delete(catalogCache.keys().next().value);
    catalogCache.set(cacheKey, promise);
    return promise;
  }

  const server = http.createServer((req, res) => {
    if (!active || req.method !== 'GET' || typeof req.url !== 'string') {
      res.writeHead(404);
      res.end();
      return;
    }
    let parsed;
    try { parsed = new URL(req.url, 'http://127.0.0.1'); } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const scheme = parsed.searchParams.get('scheme') || 'https';
    const lsPort = Number(parsed.searchParams.get('port'));
    if ((scheme !== 'http' && scheme !== 'https') || !Number.isInteger(lsPort) || lsPort < 1 || lsPort > 65535) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (parsed.pathname === `/${token}/bundle-main`) {
      const upstreamPath = parsed.searchParams.get('path') || '/main.js';
      if (!/^\/main\.js(?:\?[^#]*)?$/.test(upstreamPath)) {
        res.writeHead(404);
        res.end();
        return;
      }
      fetchUnwrapped(scheme, lsPort, upstreamPath).then(entry => {
        if (res.destroyed) return;
        const baseHeaders = {
          'Cache-Control': 'private, max-age=3600',
          'ETag': entry.etag,
          'Access-Control-Allow-Origin': `${scheme}://127.0.0.1:${lsPort}`,
        };
        if (etagMatches(req.headers['if-none-match'], entry.etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': String(entry.byteLength),
        });
        writeChunks(res, entry.chunks);
      }, () => {
        if (res.destroyed) return;
        res.writeHead(502);
        res.end();
      });
      return;
    }
    if (parsed.pathname === `/${token}/i18n/zh-CN.json`) {
      const query = parsed.searchParams.get('q') || '';
      if (query !== '' && !/^\?[^#]*$/.test(query)) {
        res.writeHead(404);
        res.end();
        return;
      }
      fetchLocalizedCatalog(scheme, lsPort, query).then(entry => {
        if (res.destroyed) return;
        const baseHeaders = {
          'Cache-Control': 'no-cache',
          'ETag': entry.etag,
          'Access-Control-Allow-Origin': `${scheme}://127.0.0.1:${lsPort}`,
          'Access-Control-Allow-Credentials': 'true',
        };
        if (etagMatches(req.headers['if-none-match'], entry.etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(entry.byteLength),
        });
        writeChunks(res, entry.chunks);
      }, () => {
        if (res.destroyed) return;
        res.writeHead(502);
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.unref?.();

  const serverReady = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      proxyPort = address && typeof address === 'object' ? address.port : 0;
      resolve(proxyPort);
    });
  });
  serverReady.catch(() => {});

  const installFilter = () => {
    if (!active || webRequestInstalled) return;
    const webRequest = electron.session?.defaultSession?.webRequest;
    if (typeof webRequest?.onBeforeRequest !== 'function') return;
    webRequestInstalled = true;
    webRequest.onBeforeRequest({
      urls: [
        'https://127.0.0.1:*/main.js*',
        'http://127.0.0.1:*/main.js*',
        'https://127.0.0.1:*/i18n/en.json*',
        'http://127.0.0.1:*/i18n/en.json*',
      ],
    }, (details, callback) => {
      const url = details?.url || '';
      const scriptMatch = active && details?.resourceType === 'script' &&
        /^(https?):\/\/127\.0\.0\.1:(\d+)(\/main\.js(?:\?[^#]*)?)$/.exec(url);
      if (scriptMatch) {
        const pathParam = scriptMatch[3] === '/main.js' ? '' : `&path=${encodeURIComponent(scriptMatch[3])}`;
        const redirect = () => callback(active && proxyPort
          ? { redirectURL: `http://127.0.0.1:${proxyPort}/${token}/bundle-main?scheme=${scriptMatch[1]}&port=${scriptMatch[2]}${pathParam}` }
          : {});
        if (proxyPort) redirect();
        else serverReady.then(redirect, () => callback({}));
        return;
      }
      const catalogMatch = active &&
        /^(https?):\/\/127\.0\.0\.1:(\d+)\/i18n\/en\.json(\?[^#]*)?$/.exec(url);
      if (catalogMatch) {
        const queryParam = catalogMatch[3] ? `&q=${encodeURIComponent(catalogMatch[3])}` : '';
        const redirect = () => callback(active && proxyPort
          ? { redirectURL: `http://127.0.0.1:${proxyPort}/${token}/i18n/zh-CN.json?scheme=${catalogMatch[1]}&port=${catalogMatch[2]}${queryParam}` }
          : {});
        if (proxyPort) redirect();
        else serverReady.then(redirect, () => callback({}));
        return;
      }
      callback({});
    });
  };

  if (electron.app.isReady?.()) installFilter();
  else electron.app.whenReady?.().then(installFilter).catch(() => {});

  const restore = () => {
    active = false;
    cache.clear();
    catalogCache.clear();
    if (webRequestInstalled) {
      webRequestInstalled = false;
      try { electron.session?.defaultSession?.webRequest?.onBeforeRequest(null); } catch {}
    }
    try { server.close(); } catch {}
  };
  restore.invalidateCatalogCache = () => {
    dictVersion++;
    catalogCache.clear();
  };
  return restore;
}
