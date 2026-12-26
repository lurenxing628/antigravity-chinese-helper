import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCliArguments, parseContextK, readCliContext, cliHelp, launchCliSession, main, cliHudCommand, withInteractiveCliHud } from '../runtime/cli.mjs';
import { collectCliMainContextPatch } from '../runtime/cli-context.mjs';
import { DEFAULT_CLI_BUILD_RETENTION, pruneOldCliBuilds } from '../runtime/cli-build.mjs';

test('context arguments use decimal K and M, with an explicit default', () => {
  assert.equal(parseContextK('500'), 500000);
  assert.equal(parseContextK('500K'), 500000);
  assert.equal(parseContextK('1M'), 1000000);
  assert.equal(parseContextK('default'), null);
  for (const value of ['0', '-1', '500tokens', '2147484', undefined]) assert.throws(() => parseContextK(value));
});

test('helper options never consume option-looking prompt contents', () => {
  const parsed = parseCliArguments(['--main-context', '500', '-p', '--subagent-context', '--output-format', 'json'], {contextOverridesEnabled:true});
  assert.deepEqual(parsed.overrides, { mainTokens:500000 });
  assert.deepEqual(parsed.args, ['-p', '--subagent-context', '--output-format', 'json']);
  assert.equal(parsed.command, null);
  assert.equal(parseCliArguments(['--', '-p', '--version']).version, false);
  assert.equal(parseCliArguments(['--', '--version']).version, true);
  const forwarded = parseCliArguments(['--', '--main-context', '500', '-p', '--help'], {contextOverridesEnabled:true});
  assert.deepEqual(forwarded.args, ['--main-context', '500', '-p', '--help']);
  assert.deepEqual(forwarded.overrides, {});
  assert.equal(forwarded.help, false);
});

test('native install and service commands retain their executable path', () => {
  assert.equal(parseCliArguments(['--model', 'update', 'install']).command, 'install');
  assert.equal(parseCliArguments(['--', '--settings', '{}', 'remote-control', 'status']).command, 'remote-control');
  assert.equal(parseCliArguments(['-p', 'update']).command, null);
  assert.equal(parseCliArguments(['--resolve-binary']).resolveBinary, true);
  assert.equal(parseCliArguments(['--', '--resolve-binary']).resolveBinary, false);
});


test('disabled context entries are rejected while prompt values remain untouched', async () => {
  for (const argv of [['context'], ['--main-context','500'], ['--subagent-context=128'],
    ['--','--main-context','500'], ['--','context']]) {
    assert.throws(() => parseCliArguments(argv), /上下文调节功能已停用/);
  }
  await assert.rejects(main(['context'], {stateDir:'/not-read'}), /上下文调节功能已停用/);
  assert.deepEqual(parseCliArguments(['-p','--main-context']).args, ['-p','--main-context']);
  assert.deepEqual(parseCliArguments(['--','-p','--subagent-context']).args, ['-p','--subagent-context']);
  assert.deepEqual(await readCliContext('/not-read'), {mainTokens:null,subagentTokens:null});
  assert.doesNotMatch(cliHelp(), /agy-zh context|--main-context|--subagent-context/);
  assert.match(cliHelp(), /原生默认/);
  assert.equal(collectCliMainContextPatch(null, null, 500000), null);
});

test('disabled context launches the native process without a budget layout or bridge', async () => {
  let ready = false;
  const code = await launchCliSession({ binaryPath:process.execPath,
    args:['--eval','process.exit(7)'], stdio:'ignore', subagentTokens:500000,
    layout:{}, machExecutablePath:'/not-used', launchExecutablePath:'/not-used',
    onReady({ runtime, pid }) { ready = true; assert.equal(runtime, null); assert(Number.isSafeInteger(pid)); },
  });
  assert.equal(code, 7);
  assert(ready);
});

test('cli.mjs lazy-loads heavy build and subcommand modules on demand', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../runtime/cli.mjs', import.meta.url), 'utf8');
  for (const heavy of [
    './cli-build.mjs',
    './native-copy.mjs',
    './cli-screen-check.mjs',
    './backend-runtime.mjs',
    './cli-native-help.mjs',
    './cli-command-output.mjs',
    './cli-hud.mjs',
    './cli-server-daemon.mjs',
  ]) {
    assert.doesNotMatch(source, new RegExp(`^import\\s+[^;]*?from\\s+['"]${heavy.replace('.', '\\.')}['"]`, 'm'),
      `${heavy} must be lazy-imported rather than statically imported at top level`);
  }
});

test('cliHudCommand and withInteractiveCliHud prefer executable cli-hud-client and fall back cleanly to node cli-hud.mjs', async t => {
  const base = await mkdtemp(join(tmpdir(), 'agy-cli-hud-wiring-'));
  t.after(() => rm(base, { recursive:true, force:true }));
  const mockRuntimeDir = join(base, "it's runtime");
  await mkdir(mockRuntimeDir, { recursive:true });
  const nodePath = "/A folder/it's-node";
  const quotedNode = "'/A folder/it'\\''s-node'";
  const quotedDir = `'${mockRuntimeDir.replaceAll("'", "'\\''")}'`;
  const expectedFallback = `${quotedNode} --experimental-sqlite --disable-warning=ExperimentalWarning '${join(mockRuntimeDir, 'cli-hud.mjs').replaceAll("'", "'\\''")}'`;
  const clientPath = join(mockRuntimeDir, 'cli-hud-client');
  const expectedNative = `'${clientPath.replaceAll("'", "'\\''")}' ${quotedNode} ${quotedDir}`;

  // 1. Missing binary -> falls back to node cli-hud.mjs.
  assert.equal(cliHudCommand({ runtimeDir:mockRuntimeDir, nodePath }), expectedFallback);
  const fallbackArgs = await withInteractiveCliHud(['--model', 'demo'], { runtimeDir:mockRuntimeDir, nodePath });
  assert.equal(fallbackArgs[0], '--settings');
  assert.equal(JSON.parse(fallbackArgs[1]).statusLine.command, expectedFallback);
  assert.deepEqual(fallbackArgs.slice(2), ['--model', 'demo']);

  // 2. Non-executable file -> falls back to node cli-hud.mjs.
  await writeFile(clientPath, '#!/bin/sh\n');
  await chmod(clientPath, 0o644);
  assert.equal(cliHudCommand({ runtimeDir:mockRuntimeDir, nodePath }), expectedFallback);

  // 3. Directory named cli-hud-client (has X_OK on POSIX) -> falls back to node cli-hud.mjs.
  await rm(clientPath);
  await mkdir(clientPath, { mode:0o755 });
  assert.equal(cliHudCommand({ runtimeDir:mockRuntimeDir, nodePath }), expectedFallback);
  await rm(clientPath, { recursive:true });

  // 4. Executable regular file -> prefers native cli-hud-client command and preserves explicit statusLine.
  await writeFile(clientPath, '#!/bin/sh\n');
  await chmod(clientPath, 0o755);
  assert.equal(cliHudCommand({ runtimeDir:mockRuntimeDir, nodePath }), expectedNative);

  const nativeArgs = await withInteractiveCliHud(
    ['--settings', '{"colorScheme":"dark"}', '--model', 'demo'],
    { runtimeDir:mockRuntimeDir, nodePath },
  );
  const nativeSettings = JSON.parse(nativeArgs[1]);
  assert.equal(nativeSettings.colorScheme, 'dark');
  assert.deepEqual(nativeSettings.statusLine, {
    type: 'command',
    command: expectedNative,
    enabled: true,
    padding: 0,
    stack_with_default: false,
  });
  assert.deepEqual(nativeArgs.slice(2), ['--model', 'demo']);

  const explicitDisabled = await withInteractiveCliHud(
    ['--settings={"statusLine":{"enabled":false},"model":"mine"}'],
    { runtimeDir:mockRuntimeDir, nodePath },
  );
  assert.deepEqual(JSON.parse(explicitDisabled[1]), { statusLine:{ enabled:false }, model:'mine' });

  const explicitCustom = await withInteractiveCliHud(
    ['--settings={"statusLine":{"type":"command","command":"custom-hud"}}'],
    { runtimeDir:mockRuntimeDir, nodePath },
  );
  assert.deepEqual(JSON.parse(explicitCustom[1]), { statusLine:{ type:'command', command:'custom-hud' } });
});

async function createFakeCliVersion(buildsRoot, version, { copyName = '.copy-active', builtAt, binaryBytes = 1024 }) {
  const versionDir = join(buildsRoot, version);
  const copyDir = join(versionDir, copyName);
  await mkdir(copyDir, { recursive: true });
  const binaryPath = join(copyDir, 'agy');
  const receiptPath = join(copyDir, 'copy.json');
  const receiptBody = JSON.stringify({ version, builtAt });
  await writeFile(binaryPath, Buffer.alloc(binaryBytes, 0x42));
  await writeFile(receiptPath, receiptBody);
  await symlink(copyName, join(versionDir, 'current'));
  await symlink('current/agy', join(versionDir, 'agy'));
  await symlink('current/copy.json', join(versionDir, 'copy.json'));
  const when = new Date(builtAt);
  await utimes(copyDir, when, when);
  await utimes(versionDir, when, when);
  return { versionDir, copyDir, binaryPath, totalBytes: binaryBytes + Buffer.byteLength(receiptBody) };
}

test('pruneOldCliBuilds retains 2 versions by default, prunes stale orphan .copy-* dirs, and protects active PIDs', async t => {
  assert.equal(DEFAULT_CLI_BUILD_RETENTION, 2);
  const stateDir = await mkdtemp(join(tmpdir(), 'agy-cli-prune-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const buildsRoot = join(stateDir, 'builds');
  await mkdir(buildsRoot, { recursive: true });

  const now = 1_750_000_000_000;
  const v1 = await createFakeCliVersion(buildsRoot, '1.6.1', { builtAt: now - 4 * 86_400_000, binaryBytes: 1000 });
  const v2 = await createFakeCliVersion(buildsRoot, '1.6.2', { builtAt: now - 3 * 86_400_000, binaryBytes: 2000 });
  const v3 = await createFakeCliVersion(buildsRoot, '1.6.3', { builtAt: now - 2 * 86_400_000, binaryBytes: 3000 });
  const v4 = await createFakeCliVersion(buildsRoot, '1.6.4', { builtAt: now - 1 * 86_400_000, binaryBytes: 4000 });
  await writeFile(join(buildsRoot, 'source-version.json'), JSON.stringify({ version: '1.6.4' }));

  // Inside retained 1.6.4, create 3 extra .copy-* dirs:
  // 1) .copy-fresh: modified 3 min ago (<= 10 min) -> must KEEP
  // 2) .copy-busy: modified 30 min ago (> 10 min) BUT referenced by a running agy tab -> must SKIP
  // 3) .copy-orphan: modified 30 min ago (> 10 min) and NOT referenced -> must REMOVE
  const freshCopy = join(v4.versionDir, '.copy-fresh');
  const busyCopy = join(v4.versionDir, '.copy-busy');
  const orphanCopy = join(v4.versionDir, '.copy-orphan');
  await Promise.all([
    mkdir(freshCopy, { recursive: true }),
    mkdir(busyCopy, { recursive: true }),
    mkdir(orphanCopy, { recursive: true }),
  ]);
  await writeFile(join(freshCopy, 'agy'), Buffer.alloc(500, 0x43));
  await writeFile(join(busyCopy, 'agy'), Buffer.alloc(600, 0x44));
  await writeFile(join(orphanCopy, 'agy'), Buffer.alloc(700, 0x45));
  await utimes(freshCopy, new Date(now - 3 * 60_000), new Date(now - 3 * 60_000));
  await utimes(busyCopy, new Date(now - 30 * 60_000), new Date(now - 30 * 60_000));
  await utimes(orphanCopy, new Date(now - 30 * 60_000), new Date(now - 30 * 60_000));

  // Fail-closed: ps failure must delete nothing.
  const failClosed = await pruneOldCliBuilds({
    stateDir,
    now,
    listRunningArgs: async () => { throw new Error('ps unavailable'); },
  });
  assert.deepEqual(failClosed.removedVersions, []);
  assert.deepEqual(failClosed.removedOrphanCopies, []);
  assert.equal(failClosed.freedBytes, 0);
  await access(v1.versionDir);
  await access(v2.versionDir);
  await access(orphanCopy);

  // Live processes hold v1 (1.6.1) and v4/.copy-busy; an unrelated prefix .copy-orphan2 must not protect .copy-orphan.
  const first = await pruneOldCliBuilds({
    stateDir,
    now,
    listRunningArgs: async () => [
      `${v1.binaryPath} --resume conv-1`,
      `${join(busyCopy, 'agy')} --model neon`,
      `${join(v4.versionDir, '.copy-orphan2', 'agy')} --other`,
    ],
  });

  assert.deepEqual(first.removedVersions, ['1.6.2']);
  assert.deepEqual(first.removedOrphanCopies, ['1.6.4/.copy-orphan']);
  assert.deepEqual(first.skippedActive.sort(), ['1.6.1', '1.6.4/.copy-busy']);
  assert.equal(first.freedBytes, v2.totalBytes + 700);

  // Retained: 1.6.4 (current), 1.6.3 (1 fallback), 1.6.1 (protected by live PID), current/fresh/busy copies in 1.6.4.
  await access(v4.versionDir);
  await access(v4.copyDir);
  await access(v3.versionDir);
  await access(v1.versionDir);
  await access(freshCopy);
  await access(busyCopy);
  await assert.rejects(access(v2.versionDir), { code: 'ENOENT' });
  await assert.rejects(access(orphanCopy), { code: 'ENOENT' });

  // Once live tabs exit, 1.6.1 and 1.6.4/.copy-busy are safely cleaned while 1.6.4 + 1.6.3 + .copy-fresh stay intact.
  const second = await pruneOldCliBuilds({
    stateDir,
    now,
    listRunningArgs: async () => [],
  });
  assert.deepEqual(second.removedVersions, ['1.6.1']);
  assert.deepEqual(second.removedOrphanCopies, ['1.6.4/.copy-busy']);
  assert.deepEqual(second.skippedActive, []);
  assert.equal(second.freedBytes, v1.totalBytes + 600);
  await access(v4.versionDir);
  await access(v4.copyDir);
  await access(v3.versionDir);
  await access(freshCopy);
  await assert.rejects(access(v1.versionDir), { code: 'ENOENT' });
  await assert.rejects(access(busyCopy), { code: 'ENOENT' });
});

test('pruneOldCliBuilds isolates per-directory permission and ENOTDIR errors without aborting remaining cleanup', async t => {
  const base = await mkdtemp(join(tmpdir(), 'agy-cli-prune-err-'));
  const lockedVersionCopy = join(base, 'perm', 'builds', '1.6.1', '.copy-active');
  const lockedOrphan = join(base, 'perm', 'builds', '1.6.4', '.copy-locked');
  t.after(async () => {
    await chmod(lockedVersionCopy, 0o700).catch(() => {});
    await chmod(lockedOrphan, 0o700).catch(() => {});
    await rm(base, { recursive: true, force: true });
  });

  // 1. ENOTDIR when builds path is a regular file -> does not throw, records skippedErrors.
  const fileState = join(base, 'notdir');
  await mkdir(fileState, { recursive: true });
  await writeFile(join(fileState, 'builds'), 'not-a-directory');
  const notDir = await pruneOldCliBuilds({ stateDir: fileState, listRunningArgs: async () => [] });
  assert.deepEqual(notDir.removedVersions, []);
  assert.deepEqual(notDir.skippedErrors, [{ target: 'builds', code: 'ENOTDIR' }]);

  // 2. Per-directory EACCES isolation for both excess versions and orphan .copy-* directories.
  const stateDir = join(base, 'perm');
  const buildsRoot = join(stateDir, 'builds');
  await mkdir(buildsRoot, { recursive: true });
  const now = 1_750_000_000_000;
  const v1 = await createFakeCliVersion(buildsRoot, '1.6.1', { builtAt: now - 4 * 86_400_000, binaryBytes: 1000 });
  const v2 = await createFakeCliVersion(buildsRoot, '1.6.2', { builtAt: now - 3 * 86_400_000, binaryBytes: 2000 });
  await createFakeCliVersion(buildsRoot, '1.6.3', { builtAt: now - 2 * 86_400_000, binaryBytes: 3000 });
  const v4 = await createFakeCliVersion(buildsRoot, '1.6.4', { builtAt: now - 1 * 86_400_000, binaryBytes: 4000 });
  await writeFile(join(buildsRoot, 'source-version.json'), JSON.stringify({ version: '1.6.4' }));

  const removableOrphan = join(v4.versionDir, '.copy-ok');
  await Promise.all([mkdir(lockedOrphan, { recursive: true }), mkdir(removableOrphan, { recursive: true })]);
  await writeFile(join(lockedOrphan, 'agy'), Buffer.alloc(600, 0x44));
  await writeFile(join(removableOrphan, 'agy'), Buffer.alloc(800, 0x45));
  const staleDate = new Date(now - 30 * 60_000);
  await utimes(lockedOrphan, staleDate, staleDate);
  await utimes(removableOrphan, staleDate, staleDate);

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    await chmod(lockedVersionCopy, 0o500);
    await chmod(lockedOrphan, 0o500);
    const res = await pruneOldCliBuilds({ stateDir, now, listRunningArgs: async () => [] });
    assert.deepEqual(res.removedVersions, ['1.6.2']);
    assert.deepEqual(res.removedOrphanCopies, ['1.6.4/.copy-ok']);
    assert.equal(res.freedBytes, v2.totalBytes + 800);
    assert.deepEqual(res.skippedErrors.map(item => item.target).sort(), ['1.6.1', '1.6.4/.copy-locked']);
    for (const item of res.skippedErrors) assert.match(item.code, /^E(?:ACCES|PERM)$/);
    await access(v1.versionDir);
    await access(lockedOrphan);
    await assert.rejects(access(v2.versionDir), { code: 'ENOENT' });
    await assert.rejects(access(removableOrphan), { code: 'ENOENT' });
  }
});
