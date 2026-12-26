/**
 * Lightweight, zero-dependency SEP-1865 (MCP Apps) JSON-RPC 2.0 client.
 * Implements the full Antigravity / MCP Apps iframe <-> host wire protocol
 * without bundling Zod schemas or Node/CF worker polyfills.
 */

export const LATEST_PROTOCOL_VERSION = '2026-01-26';

export const INITIALIZE_METHOD = 'ui/initialize';
export const INITIALIZED_METHOD = 'ui/notifications/initialized';
export const TOOL_INPUT_METHOD = 'ui/notifications/tool-input';
export const TOOL_INPUT_PARTIAL_METHOD = 'ui/notifications/tool-input-partial';
export const TOOL_RESULT_METHOD = 'ui/notifications/tool-result';
export const TOOL_CANCELLED_METHOD = 'ui/notifications/tool-cancelled';
export const HOST_CONTEXT_CHANGED_METHOD = 'ui/notifications/host-context-changed';
export const SIZE_CHANGED_METHOD = 'ui/notifications/size-changed';
export const RESOURCE_TEARDOWN_METHOD = 'ui/resource-teardown';
export const MESSAGE_METHOD = 'ui/message';
export const OPEN_LINK_METHOD = 'ui/open-link';

export function getDocumentTheme() {
  const doc = globalThis.document?.documentElement;
  if (!doc) return 'light';
  const attr = doc.getAttribute('data-theme');
  if (attr === 'dark' || attr === 'light') return attr;
  return doc.classList?.contains('dark') ? 'dark' : 'light';
}

export function applyDocumentTheme(theme) {
  const doc = globalThis.document?.documentElement;
  if (!doc || (theme !== 'dark' && theme !== 'light')) return;
  doc.setAttribute('data-theme', theme);
  doc.style.colorScheme = theme;
}

export function applyHostStyleVariables(variables, root = globalThis.document?.documentElement) {
  if (!root || !variables || typeof variables !== 'object') return;
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value === 'string') {
      root.style.setProperty(key, value);
    }
  }
}

export function applyHostFonts(fontsCss) {
  const doc = globalThis.document;
  if (!doc || typeof fontsCss !== 'string' || !fontsCss) return;
  if (doc.getElementById('__mcp-host-fonts')) return;
  const style = doc.createElement('style');
  style.id = '__mcp-host-fonts';
  style.textContent = fontsCss;
  doc.head?.appendChild(style);
}

export class PostMessageTransport {
  constructor(eventTarget = globalThis.window?.parent, eventSource = globalThis.window?.parent) {
    this.eventTarget = eventTarget;
    this.eventSource = eventSource;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._listener = (event) => {
      if (this.eventSource && event.source !== this.eventSource) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
      this.onmessage?.(data);
    };
  }

  async start() {
    globalThis.window?.addEventListener('message', this._listener);
  }

  async send(message) {
    if (!this.eventTarget || typeof this.eventTarget.postMessage !== 'function') {
      throw new Error('PostMessageTransport target unavailable');
    }
    this.eventTarget.postMessage(message, '*');
  }

  async close() {
    globalThis.window?.removeEventListener('message', this._listener);
    this.onclose?.();
  }
}

export class App {
  constructor(appInfo, appCapabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo || { name: 'mcp-app', version: '1.0.0' };
    this._appCapabilities = appCapabilities || {};
    this.options = { autoResize: true, ...options };

    this.transport = null;
    this._initialized = false;
    this._nextId = 1;
    this._pending = new Map();
    this._stopAutoResize = null;

    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;

    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolresult = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;
    this.onteardown = undefined;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  getHostContext() {
    return this._hostContext;
  }

  async _sendRaw(payload) {
    if (!this.transport) throw new Error('App transport is not connected');
    await this.transport.send(payload);
  }

  notification(method, params) {
    const msg = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    return this._sendRaw(msg);
  }

  request(method, params, opts = {}) {
    const id = this._nextId++;
    const timeoutMs = Number.isFinite(opts.timeout) ? opts.timeout : 60_000;
    const msg = { jsonrpc: '2.0', id, method };
    if (params !== undefined) msg.params = params;

    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (val) => {
          if (entry.timer) clearTimeout(entry.timer);
          resolve(val);
        },
        reject: (err) => {
          if (entry.timer) clearTimeout(entry.timer);
          reject(err);
        },
        resetTimer: () => {
          if (entry.timer) clearTimeout(entry.timer);
          if (timeoutMs > 0) {
            entry.timer = setTimeout(() => {
              this._pending.delete(id);
              reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs);
          }
        },
        timer: null,
      };
      entry.resetTimer();
      this._pending.set(id, entry);

      Promise.resolve(this._sendRaw(msg)).catch((err) => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          entry.reject(err);
        }
      });
    });
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    // 1. Response to an outgoing request
    if (hasId && !hasMethod) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      if (msg.error) {
        const code = msg.error.code !== undefined ? ` (${msg.error.code})` : '';
        entry.reject(new Error(msg.error.message || `JSON-RPC error${code}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming request from host (must reply with matching id)
    if (hasId && hasMethod) {
      this._handleIncomingRequest(msg);
      return;
    }

    // 3. Incoming notification from host
    if (hasMethod) {
      this._handleNotification(msg.method, msg.params);
    }
  }

  async _handleIncomingRequest(msg) {
    const { id, method, params } = msg;
    try {
      if (method === 'ping') {
        await this._sendRaw({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === RESOURCE_TEARDOWN_METHOD) {
        const res = this.onteardown ? await this.onteardown(params || {}) : {};
        await this._sendRaw({ jsonrpc: '2.0', id, result: res ?? {} });
        return;
      }
      await this._sendRaw({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      await this._sendRaw({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      }).catch(() => {});
    }
  }

  _handleNotification(method, params) {
    if (method === TOOL_INPUT_METHOD) {
      this.ontoolinput?.(params || {});
    } else if (method === TOOL_INPUT_PARTIAL_METHOD) {
      this.ontoolinputpartial?.(params || {});
    } else if (method === TOOL_RESULT_METHOD) {
      this.ontoolresult?.(params || {});
    } else if (method === TOOL_CANCELLED_METHOD) {
      this.ontoolcancelled?.(params || {});
    } else if (method === HOST_CONTEXT_CHANGED_METHOD) {
      const next = params || {};
      this._hostContext = { ...(this._hostContext || {}), ...next };
      this.onhostcontextchanged?.(next);
    } else if (method === 'notifications/progress') {
      for (const entry of this._pending.values()) {
        entry.resetTimer();
      }
    }
  }

  callServerTool(params, opts) {
    if (typeof params === 'string') {
      throw new Error(`callServerTool() expects { name, arguments }, received string "${params}"`);
    }
    return this.request('tools/call', params, opts);
  }

  sendMessage(params, opts) {
    return this.request(MESSAGE_METHOD, params, opts);
  }

  openLink(params, opts) {
    return this.request(OPEN_LINK_METHOD, params, opts);
  }

  sendSizeChanged(params) {
    return this.notification(SIZE_CHANGED_METHOD, params);
  }

  setupSizeChangedNotifications() {
    if (typeof globalThis.ResizeObserver !== 'function' || !globalThis.document) {
      return () => {};
    }
    let scheduled = false;
    let lastW = 0;
    let lastH = 0;
    const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16));

    const measure = () => {
      if (scheduled) return;
      scheduled = true;
      raf(() => {
        scheduled = false;
        const root = globalThis.document?.documentElement;
        if (!root) return;
        const prevH = root.style.height;
        root.style.height = 'max-content';
        const h = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevH;
        const w = Math.ceil(globalThis.window?.innerWidth || root.clientWidth || 0);
        if (w !== lastW || h !== lastH) {
          lastW = w;
          lastH = h;
          this.sendSizeChanged({ width: w, height: h }).catch(() => {});
        }
      });
    };

    measure();
    const ro = new globalThis.ResizeObserver(measure);
    ro.observe(globalThis.document.documentElement);
    if (globalThis.document.body) ro.observe(globalThis.document.body);
    return () => ro.disconnect();
  }

  async connect(transport = new PostMessageTransport(), opts) {
    if (this.transport) {
      throw new Error('App is already connected. Call close() before connecting again.');
    }
    this._initialized = false;
    this.transport = transport;
    transport.onmessage = (msg) => this._handleMessage(msg);
    transport.onclose = () => {
      for (const [, entry] of this._pending) {
        entry.reject(new Error('MCP App transport closed'));
      }
      this._pending.clear();
    };

    try {
      await transport.start();
      const initResult = await this.request(
        INITIALIZE_METHOD,
        {
          appCapabilities: this._appCapabilities,
          appInfo: this._appInfo,
          protocolVersion: LATEST_PROTOCOL_VERSION,
        },
        opts
      );
      if (!initResult || typeof initResult !== 'object') {
        throw new Error(`Invalid ui/initialize result: ${String(initResult)}`);
      }
      this._hostCapabilities = initResult.hostCapabilities;
      this._hostInfo = initResult.hostInfo;
      this._hostContext = initResult.hostContext;

      await this.notification(INITIALIZED_METHOD);
      this._initialized = true;

      if (this.options.autoResize) {
        this._stopAutoResize = this.setupSizeChangedNotifications();
      }
      return initResult;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async close() {
    if (this._stopAutoResize) {
      this._stopAutoResize();
      this._stopAutoResize = null;
    }
    for (const [, entry] of this._pending) {
      entry.reject(new Error('MCP App connection closed'));
    }
    this._pending.clear();
    const t = this.transport;
    this.transport = null;
    this._initialized = false;
    if (t) {
      await t.close();
    }
  }
}
