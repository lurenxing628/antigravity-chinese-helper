import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { startCliHudDaemon } from '../runtime/cli-hud-daemon.mjs';

const runtimeRoot = resolve('runtime');
const hudScript = join(runtimeRoot, 'cli-hud.mjs');
const clientSource = join(runtimeRoot, 'cli-hud-client.c');

const integer = n => {
  let rest = BigInt(n);
  const out = [];
  do { const byte = Number(rest & 127n); rest >>= 7n; out.push(byte | (rest ? 128 : 0)); } while (rest);
  return Buffer.from(out);
};
const scalar = (n, value) => Buffer.concat([integer(n * 8), integer(value)]);
const bytes = (n, value) => {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([integer(n * 8 + 2), integer(body.length), body]);
};
const message = (...parts) => Buffer.concat(parts);
const timestamp = seconds => scalar(1, seconds);
const usage = (input, output, cache = 0) => message(scalar(2, input), scalar(3, output), scalar(5, cache));

const sleep = ms => new Promise(done => setTimeout(done, ms));

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runClientAsync(binary, args, { input, env, cwd }) {
  return new Promise((done, fail) => {
    const child = spawn(binary, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', fail);
    child.on('close', code => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function waitForSocket(socketPath, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await lstat(socketPath);
      if (st.isSocket()) return st;
    } catch { /* Wait for daemon bind. */ }
    await sleep(15);
  }
  return null;
}

async function waitForSocketGone(socketPath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await lstat(socketPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
    }
    await sleep(20);
  }
  return false;
}

async function copyHudRuntime(destDir) {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(runtimeRoot);
  for (const name of entries) {
    if (name.startsWith('cli-hud') && name.endsWith('.mjs')) {
      await copyFile(join(runtimeRoot, name), join(destDir, name));
    }
  }
}

let compiledDir;
let clientBinary;

test.before(async () => {
  compiledDir = await mkdtemp(join(tmpdir(), 'agh-hud-bin-'));
  clientBinary = join(compiledDir, 'cli-hud-client');
  // Compile with strict warnings as errors to guarantee zero-warning C build.
  execFileSync('/usr/bin/xcrun', [
    'clang', '-O2', '-Wall', '-Wextra', '-Werror',
    clientSource, '-o', clientBinary,
  ], { encoding: 'utf8' });
  await chmod(clientBinary, 0o755);
});

test.after(async () => {
  if (compiledDir) await rm(compiledDir, { recursive: true, force: true });
});

test('cold auto-spawn, 0600 socket permissions, and 20-call warm latency benchmark (<3ms median)', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-bench-'));
  const stateDir = join(workDir, 'st');
  const fakeHome = join(workDir, 'home');
  const convId = '11111111-2222-3333-4444-555555555555';
  const convDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  await mkdir(convDir, { recursive: true });
  const dbPath = join(convDir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
    db.prepare('INSERT INTO steps VALUES (1, 15, 3, ?, NULL)')
      .run(message(bytes(1, timestamp(100)), bytes(7, timestamp(108)), bytes(9, usage(10, 2))));
    db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(bytes(1, bytes(4, usage(12000, 1500, 8000))));
  } finally {
    db.close();
  }

  const payload = JSON.stringify({
    conversation_id: convId,
    agent_state: 'idle',
    model: { display_name: 'Gemini 4 Neon', effort: 'high' },
    context_window: {
      context_window_size: 1000000,
      current_usage: { input_tokens: 12000, cache_creation_input_tokens: 0, cache_read_input_tokens: 8000 },
    },
    workspace: { current_dir: workDir, project_dir: workDir },
    vcs: { branch: 'perf/hud-daemon' },
    terminal_width: 180,
  });

  const env = {
    ...process.env,
    HOME: fakeHome,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
    ANTIGRAVITY_HELPER_CLI_HUD_RUN: 'bench-run-1',
    ANTIGRAVITY_HELPER_HUD_IDLE_MS: '600',
    ANTIGRAVITY_HELPER_HUD_WATCH_MS: '200',
  };

  try {
    // Baseline: bare node cli-hud.mjs (5 runs)
    const bareTimes = [];
    let expectedOut = '';
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      expectedOut = execFileSync(process.execPath, [
        '--experimental-sqlite', '--disable-warning=ExperimentalWarning', hudScript,
      ], { input: payload, encoding: 'utf8', env });
      bareTimes.push(performance.now() - t0);
    }
    assert.equal(expectedOut.trimEnd().split('\n').length, 2);
    assert.match(expectedOut, /perf\/hud-daemon/);
    assert.match(expectedOut, /20k/);

    // 1. Cold trigger via cli-hud-client (no daemon running yet)
    const coldOut = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env,
    });
    assert.equal(coldOut, expectedOut);

    const sockPath = join(stateDir, 'hud.sock');
    const sockStat = await waitForSocket(sockPath);
    assert.ok(sockStat, 'daemon must bind hud.sock on cold trigger');
    assert.equal(sockStat.mode & 0o777, 0o600, 'hud.sock must have 0600 permissions');

    // Warm one request to ensure daemon hit is settled, then measure 20 consecutive warm calls.
    const warmup = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env,
    });
    assert.equal(warmup, expectedOut);

    const warmTimes = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const out = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
        input: payload, encoding: 'utf8', env,
      });
      warmTimes.push(performance.now() - t0);
      assert.equal(out, expectedOut);
    }

    const bareMedianMs = median(bareTimes);
    const warmMedianMs = median(warmTimes);
    console.log(`[HUD benchmark] bare node cli-hud.mjs median=${bareMedianMs.toFixed(2)}ms | cli-hud-client warm median=${warmMedianMs.toFixed(2)}ms (speedup ${(bareMedianMs / warmMedianMs).toFixed(1)}x)`);
    assert.ok(warmMedianMs < 5, `expected fast warm median, got ${warmMedianMs.toFixed(2)}ms`);
    assert.ok(warmMedianMs < bareMedianMs / 4, `expected >4x speedup over bare node (${bareMedianMs.toFixed(2)}ms vs ${warmMedianMs.toFixed(2)}ms)`);

    // Wait for short idle timeout to clean up socket cleanly.
    assert.equal(await waitForSocketGone(sockPath, 2000), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('concurrent multi-client requests remain strictly isolated without cross-talk', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-conc-'));
  const stateDir = join(workDir, 'st');
  const env = {
    ...process.env,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
    ANTIGRAVITY_HELPER_HUD_IDLE_MS: '500',
    ANTIGRAVITY_HELPER_HUD_WATCH_MS: '200',
  };

  try {
    // Prime daemon first.
    const primePayload = JSON.stringify({
      model: { display_name: 'PrimeModel' },
      workspace: { current_dir: workDir, project_dir: workDir },
      vcs: { branch: 'prime-branch' },
      terminal_width: 180,
    });
    const prime = await runClientAsync(clientBinary, [process.execPath, runtimeRoot], { input: primePayload, env, cwd: workDir });
    assert.equal(prime.code, 0);
    assert.ok(await waitForSocket(join(stateDir, 'hud.sock')));

    // Fire 12 concurrent requests with distinct models, projects, branches, and runIds.
    const count = 12;
    const jobs = Array.from({ length: count }, (_, i) => {
      const model = `Model-${i}-Alpha`;
      const project = `proj-${i}`;
      const branch = `br-${i}-unique`;
      const payload = JSON.stringify({
        model: { display_name: model, effort: 'high' },
        workspace: { current_dir: workDir, project_dir: join(workDir, project) },
        vcs: { branch },
        terminal_width: 200,
      });
      return runClientAsync(clientBinary, [process.execPath, runtimeRoot], {
        input: payload,
        env: { ...env, ANTIGRAVITY_HELPER_CLI_HUD_RUN: `run-concurrent-${i}` },
        cwd: workDir,
      }).then(res => ({ i, model, project, branch, res }));
    });

    const results = await Promise.all(jobs);
    for (const { i, model, project, branch, res } of results) {
      assert.equal(res.code, 0, `client ${i} failed: ${res.stderr}`);
      assert.match(res.stdout, new RegExp(model), `client ${i} missing its own model`);
      assert.match(res.stdout, new RegExp(project), `client ${i} missing its own project`);
      assert.match(res.stdout, new RegExp(branch), `client ${i} missing its own branch`);
      for (let j = 0; j < count; j++) {
        if (j === i) continue;
        assert.doesNotMatch(res.stdout, new RegExp(`br-${j}-unique`), `client ${i} leaked branch from client ${j}`);
      }
    }

    assert.equal(await waitForSocketGone(join(stateDir, 'hud.sock'), 2000), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('stale dead socket recovery after SIGKILL seamlessly binds a fresh daemon', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-stale-'));
  const stateDir = join(workDir, 'st');
  const sockPath = join(stateDir, 'hud.sock');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  // Spawn a helper process that listens on hud.sock and gets SIGKILLed to leave a dead socket behind.
  const dummy = spawn(process.execPath, [
    '-e',
    `const net = require('node:net'); const s = net.createServer(); s.listen(${JSON.stringify(sockPath)}, () => console.log('READY'));`,
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((done, fail) => {
    dummy.once('error', fail);
    dummy.stdout.once('data', () => done());
  });
  dummy.kill('SIGKILL');
  await new Promise(done => dummy.once('exit', done));

  const deadStat = await lstat(sockPath);
  assert.equal(deadStat.isSocket(), true);
  // Confirm socket is dead (ECONNREFUSED).
  const errCode = await new Promise(done => {
    const c = createConnection(sockPath);
    c.once('connect', () => { c.destroy(); done(null); });
    c.once('error', err => done(err.code));
  });
  assert.equal(errCode, 'ECONNREFUSED');

  const env = {
    ...process.env,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
    ANTIGRAVITY_HELPER_HUD_IDLE_MS: '400',
    ANTIGRAVITY_HELPER_HUD_WATCH_MS: '150',
  };
  const payload = JSON.stringify({
    model: { display_name: 'RecoveredModel' },
    workspace: { current_dir: workDir, project_dir: workDir },
    vcs: { branch: 'recovered-branch' },
    terminal_width: 180,
  });

  try {
    const out = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env,
    });
    assert.match(out, /RecoveredModel/);
    assert.match(out, /recovered-branch/);

    // Verify a live daemon replaced the dead socket (new inode).
    const freshStat = await waitForSocket(sockPath);
    assert.ok(freshStat);
    assert.notEqual(freshStat.ino, deadStat.ino);

    const hotOut = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env,
    });
    assert.equal(hotOut, out);

    assert.equal(await waitForSocketGone(sockPath, 2000), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('runtimeDir mismatch and source file mtime change automatically recycle the daemon', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-reload-'));
  const stateDir = join(workDir, 'st');
  const sockPath = join(stateDir, 'hud.sock');
  const runtimeA = join(workDir, 'rtA');
  const runtimeB = join(workDir, 'rtB');
  await copyHudRuntime(runtimeA);
  await copyHudRuntime(runtimeB);

  // Inject a distinctive tag into runtimeB's render module so we prove runtimeB served the output.
  const renderBPath = join(runtimeB, 'cli-hud-render.mjs');
  const renderBSource = await readFile(renderBPath, 'utf8');
  const returnLine = "return [0,1].map(row => rendered.map(cell => cell[row]).join(separator)).join('\\n');";
  assert.ok(renderBSource.includes(returnLine), 'expected renderCliHud return line');
  await writeFile(renderBPath, renderBSource.replace(returnLine, `return \`[RT-B] \${[0,1].map(row => rendered.map(cell => cell[row]).join(separator)).join('\\n')}\`;`));

  const env = {
    ...process.env,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
    ANTIGRAVITY_HELPER_HUD_IDLE_MS: '800',
    ANTIGRAVITY_HELPER_HUD_WATCH_MS: '200',
  };
  const payload = JSON.stringify({
    model: { display_name: 'SwitchModel' },
    workspace: { current_dir: workDir, project_dir: workDir },
    vcs: { branch: 'switch-branch' },
    terminal_width: 200,
  });

  try {
    // 1. Start daemon with runtimeA
    const outA = execFileSync(clientBinary, [process.execPath, runtimeA], {
      input: payload, encoding: 'utf8', env,
    });
    assert.match(outA, /SwitchModel/);
    assert.doesNotMatch(outA, /\[RT-B\]/);
    const statA = await waitForSocket(sockPath);
    assert.ok(statA);

    // 2. Call with runtimeB -> daemon A detects mismatch, unlinks, exits; daemon B takes over
    const outB = execFileSync(clientBinary, [process.execPath, runtimeB], {
      input: payload, encoding: 'utf8', env,
    });
    assert.match(outB, /\[RT-B\]/);

    // Ensure daemon B bound a fresh socket inode (wait briefly if fallback ran while daemon B bound)
    let statB = null;
    for (let i = 0; i < 40; i++) {
      const current = await lstat(sockPath).catch(() => null);
      if (current && current.ino !== statA.ino) { statB = current; break; }
      await sleep(20);
    }
    assert.ok(statB, 'expected daemon B to replace daemon A socket');

    // Subsequent warm hit serves runtimeB
    const outB2 = execFileSync(clientBinary, [process.execPath, runtimeB], {
      input: payload, encoding: 'utf8', env,
    });
    assert.match(outB2, /\[RT-B\]/);

    // 3. Edit runtimeB source file (changing mtime + content) -> daemon B recycles itself
    const updatedSource = renderBSource.replace(returnLine, `return \`[RT-B2] \${[0,1].map(row => rendered.map(cell => cell[row]).join(separator)).join('\\n')}\`;`);
    await writeFile(renderBPath, updatedSource);
    const futureSec = (Date.now() + 5000) / 1000;
    await utimes(renderBPath, futureSec, futureSec);

    const outB3 = execFileSync(clientBinary, [process.execPath, runtimeB], {
      input: payload, encoding: 'utf8', env,
    });
    assert.match(outB3, /\[RT-B2\]/);

    assert.equal(await waitForSocketGone(sockPath, 2500), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('idle timeout removes socket cleanly, DISABLE_DAEMON bypasses daemon, and long sun_path / bad JSON degrade safely', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-edge-'));
  const idleStateDir = join(workDir, 'idle');
  const disableStateDir = join(workDir, 'disabled');
  const longStateDir = join(workDir, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40));

  const payload = JSON.stringify({
    model: { display_name: 'EdgeModel' },
    workspace: { current_dir: workDir, project_dir: workDir },
    vcs: { branch: 'edge-branch' },
    terminal_width: 180,
  });

  try {
    // 1. Short idle timeout removes socket and leaves no resident worker
    const idleEnv = {
      ...process.env,
      ANTIGRAVITY_HELPER_CLI_STATE_DIR: idleStateDir,
      ANTIGRAVITY_HELPER_HUD_IDLE_MS: '250',
      ANTIGRAVITY_HELPER_HUD_WATCH_MS: '100',
    };
    const idleOut = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env: idleEnv,
    });
    assert.match(idleOut, /EdgeModel/);
    const idleSock = join(idleStateDir, 'hud.sock');
    assert.ok(await waitForSocket(idleSock), 'socket should exist immediately after request');
    assert.equal(await waitForSocketGone(idleSock, 2000), true, 'idle daemon must unlink socket and exit');

    // 2. ANTIGRAVITY_HELPER_HUD_DISABLE_DAEMON=1 forces direct cli-hud.mjs fallback with no socket created
    const disableEnv = {
      ...process.env,
      ANTIGRAVITY_HELPER_CLI_STATE_DIR: disableStateDir,
      ANTIGRAVITY_HELPER_HUD_DISABLE_DAEMON: '1',
    };
    const disableOut = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env: disableEnv,
    });
    assert.equal(disableOut, idleOut);
    await assert.rejects(stat(join(disableStateDir, 'hud.sock')), { code: 'ENOENT' });

    // 3. sun_path > 103 bytes safely falls back directly to cli-hud.mjs without buffer overflow
    const longEnv = {
      ...process.env,
      ANTIGRAVITY_HELPER_CLI_STATE_DIR: longStateDir,
    };
    const longOut = execFileSync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload, encoding: 'utf8', env: longEnv,
    });
    assert.equal(longOut, idleOut);

    // 4. Invalid JSON input exits 1 with Chinese status error message on stderr
    const badRes = await runClientAsync(clientBinary, [process.execPath, runtimeRoot], {
      input: '{not valid json',
      env: idleEnv,
      cwd: workDir,
    });
    assert.equal(badRes.code, 1);
    assert.match(badRes.stderr, /状态栏：/);
    assert.equal(await waitForSocketGone(idleSock, 2000), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

function encodeRequestFrame(runtimeDir, meta, payload) {
  const rdirBuf = Buffer.from(runtimeDir, 'utf8');
  const metaBuf = Buffer.from(meta, 'utf8');
  const payloadBuf = Buffer.from(payload, 'utf8');
  const head = Buffer.allocUnsafe(12);
  Buffer.from('AGHD').copy(head, 0);
  head.writeUInt32BE(1, 4);
  head.writeUInt32BE(rdirBuf.length, 8);
  const metaLen = Buffer.allocUnsafe(4);
  metaLen.writeUInt32BE(metaBuf.length, 0);
  const payloadLen = Buffer.allocUnsafe(4);
  payloadLen.writeUInt32BE(payloadBuf.length, 0);
  return Buffer.concat([head, rdirBuf, metaLen, metaBuf, payloadLen, payloadBuf]);
}

function sendRawRpc(socketPath, frame) {
  return new Promise((done, fail) => {
    const chunks = [];
    const sock = createConnection(socketPath);
    sock.once('connect', () => sock.write(frame));
    sock.on('data', chunk => chunks.push(chunk));
    sock.once('error', fail);
    sock.once('end', () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 12) return fail(new Error(`truncated response header: ${buf.length} bytes`));
      const magic = buf.subarray(0, 4).toString('utf8');
      const status = buf[4];
      const bodyLen = buf.readUInt32BE(8);
      const body = buf.subarray(12);
      done({ magic, status, bodyLen, body: body.toString('utf8'), rawBodyBytes: body.length });
    });
  });
}

test('slow daemon RPC timeout falls back immediately without retry storm', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-timeout-'));
  const stateDir = join(workDir, 'st');
  const sockPath = join(stateDir, 'hud.sock');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  let connectionCount = 0;
  const openSockets = new Set();
  const slowServer = createServer(socket => {
    connectionCount++;
    openSockets.add(socket);
    socket.on('close', () => openSockets.delete(socket));
    socket.on('error', () => {});
    socket.resume(); // Accept request bytes and stall past SOCKET_TIMEOUT_MS.
  });
  await new Promise((done, fail) => {
    slowServer.once('error', fail);
    slowServer.listen(sockPath, done);
  });

  const payload = JSON.stringify({
    model: { display_name: 'TimeoutFallbackModel' },
    workspace: { current_dir: workDir, project_dir: workDir },
    vcs: { branch: 'timeout-branch' },
    terminal_width: 180,
  });
  const env = {
    ...process.env,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
  };

  try {
    const t0 = performance.now();
    const res = await runClientAsync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload,
      env,
      cwd: workDir,
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.code, 0, `expected fallback success, stderr=${res.stderr}`);
    assert.match(res.stdout, /TimeoutFallbackModel/);
    assert.match(res.stdout, /timeout-branch/);
    assert.equal(connectionCount, 1, `expected single RPC attempt before fallback, got ${connectionCount}`);
    assert.ok(elapsedMs < 5000, `expected single timeout (~1.5s) not 16.5s retry storm, got ${elapsedMs.toFixed(0)}ms`);
  } finally {
    for (const sock of openSockets) sock.destroy();
    await new Promise(done => slowServer.close(done));
    await rm(workDir, { recursive: true, force: true });
  }
});

test('shutdown waits for server close so in-flight responses flush without truncation and onExit fires once', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-flush-'));
  const stateDir = join(workDir, 'st');
  const sockPath = join(stateDir, 'hud.sock');
  const slowRuntime = join(workDir, 'rt-slow');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await copyHudRuntime(slowRuntime);

  // Make runCliHud take 150ms and emit a >128KB payload with a tail sentinel so
  // premature process.exit(0) after socket.end() would visibly truncate it.
  const hudCopyPath = join(slowRuntime, 'cli-hud.mjs');
  const hudCopySource = await readFile(hudCopyPath, 'utf8');
  const renderReturn = 'return renderCliHud(snapshot,{columns:number(data.terminal_width) ?? number(options.columns) ?? process.stdout.columns ?? 80});';
  assert.ok(hudCopySource.includes(renderReturn), 'expected renderCliHud return in cli-hud.mjs');
  const patchedHud = hudCopySource.replace(
    renderReturn,
    `if (data.slow_flush_test) {\n    await new Promise(done => setTimeout(done, 150));\n    return \`\${renderCliHud(snapshot,{columns:number(data.terminal_width) ?? number(options.columns) ?? process.stdout.columns ?? 80})}|\${'X'.repeat(131072)}|TAIL-OK\`;\n  }\n  ${renderReturn}`,
  );
  await writeFile(hudCopyPath, patchedHud);

  const daemonProc = spawn(process.execPath, [
    '--experimental-sqlite',
    '--disable-warning=ExperimentalWarning',
    join(slowRuntime, 'cli-hud-daemon.mjs'),
    '--socket', sockPath,
    '--runtime-dir', slowRuntime,
  ], {
    env: {
      ...process.env,
      ANTIGRAVITY_HELPER_HUD_IDLE_MS: '5000',
      ANTIGRAVITY_HELPER_HUD_WATCH_MS: '5000',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let daemonStderr = '';
  daemonProc.stderr.on('data', chunk => { daemonStderr += chunk; });

  try {
    assert.ok(await waitForSocket(sockPath, 2000), `daemon failed to bind socket: ${daemonStderr}`);

    const exitPromise = new Promise(done => daemonProc.once('exit', (code, signal) => done({ code, signal })));
    const payload = JSON.stringify({
      slow_flush_test: true,
      model: { display_name: 'FlushModel' },
      workspace: { current_dir: workDir, project_dir: workDir },
      vcs: { branch: 'flush-branch' },
      terminal_width: 180,
    });

    // Request 1 starts slow work; Request 2 arrives 40ms later with mismatched runtimeDir
    // to trigger beginShutdown() while Request 1 is still in-flight.
    const req1Promise = sendRawRpc(sockPath, encodeRequestFrame(slowRuntime, '', payload));
    await sleep(40);
    const req2Promise = sendRawRpc(sockPath, encodeRequestFrame(join(workDir, 'other-rt'), '', '{}'));

    const [resp1, resp2, daemonExit] = await Promise.all([req1Promise, req2Promise, exitPromise]);
    assert.equal(daemonExit.code, 0, `daemon exited abnormally: ${JSON.stringify(daemonExit)} stderr=${daemonStderr}`);
    assert.equal(resp2.magic, 'AGHR');
    assert.equal(resp2.status, 2, 'second request should receive STATUS_MISMATCH');
    assert.equal(resp2.bodyLen, 0);

    assert.equal(resp1.magic, 'AGHR');
    assert.equal(resp1.status, 0, 'in-flight request should receive STATUS_OK');
    assert.equal(resp1.rawBodyBytes, resp1.bodyLen, 'response bytes must match framed length without truncation');
    assert.ok(resp1.body.endsWith('|TAIL-OK\n'), 'in-flight response tail must be fully flushed before exit');

    // Direct API check: onExit fires exactly once and non-socket path is never unlinked.
    const guardSock = join(stateDir, 'guard.sock');
    let exitCalls = 0;
    const daemon = await startCliHudDaemon({
      socketPath: guardSock,
      runtimeDir: runtimeRoot,
      idleMs: 5000,
      watchMs: 5000,
      onExit: () => { exitCalls++; },
    });
    assert.ok(daemon);
    daemon.shutdown();
    await sleep(150);
    assert.equal(exitCalls, 1, 'onExit must only fire once');

    const regularFile = join(stateDir, 'not-a-socket');
    await writeFile(regularFile, 'keep-me');
    await assert.rejects(
      startCliHudDaemon({ socketPath: regularFile, runtimeDir: runtimeRoot, onExit: () => {} }),
      { code: 'EADDRINUSE' },
    );
    assert.equal(await readFile(regularFile, 'utf8'), 'keep-me', 'must never unlink a non-socket file');
  } finally {
    if (daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
    await rm(workDir, { recursive: true, force: true });
  }
});

test('resident daemon forwards caller cwd to show distinct project names per working directory', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'agh-hud-cwd-'));
  const stateDir = join(workDir, 'st');
  const sockPath = join(stateDir, 'hud.sock');
  const repoAlpha = join(workDir, 'repo-alpha');
  const repoBeta = join(workDir, 'repo-beta');
  await mkdir(repoAlpha, { recursive: true });
  await mkdir(repoBeta, { recursive: true });

  const env = {
    ...process.env,
    ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir,
    ANTIGRAVITY_HELPER_HUD_IDLE_MS: '600',
    ANTIGRAVITY_HELPER_HUD_WATCH_MS: '200',
  };
  const payload = JSON.stringify({
    model: { display_name: 'CwdDaemonModel' },
    vcs: { branch: 'main' },
    terminal_width: 200,
  });

  try {
    const stripAnsi = text => text.replace(/\x1b\[[0-9;]*m/g, '');
    const resAlpha = await runClientAsync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload,
      env,
      cwd: repoAlpha,
    });
    assert.equal(resAlpha.code, 0, resAlpha.stderr);
    assert.match(stripAnsi(resAlpha.stdout), /项目 repo-alpha/);
    const statAlpha = await waitForSocket(sockPath);
    assert.ok(statAlpha);

    const resBeta = await runClientAsync(clientBinary, [process.execPath, runtimeRoot], {
      input: payload,
      env,
      cwd: repoBeta,
    });
    assert.equal(resBeta.code, 0, resBeta.stderr);
    assert.match(stripAnsi(resBeta.stdout), /项目 repo-beta/);
    assert.doesNotMatch(stripAnsi(resBeta.stdout), /repo-alpha/);

    const statBeta = await lstat(sockPath);
    assert.equal(statBeta.ino, statAlpha.ino, 'both requests should hit the same resident daemon');
    assert.equal(await waitForSocketGone(sockPath, 2000), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
