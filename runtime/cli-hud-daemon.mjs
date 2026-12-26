#!/usr/bin/env node
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preloadCliHudModules, runCliHud } from './cli-hud.mjs';

const REQ_MAGIC = Buffer.from('AGHD');
const RESP_MAGIC = Buffer.from('AGHR');
const PROTO_VERSION = 1;
const MAX_RUNTIME_DIR_BYTES = 8192;
const MAX_META_BYTES = 65536;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const CLIENT_SOCKET_TIMEOUT_MS = 3000;

const STATUS_OK = 0;
const STATUS_ERROR = 1;
const STATUS_MISMATCH = 2;

const DEFAULT_IDLE_MS = 120_000;
const DEFAULT_WATCH_MS = 10_000;

function parsePositiveMs(raw, fallback, min = 50) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

function canonicalPath(path) {
  const resolved = resolve(path);
  try { return realpathSync(resolved); }
  catch { return resolved; }
}

function snapshotHudSources(runtimeDir) {
  const map = new Map();
  try {
    const entries = readdirSync(runtimeDir);
    for (const name of entries) {
      if (!name.startsWith('cli-hud') || !name.endsWith('.mjs')) continue;
      const info = statSync(join(runtimeDir, name), { throwIfNoEntry: false });
      if (info) map.set(name, `${info.mtimeMs}:${info.size}`);
    }
  } catch { /* Treat unreadable runtimeDir as changed on subsequent checks. */ }
  return map;
}

function sameSourceSnapshot(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, sig] of a) {
    if (b.get(name) !== sig) return false;
  }
  return true;
}

function parseMeta(buffer) {
  const meta = {};
  if (!buffer.length) return meta;
  const text = buffer.toString('utf8');
  for (const part of text.split('\0')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (key === 'columns') {
      const parsed = Number(val);
      if (Number.isFinite(parsed) && parsed > 0) meta.columns = parsed;
    } else if (key === 'runId' || key === 'home' || key === 'stateDir' || key === 'cwd') {
      meta[key] = val;
    }
  }
  return meta;
}

function encodeResponse(status, body) {
  const payload = body ? Buffer.from(body, 'utf8') : Buffer.alloc(0);
  const header = Buffer.allocUnsafe(12);
  RESP_MAGIC.copy(header, 0);
  header[4] = status;
  header[5] = 0;
  header[6] = 0;
  header[7] = 0;
  header.writeUInt32BE(payload.length, 8);
  return payload.length ? Buffer.concat([header, payload]) : header;
}

function probeSocketAlive(socketPath, timeoutMs = 250) {
  return new Promise(done => {
    let settled = false;
    const finish = alive => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      done(alive);
    };
    const probe = createConnection(socketPath);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

function parseArgs(argv) {
  let socketPath = null;
  let runtimeDir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--socket' && i + 1 < argv.length) socketPath = argv[++i];
    else if (argv[i] === '--runtime-dir' && i + 1 < argv.length) runtimeDir = argv[++i];
  }
  return { socketPath, runtimeDir };
}

function listenUnixSocket(server, socketPath) {
  return new Promise((done, fail) => {
    const prevUmask = process.umask(0o177);
    const cleanup = () => {
      process.umask(prevUmask);
      server.off('listening', onListening);
      server.off('error', onError);
    };
    const onListening = () => {
      cleanup();
      try { chmodSync(socketPath, 0o600); } catch { /* Best effort after 0177 umask. */ }
      done();
    };
    const onError = error => {
      cleanup();
      fail(error);
    };
    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(socketPath);
  });
}

export async function startCliHudDaemon({
  socketPath,
  runtimeDir = dirname(fileURLToPath(import.meta.url)),
  idleMs = parsePositiveMs(process.env.ANTIGRAVITY_HELPER_HUD_IDLE_MS, DEFAULT_IDLE_MS),
  watchMs = parsePositiveMs(process.env.ANTIGRAVITY_HELPER_HUD_WATCH_MS, DEFAULT_WATCH_MS),
  onExit = code => process.exit(code),
} = {}) {
  if (!socketPath) throw new Error('Missing --socket path');

  const canonicalRuntimeDir = canonicalPath(runtimeDir);
  const initialSources = snapshotHudSources(canonicalRuntimeDir);

  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });

  let boundIdentity = null;
  let shuttingDown = false;
  let serverClosed = false;
  let exited = false;
  let activeRequests = 0;
  let idleTimer = null;
  let watchTimer = null;
  let shutdownGuard = null;

  const ownsSocket = () => {
    if (!boundIdentity) return false;
    try {
      const st = lstatSync(socketPath, { bigint: true });
      return st.isSocket() && st.dev === boundIdentity.dev && st.ino === boundIdentity.ino;
    } catch { return false; }
  };

  const unlinkOwnedSocket = () => {
    if (!ownsSocket()) return;
    try { unlinkSync(socketPath); } catch { /* Already removed. */ }
    boundIdentity = null;
  };

  const hasSourceChanged = () => !sameSourceSnapshot(initialSources, snapshotHudSources(canonicalRuntimeDir));

  const exitOnce = code => {
    if (exited) return;
    exited = true;
    if (shutdownGuard) { clearTimeout(shutdownGuard); shutdownGuard = null; }
    onExit(code);
  };

  let server;
  const finishShutdown = () => {
    if (exited || activeRequests > 0 || (server && !serverClosed)) return;
    exitOnce(0);
  };

  const beginShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
    unlinkOwnedSocket();
    if (server) {
      server.close(() => {
        serverClosed = true;
        finishShutdown();
      });
      shutdownGuard = setTimeout(() => exitOnce(0), 1000);
      shutdownGuard.unref();
    } else {
      finishShutdown();
    }
  };

  const scheduleIdleShutdown = () => {
    if (shuttingDown) return;
    if (idleTimer) clearTimeout(idleTimer);
    if (activeRequests > 0) { idleTimer = null; return; }
    idleTimer = setTimeout(() => {
      if (activeRequests === 0) beginShutdown();
    }, idleMs);
  };

  const handleRequest = async (socket, frame) => {
    if (shuttingDown || canonicalPath(frame.runtimeDir) !== canonicalRuntimeDir || hasSourceChanged()) {
      // Unlink socket BEFORE sending STATUS_MISMATCH so the client can spawn
      // the replacement daemon immediately without hitting EADDRINUSE.
      beginShutdown();
      socket.end(encodeResponse(STATUS_MISMATCH, null));
      return;
    }

    activeRequests++;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    try {
      const meta = parseMeta(frame.metaBuf);
      const output = await runCliHud(frame.payloadBuf.toString('utf8'), {
        home: meta.home,
        stateDir: meta.stateDir,
        cwd: meta.cwd,
        runId: meta.runId || undefined,
        columns: meta.columns,
      });
      if (!socket.destroyed) socket.end(encodeResponse(STATUS_OK, `${output}\n`));
    } catch (error) {
      const message = `状态栏：${error?.message ?? String(error)}\n`;
      if (!socket.destroyed) socket.end(encodeResponse(STATUS_ERROR, message));
    } finally {
      activeRequests--;
      if (shuttingDown) finishShutdown();
      else scheduleIdleShutdown();
    }
  };

  server = createServer(socket => {
    socket.setTimeout(CLIENT_SOCKET_TIMEOUT_MS);
    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => { /* Client disconnected early. */ });

    const chunks = [];
    let totalBytes = 0;
    let handled = false;
    let expectedTotal = -1;
    let runtimeDirLen = -1;
    let metaLen = -1;
    let payloadLen = -1;

    const tryParseHeader = buf => {
      if (runtimeDirLen < 0) {
        if (buf.length < 12) return false;
        if (!buf.subarray(0, 4).equals(REQ_MAGIC)) throw new Error('bad magic');
        if (buf.readUInt32BE(4) !== PROTO_VERSION) throw new Error('bad version');
        runtimeDirLen = buf.readUInt32BE(8);
        if (runtimeDirLen > MAX_RUNTIME_DIR_BYTES) throw new Error('runtimeDir too large');
      }
      if (metaLen < 0) {
        const metaLenOffset = 12 + runtimeDirLen;
        if (buf.length < metaLenOffset + 4) return false;
        metaLen = buf.readUInt32BE(metaLenOffset);
        if (metaLen > MAX_META_BYTES) throw new Error('meta too large');
      }
      if (payloadLen < 0) {
        const payloadLenOffset = 12 + runtimeDirLen + 4 + metaLen;
        if (buf.length < payloadLenOffset + 4) return false;
        payloadLen = buf.readUInt32BE(payloadLenOffset);
        if (payloadLen > MAX_PAYLOAD_BYTES) throw new Error('payload too large');
        expectedTotal = payloadLenOffset + 4 + payloadLen;
      }
      return buf.length >= expectedTotal;
    };

    socket.on('data', chunk => {
      if (handled) return;
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > 20 + MAX_RUNTIME_DIR_BYTES + MAX_META_BYTES + MAX_PAYLOAD_BYTES) {
        handled = true;
        socket.destroy();
        return;
      }
      if (expectedTotal >= 0 && totalBytes < expectedTotal) return;
      const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      if (chunks.length > 1) {
        chunks.length = 1;
        chunks[0] = combined;
      }
      let ready = false;
      try {
        ready = tryParseHeader(combined);
      } catch {
        handled = true;
        socket.destroy();
        return;
      }
      if (!ready) return;

      handled = true;
      const runtimeDir = combined.subarray(12, 12 + runtimeDirLen).toString('utf8');
      const metaStart = 12 + runtimeDirLen + 4;
      const metaBuf = combined.subarray(metaStart, metaStart + metaLen);
      const payloadStart = metaStart + metaLen + 4;
      const payloadBuf = combined.subarray(payloadStart, payloadStart + payloadLen);
      void handleRequest(socket, { runtimeDir, metaBuf, payloadBuf });
    });

    socket.on('end', () => {
      // Empty EOF connections (such as EADDRINUSE liveness probes) close cleanly.
      if (!handled) socket.destroy();
    });
  });

  // Bind socket with EADDRINUSE live-daemon detection and stale-socket recovery.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await listenUnixSocket(server, socketPath);
      const st = lstatSync(socketPath, { bigint: true });
      boundIdentity = { dev: st.dev, ino: st.ino };
      break;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error;
      let before;
      try {
        before = lstatSync(socketPath, { bigint: true });
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') {
          if (attempt === 1) throw error;
          continue;
        }
        throw statErr;
      }
      if (!before.isSocket()) throw error;

      const alive = await probeSocketAlive(socketPath);
      if (alive) {
        onExit(0);
        return null;
      }

      if (attempt === 1) {
        // Another racing daemon won the bind right before our second try.
        // Never unlink on the final attempt.
        if (await probeSocketAlive(socketPath)) {
          onExit(0);
          return null;
        }
        throw error;
      }

      try {
        const current = lstatSync(socketPath, { bigint: true });
        if (!current.isSocket()) throw error;
        if (current.dev === before.dev && current.ino === before.ino) {
          unlinkSync(socketPath);
        }
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') throw unlinkErr;
      }
    }
  }

  // Pre-warm ESM HUD modules in the background/immediately after binding so
  // the socket starts accepting as fast as possible while avoiding cold import cost.
  await preloadCliHudModules();

  scheduleIdleShutdown();

  watchTimer = setInterval(() => {
    if (shuttingDown) return;
    if (hasSourceChanged() || !ownsSocket()) beginShutdown();
  }, watchMs);
  watchTimer.unref();

  return { server, shutdown: beginShutdown };
}

const scriptPath = canonicalPath(fileURLToPath(import.meta.url));
if (process.argv[1] && canonicalPath(process.argv[1]) === scriptPath) {
  const { socketPath, runtimeDir } = parseArgs(process.argv.slice(2));
  const instance = await startCliHudDaemon({ socketPath, runtimeDir }).catch(error => {
    console.error(`HUD 守护进程：${error?.message ?? error}`);
    process.exit(1);
  });
  if (instance) {
    process.once('SIGTERM', () => instance.shutdown());
    process.once('SIGINT', () => instance.shutdown());
  }
}
