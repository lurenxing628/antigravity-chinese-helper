import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLI_LAUNCHER_MARKER,
  ensureLocalizedCliServer,
  findStableCliLauncher,
  inspectRunningServerActivity,
  isLocalizedCliBinary,
  isPathUsedByRunningServer,
  parseServerStatusOutput,
  readRunningCliServer,
  rewriteRemoteControlPlist,
  usesSharedServer,
} from '../runtime/cli-server-daemon.mjs';

const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>Label</key>
    <string>com.google.antigravity-cli-daemon</string>
    <key>ProgramArguments</key>
    <array>
      <string>/bin/sh</string>
      <string>-c</string>
      <string>exec &#39;/Users/demo/.local/bin/agy&#39; &#39;remote-control&#39; &#39;serve&#39;</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
  </dict>
</plist>
`;

test('usesSharedServer mirrors native shared-server attachment rules', () => {
  assert.equal(usesSharedServer([], {}), true);
  assert.equal(usesSharedServer(['--continue'], {}), true);
  assert.equal(usesSharedServer(['--', '--no-server'], {}), true);
  assert.equal(usesSharedServer(['--no-server'], {}), false);
  assert.equal(usesSharedServer(['--no-server=true'], {}), false);
  assert.equal(usesSharedServer(['-p', 'hello'], {}), false);
  assert.equal(usesSharedServer(['--hub'], {}), false);
  assert.equal(usesSharedServer(['--remote-agent'], {}), false);
  assert.equal(usesSharedServer([], { AGY_CLI_EMBEDDED: '1' }), false);
  assert.equal(usesSharedServer([], { AGY_ENABLE_SHARED_SERVER: '0' }), false);
  assert.equal(usesSharedServer([], { AGY_ADC_AUTH: 'true' }), false);
  assert.equal(usesSharedServer([], { ANTIGRAVITY_VSCODE_HOST: '1' }), false);
});

test('parseServerStatusOutput extracts status, active turn count, and titles', () => {
  assert.deepEqual(parseServerStatusOutput(`Status: running
PID: 51299
Mode: remote-control
Active turns: 2
  - Backend Performance Optimization Analysis
  - Fixing CLI Chinese Title Generation
`), {
    status: 'running',
    activeTurns: 2,
    activeTitles: [
      'Backend Performance Optimization Analysis',
      'Fixing CLI Chinese Title Generation',
    ],
  });
  assert.deepEqual(parseServerStatusOutput('Status: running\nActive turns: 0\n'), {
    status: 'running',
    activeTurns: 0,
    activeTitles: [],
  });
  assert.deepEqual(parseServerStatusOutput('Status: inactive\n'), {
    status: 'inactive',
    activeTurns: null,
    activeTitles: [],
  });
});

test('rewriteRemoteControlPlist replaces executable with stable launcher idempotently', () => {
  const first = rewriteRemoteControlPlist(samplePlist, '/Users/demo/.local/bin/agy-zh');
  assert.equal(first.changed, true);
  assert.match(first.content, /<string>exec &#39;\/Users\/demo\/\.local\/bin\/agy-zh&#39; &#39;remote-control&#39; &#39;serve&#39;<\/string>/);
  const second = rewriteRemoteControlPlist(first.content, '/Users/demo/.local/bin/agy-zh');
  assert.equal(second.changed, false);
  assert.equal(second.content, first.content);

  const quoted = rewriteRemoteControlPlist(samplePlist, "/Users/o'reilly/bin/agy-zh");
  assert.equal(quoted.changed, true);
  assert.match(quoted.content, /o&#39;\\&#39;&#39;reilly/);

  assert.throws(() => rewriteRemoteControlPlist('<plist><dict></dict></plist>', '/bin/agy-zh'), /ProgramArguments/);
});

test('readRunningCliServer and isPathUsedByRunningServer identify localized builds and live processes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-daemon-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const appDataDir = join(root, 'app-data');
  const copyDir = join(stateDir, 'builds', '1.6.4', '.copy-abc123');
  const localizedBin = join(copyDir, 'agy');
  await mkdir(join(appDataDir, 'daemon'), { recursive: true });
  await mkdir(copyDir, { recursive: true });
  await writeFile(localizedBin, '');

  assert.equal(await isLocalizedCliBinary(localizedBin, stateDir), true);
  assert.equal(await isLocalizedCliBinary('/Users/demo/.local/bin/agy', stateDir), false);

  const discovery = join(appDataDir, 'daemon', 'cli-server.json');
  await writeFile(discovery, JSON.stringify({
    pid: 4242, version: '1.6.4', exePath: localizedBin, mode: 'remote-control',
  }));
  const alive = await readRunningCliServer({ appDataDir, stateDir, kill: () => {} });
  assert.equal(alive?.pid, 4242);
  assert.equal(alive?.localized, true);
  assert.equal(await isPathUsedByRunningServer(copyDir, { appDataDir, kill: () => {} }), true);
  assert.equal(await isPathUsedByRunningServer(join(stateDir, 'builds', '1.6.4', '.copy-other1'), { appDataDir, kill: () => {} }), false);

  const dead = await readRunningCliServer({
    appDataDir, stateDir,
    kill: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
  });
  assert.equal(dead, null);
});

test('ensureLocalizedCliServer auto-switches idle official remote-control daemon and never interrupts active turns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-ensure-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const appDataDir = join(root, 'app-data');
  const launcher = join(root, 'agy-zh');
  const plistPath = join(root, 'com.google.antigravity-cli-daemon.plist');
  const copyDir = join(stateDir, 'builds', '1.6.4', '.copy-xyz789');
  const localizedBin = join(copyDir, 'agy');
  await mkdir(join(appDataDir, 'daemon'), { recursive: true });
  await mkdir(copyDir, { recursive: true });
  await writeFile(localizedBin, '');
  await writeFile(launcher, `#!/bin/zsh\n${CLI_LAUNCHER_MARKER}\n`);
  await chmod(launcher, 0o755);
  await writeFile(plistPath, samplePlist);

  assert.equal(await findStableCliLauncher({ env: { ANTIGRAVITY_HELPER_CLI_LAUNCHER: launcher } }), await import('node:fs/promises').then(fs => fs.realpath(launcher)));

  const discovery = join(appDataDir, 'daemon', 'cli-server.json');
  const writeDiscovery = data => writeFile(discovery, JSON.stringify(data));
  await writeDiscovery({ pid: 5000, version: '1.6.2', exePath: '/Users/demo/.local/bin/agy', mode: 'remote-control' });

  // Case 1: Active turns > 0 -> warn only, zero launchctl calls.
  const busyLogs = [];
  const busyCalls = [];
  const busy = await ensureLocalizedCliServer({
    prepared: { binaryPath: localizedBin, version: '1.6.4' },
    stateDir, appDataDir, plistPath, launcherPath: launcher,
    kill: () => {},
    sleepFn: async () => {},
    log: msg => busyLogs.push(msg),
    execFn: async (cmd, args) => {
      busyCalls.push([cmd, args]);
      if (args[0] === 'server' && args[1] === 'status') {
        return { stdout: 'Status: running\nActive turns: 2\n  - Task A\n  - Task B\n' };
      }
      throw new Error(`unexpected call: ${cmd} ${args.join(' ')}`);
    },
  });
  assert.equal(busy.action, 'warned-busy');
  assert.equal(busyCalls.length, 1);
  assert.match(busyLogs.join('\n'), /2 个活跃对话/);
  assert.match(await readFile(plistPath, 'utf8'), /\/Users\/demo\/\.local\/bin\/agy&#39;/);

  // Case 2: Active turns === 0 -> rewrite plist + bootout/bootstrap + verify new localized PID.
  const idleLogs = [];
  const idleCalls = [];
  let unloaded = false;
  const idle = await ensureLocalizedCliServer({
    prepared: { binaryPath: localizedBin, version: '1.6.4' },
    stateDir, appDataDir, plistPath, launcherPath: launcher,
    kill: () => {},
    sleepFn: async () => {},
    log: msg => idleLogs.push(msg),
    execFn: async (cmd, args) => {
      idleCalls.push([cmd, args]);
      if (args[0] === 'server' && args[1] === 'status') return { stdout: 'Status: running\nActive turns: 0\n' };
      if (cmd === '/bin/launchctl' && args[0] === 'bootout') { unloaded = true; return { stdout: '' }; }
      if (cmd === '/bin/launchctl' && args[0] === 'print') {
        if (unloaded) throw new Error('Could not find service');
        return { stdout: '' };
      }
      if (cmd === '/bin/launchctl' && args[0] === 'bootstrap') {
        await writeDiscovery({ pid: 6001, version: '1.6.4', exePath: localizedBin, mode: 'remote-control' });
        return { stdout: '' };
      }
      throw new Error(`unexpected call: ${cmd} ${args.join(' ')}`);
    },
  });
  assert.equal(idle.action, 'restarted-remote');
  assert.equal(idle.running?.pid, 6001);
  assert.equal(idle.running?.localized, true);
  assert.ok(idleCalls.some(([cmd, args]) => cmd === '/bin/launchctl' && args[0] === 'bootstrap'));
  assert.match(await readFile(plistPath, 'utf8'), /agy-zh&#39; &#39;remote-control&#39; &#39;serve&#39;/);

  // Case 3: Already current localized server -> fast path with zero exec calls.
  const fastCalls = [];
  const fast = await ensureLocalizedCliServer({
    prepared: { binaryPath: localizedBin, version: '1.6.4' },
    stateDir, appDataDir, plistPath, launcherPath: launcher,
    kill: () => {},
    execFn: async (...args) => { fastCalls.push(args); },
  });
  assert.equal(fast.action, 'already-current');
  assert.equal(fastCalls.length, 0);

  // Case 4: Idle local shared server (official) -> server restart --force.
  await writeDiscovery({ pid: 7000, version: '1.6.4', exePath: '/Users/demo/.local/bin/agy', mode: 'local' });
  const localCalls = [];
  const local = await ensureLocalizedCliServer({
    prepared: { binaryPath: localizedBin, version: '1.6.4' },
    stateDir, appDataDir, plistPath, launcherPath: launcher,
    kill: () => {},
    sleepFn: async () => {},
    log: () => {},
    execFn: async (cmd, args) => {
      localCalls.push([cmd, args]);
      if (args[0] === 'server' && args[1] === 'status') return { stdout: 'Status: running\nActive turns: 0\n' };
      if (args[0] === 'server' && args[1] === 'restart') {
        await writeDiscovery({ pid: 7001, version: '1.6.4', exePath: localizedBin, mode: 'local' });
        return { stdout: 'restarted\n' };
      }
      throw new Error(`unexpected call: ${cmd} ${args.join(' ')}`);
    },
  });
  assert.equal(local.action, 'restarted-local');
  assert.equal(local.running?.pid, 7001);
  assert.ok(localCalls.some(([cmd, args]) => cmd === localizedBin && args.join(' ') === 'server restart --force'));
});

test('inspectRunningServerActivity throttles repeated probes for the same (pid, binaryPath) within TTL', async () => {
  let calls = 0;
  let clock = 1000;
  const execFn = async () => {
    calls++;
    return { stdout: `Status: running\nActive turns: ${calls}\n  - Task ${calls}\n` };
  };
  const first = await inspectRunningServerActivity('/fake/agy', { execFn, pid: 1234, cacheTtlMs: 2000, now: () => clock });
  assert.equal(calls, 1);
  assert.equal(first.activeTurns, 1);

  clock += 500;
  const second = await inspectRunningServerActivity('/fake/agy', { execFn, pid: 1234, cacheTtlMs: 2000, now: () => clock });
  assert.equal(calls, 1);
  assert.deepEqual(second, first);

  const otherPid = await inspectRunningServerActivity('/fake/agy', { execFn, pid: 5678, cacheTtlMs: 2000, now: () => clock });
  assert.equal(calls, 2);
  assert.equal(otherPid.activeTurns, 2);

  clock += 2000;
  const expired = await inspectRunningServerActivity('/fake/agy', { execFn, pid: 1234, cacheTtlMs: 2000, now: () => clock });
  assert.equal(calls, 3);
  assert.equal(expired.activeTurns, 3);

  let failCalls = 0;
  const flakyExec = async () => {
    failCalls++;
    if (failCalls === 1) throw new Error('timeout');
    return { stdout: 'Status: running\nActive turns: 0\n' };
  };
  const failed = await inspectRunningServerActivity('/fake/agy', { execFn: flakyExec, pid: 9999, cacheTtlMs: 2000, now: () => clock });
  assert.equal(failed.status, null);
  const retried = await inspectRunningServerActivity('/fake/agy', { execFn: flakyExec, pid: 9999, cacheTtlMs: 2000, now: () => clock });
  assert.equal(failCalls, 2);
  assert.equal(retried.activeTurns, 0);
});
