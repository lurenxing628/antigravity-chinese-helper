/** Small Chrome DevTools Protocol client using Node's built-in WebSocket. */
export class CdpClient {
  #socket;
  #pending = new Map();
  #listeners = new Map();
  #sessions = new Map();
  #nextId = 1;
  #closed = false;

  constructor(socket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id !== undefined) {
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.#pending.delete(message.id);
        if (pending.sessionId) this.#sessions.get(pending.sessionId)?.pendingIds.delete(message.id);
        if (message.error) pending.reject(new Error(`CDP ${message.error.code}: ${message.error.message}`));
        else pending.resolve(message.result ?? {});
      } else if (message.method) {
        const listeners = message.sessionId
          ? this.#sessions.get(message.sessionId)?.listeners.get(message.method)
          : this.#listeners.get(message.method);
        if (!listeners?.size) return;
        const params = message.params ?? {};
        for (const listener of listeners) {
          try { listener(params); } catch { /* Event handlers own their work. */ }
        }
      }
    });
    socket.addEventListener('close', () => this.#finish());
    socket.addEventListener('error', () => this.#finish());
  }

  static async connect(url, timeoutMs = 5000) {
    const socket = new WebSocket(url);
    const client = new CdpClient(socket);
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener('open', opened);
        socket.removeEventListener('error', failed);
        socket.removeEventListener('close', failed);
      };
      const opened = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error('CDP connection failed')); };
      const timer = setTimeout(() => {
        cleanup();
        client.close();
        reject(new Error('CDP connection timed out'));
      }, timeoutMs);
      socket.addEventListener('open', opened, { once: true });
      socket.addEventListener('error', failed, { once: true });
      socket.addEventListener('close', failed, { once: true });
    });
    return client;
  }

  get connected() { return !this.#closed && this.#socket.readyState === WebSocket.OPEN; }

  #send(method, params = {}, timeoutMs = 8000, sessionId = null) {
    const session = sessionId ? this.#sessions.get(sessionId) : null;
    if (!this.connected || (sessionId && (!session || session.closed))) {
      return Promise.reject(new Error('CDP connection closed'));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        session?.pendingIds.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, { method, sessionId, resolve, reject, timer });
      session?.pendingIds.add(id);
      try {
        const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
        this.#socket.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        session?.pendingIds.delete(id);
        reject(error);
      }
    });
  }

  call(method, params = {}, timeoutMs = 8000) {
    return this.#send(method, params, timeoutMs, null);
  }

  on(method, listener) {
    let set = this.#listeners.get(method);
    if (!set) {
      set = new Set();
      this.#listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.#listeners.get(method) === set) this.#listeners.delete(method);
    };
  }

  session(sessionId) {
    if (this.#closed) {
      const closedHandle = {
        sessionId,
        get connected() { return false; },
        call: () => Promise.reject(new Error('CDP connection closed')),
        on: () => () => {},
        session: childSessionId => this.session(childSessionId),
        cancelPending: () => {},
        close: () => {},
      };
      return closedHandle;
    }
    const existing = this.#sessions.get(sessionId);
    if (existing) return existing.handle;
    const state = { listeners: new Map(), pendingIds: new Set(), closed: false, handle: null };
    const closeSession = () => {
      if (state.closed) return;
      state.closed = true;
      for (const id of state.pendingIds) {
        const pending = this.#pending.get(id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(new Error('CDP connection closed'));
      }
      state.pendingIds.clear();
      this.#sessions.delete(sessionId);
      for (const listener of state.listeners.get('close') ?? []) {
        try { listener(); } catch { /* Close is best effort. */ }
      }
      state.listeners.clear();
    };
    const handle = {
      sessionId,
      get connected() { return !state.closed && client.connected; },
      call: (method, params = {}, timeoutMs = 8000) => this.#send(method, params, timeoutMs, sessionId),
      session: childSessionId => this.session(childSessionId),
      on: (method, listener) => {
        let set = state.listeners.get(method);
        if (!set) {
          set = new Set();
          state.listeners.set(method, set);
        }
        set.add(listener);
        return () => {
          set.delete(listener);
          if (set.size === 0 && state.listeners.get(method) === set) state.listeners.delete(method);
        };
      },
      cancelPending: ({ preserveMethods = [] } = {}) => {
        for (const id of [...state.pendingIds]) {
          const pending = this.#pending.get(id);
          if (!pending || preserveMethods.includes(pending.method)) continue;
          clearTimeout(pending.timer);
          this.#pending.delete(id);
          state.pendingIds.delete(id);
          pending.reject(new Error('CDP request cancelled'));
        }
      },
      close: closeSession,
    };
    const client = this;
    state.handle = handle;
    state.close = closeSession;
    this.#sessions.set(sessionId, state);
    return handle;
  }

  cancelPending({ preserveMethods = [] } = {}) {
    for (const [id, { method, sessionId, reject, timer }] of this.#pending) {
      if (sessionId || preserveMethods.includes(method)) continue;
      clearTimeout(timer);
      this.#pending.delete(id);
      reject(new Error('CDP request cancelled'));
    }
  }

  #finish() {
    if (this.#closed) return;
    this.#closed = true;
    for (const session of [...this.#sessions.values()]) session.close();
    this.#sessions.clear();
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP connection closed'));
    }
    this.#pending.clear();
    for (const listener of this.#listeners.get('close') ?? []) {
      try { listener(); } catch { /* Close is best effort. */ }
    }
    this.#listeners.clear();
  }

  close() {
    this.#finish();
    try { this.#socket.close(); } catch { /* Already closed. */ }
  }
}
