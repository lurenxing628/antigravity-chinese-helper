import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const REMOTE_CONTROL_LAUNCHD_LABEL = 'com.google.antigravity-cli-daemon';
export const CLI_LAUNCHER_MARKER = '# AntigravityChineseHelper CLI launcher';

const truthy = value => /^(?:1|t|true|y|yes|on)$/i.test(String(value ?? '').trim());
const falsy = value => /^(?:0|f|false|n|no|off)$/i.test(String(value ?? '').trim());

export function defaultCliAppDataDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli');
}

export function cliServerDiscoveryPath(appDataDir = defaultCliAppDataDir()) {
  return join(appDataDir, 'daemon', 'cli-server.json');
}

export function remoteControlPlistPath(home = homedir()) {
  return join(home, 'Library', 'LaunchAgents', `${REMOTE_CONTROL_LAUNCHD_LABEL}.plist`);
}

export function isPidAlive(pid, kill = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function normalizeExistingPath(targetPath) {
  try { return await realpath(targetPath); }
  catch { return resolve(targetPath); }
}

export async function isLocalizedCliBinary(exePath, stateDir) {
  if (typeof exePath !== 'string' || !exePath) return false;
  const [resolvedExe, resolvedBuilds] = await Promise.all([
    normalizeExistingPath(exePath),
    normalizeExistingPath(join(resolve(stateDir), 'builds')),
  ]);
  const rel = relative(resolvedBuilds, resolvedExe);
  return Boolean(rel) && !rel.startsWith('..') && !rel.startsWith('/');
}

/**
 * Mirrors agy 1.6.x main.shouldAttachSharedServer so interactive sessions know
 * whether they will attach to the background shared CLI server.
 */
export function usesSharedServer(args = [], env = process.env) {
  if (falsy(env.AGY_ENABLE_SHARED_SERVER)) return false;
  if (truthy(env.AGY_CLI_EMBEDDED) || truthy(env.AGY_ADC_AUTH)) return false;
  if (env.ANTIGRAVITY_VSCODE_HOST) return false;
  for (const arg of args) {
    if (arg === '--') break;
    if (/^--no-server(?:=(?:1|t|true|y|yes|on))?$/i.test(arg)) return false;
    if (/^(?:-p|--print|--prompt|--hub|--remote-agent)(?:=|$)/.test(arg)) return false;
  }
  return true;
}

export async function readRunningCliServer({
  appDataDir = defaultCliAppDataDir(),
  stateDir,
  kill = process.kill,
} = {}) {
  let raw;
  try {
    raw = JSON.parse(await readFile(cliServerDiscoveryPath(appDataDir), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!raw || typeof raw !== 'object' || !isPidAlive(raw.pid, kill)) return null;
  const localized = stateDir ? await isLocalizedCliBinary(raw.exePath, stateDir) : false;
  return {
    pid: raw.pid,
    port: raw.port ?? null,
    version: typeof raw.version === 'string' ? raw.version : '',
    binaryId: typeof raw.binaryId === 'string' ? raw.binaryId : '',
    exePath: typeof raw.exePath === 'string' ? raw.exePath : '',
    mode: typeof raw.mode === 'string' ? raw.mode : 'local',
    logFile: typeof raw.logFile === 'string' ? raw.logFile : '',
    localized,
  };
}

export function parseServerStatusOutput(stdout = '') {
  const statusMatch = /^Status:\s*(\S+)/m.exec(stdout);
  const turnsMatch = /^Active turns:\s*(\d+)\s*$/m.exec(stdout);
  const status = statusMatch?.[1] ?? null;
  const activeTurns = turnsMatch ? Number(turnsMatch[1]) : null;
  const activeTitles = [];
  if (turnsMatch) {
    const after = stdout.slice(turnsMatch.index + turnsMatch[0].length);
    for (const line of after.split(/\r?\n/)) {
      const item = /^\s*-\s+(.+)$/.exec(line);
      if (item) activeTitles.push(item[1].trim());
      else if (line.trim()) break;
    }
  }
  return { status, activeTurns, activeTitles };
}

const ACTIVITY_CACHE_TTL_MS = 2000;
const activityCacheByExec = new WeakMap();

function getActivityCache(execFn) {
  let cache = activityCacheByExec.get(execFn);
  if (!cache) {
    cache = new Map();
    activityCacheByExec.set(execFn, cache);
  }
  return cache;
}

function invalidateActivityCache(execFn, pid, binaryPath) {
  const cache = activityCacheByExec.get(execFn);
  if (cache) cache.delete(`${pid ?? ''}\0${binaryPath}`);
}

export async function inspectRunningServerActivity(binaryPath, {
  env = process.env,
  execFn = exec,
  timeout = 8000,
  pid = null,
  cacheTtlMs = ACTIVITY_CACHE_TTL_MS,
  now = Date.now,
} = {}) {
  const cacheKey = `${pid ?? ''}\0${binaryPath}`;
  const cache = cacheTtlMs > 0 ? getActivityCache(execFn) : null;
  if (cache) {
    const cached = cache.get(cacheKey);
    if (cached && now() - cached.at < cacheTtlMs) {
      return { ...cached.value, activeTitles: [...cached.value.activeTitles] };
    }
  }
  let result;
  try {
    const { stdout } = await execFn(binaryPath, ['server', 'status'], {
      timeout,
      maxBuffer: 256 * 1024,
      env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    result = parseServerStatusOutput(stdout);
  } catch (error) {
    if (typeof error?.stdout === 'string' && error.stdout.trim()) {
      result = parseServerStatusOutput(error.stdout);
    } else {
      result = { status: null, activeTurns: null, activeTitles: [] };
    }
  }
  if (cache && (result.status !== null || result.activeTurns !== null)) {
    cache.set(cacheKey, { at: now(), value: { ...result, activeTitles: [...result.activeTitles] } });
  }
  return result;
}

function xmlUnescape(value) {
  return value
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function xmlEscape(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Rewrite the LaunchAgent shell command (`exec '<old-binary>' 'remote-control' 'serve' ...`)
 * so launchd invokes the stable agy-zh launcher instead of an ephemeral cached binary or
 * the unlocalized official binary.
 */
export function rewriteRemoteControlPlist(plistXml, launcherPath) {
  if (typeof plistXml !== 'string' || !plistXml.includes('<key>ProgramArguments</key>')) {
    throw new Error('LaunchAgent plist 缺少 ProgramArguments');
  }
  if (typeof launcherPath !== 'string' || !launcherPath) {
    throw new Error('缺少稳定的 agy-zh 启动器路径');
  }
  const blockPattern = /(<key>ProgramArguments<\/key>\s*<array>)([\s\S]*?)(<\/array>)/;
  const blockMatch = blockPattern.exec(plistXml);
  if (!blockMatch) throw new Error('无法解析 LaunchAgent 的 ProgramArguments');

  let replaced = false;
  let changed = false;
  const updatedBody = blockMatch[2].replace(/<string>([\s\S]*?)<\/string>/g, (full, encoded) => {
    const decoded = xmlUnescape(encoded);
    const execMatch = /^exec\s+('(?:[^']|'\\'')*'|[^\s]+)(\s+[\s\S]*)$/.exec(decoded);
    if (!execMatch) return full;
    const rest = execMatch[2];
    if (!/(?:^|\s)'?remote-control'?(?:\s|$)/.test(rest) || !/(?:^|\s)'?serve'?(?:\s|$)/.test(rest)) {
      return full;
    }
    replaced = true;
    const nextCommand = `exec ${shellSingleQuote(launcherPath)}${rest}`;
    if (nextCommand !== decoded) changed = true;
    return `<string>${xmlEscape(nextCommand)}</string>`;
  });

  if (!replaced) {
    throw new Error('LaunchAgent plist 中未找到 remote-control serve 启动命令');
  }
  const content = plistXml.slice(0, blockMatch.index) +
    blockMatch[1] + updatedBody + blockMatch[3] +
    plistXml.slice(blockMatch.index + blockMatch[0].length);
  return { content, changed };
}

export async function findStableCliLauncher({
  env = process.env,
  home = homedir(),
} = {}) {
  const candidates = [
    env.ANTIGRAVITY_HELPER_CLI_LAUNCHER,
    join(home, '.local', 'bin', 'agy-zh'),
  ].filter(Boolean);
  for (const candidate of new Set(candidates)) {
    try {
      await access(candidate, constants.X_OK);
      const resolved = await realpath(candidate);
      const content = await readFile(resolved, 'utf8');
      if (content.includes(CLI_LAUNCHER_MARKER)) return resolved;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function atomicWriteFile(filePath, content, mode = 0o644) {
  const folder = dirname(filePath);
  const temporary = await mkdtemp(join(folder, '.plist-'));
  try {
    const pending = join(temporary, 'file');
    await writeFile(pending, content, { mode });
    await rename(pending, filePath);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function reloadRemoteControlLaunchAgent({
  plistPath = remoteControlPlistPath(),
  label = REMOTE_CONTROL_LAUNCHD_LABEL,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  execFn = exec,
  sleepFn = delay,
} = {}) {
  if (!Number.isSafeInteger(uid)) throw new Error('无法获取当前用户 UID');
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  await execFn('/bin/launchctl', ['bootout', target], { timeout: 10000 }).catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      await execFn('/bin/launchctl', ['print', target], { timeout: 3000 });
      await sleepFn(100);
    } catch {
      break;
    }
  }
  await execFn('/bin/launchctl', ['bootstrap', domain, plistPath], { timeout: 15000 });
}

export async function waitForLocalizedCliServer({
  appDataDir = defaultCliAppDataDir(),
  stateDir,
  previousPid = null,
  expectedVersion = null,
  timeoutMs = 15000,
  kill = process.kill,
  sleepFn = delay,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await readRunningCliServer({ appDataDir, stateDir, kill });
    if (current && current.localized &&
        (previousPid === null || current.pid !== previousPid) &&
        (!expectedVersion || current.version === expectedVersion)) {
      return current;
    }
    await sleepFn(200);
  }
  return null;
}

export async function adoptRemoteControlLaunchAgent({
  launcherPath,
  plistPath = remoteControlPlistPath(),
  appDataDir = defaultCliAppDataDir(),
  stateDir,
  expectedVersion = null,
  previousPid = null,
  reload = true,
  execFn = exec,
  kill = process.kill,
  sleepFn = delay,
} = {}) {
  if (!launcherPath) {
    throw new Error('未找到已安装的 agy-zh 启动器；请先运行“安装CLI汉化.command”');
  }
  const existing = await readFile(plistPath, 'utf8');
  const { content, changed } = rewriteRemoteControlPlist(existing, launcherPath);
  if (changed) await atomicWriteFile(plistPath, content, 0o644);
  if (!reload) return { changed, server: null };
  await reloadRemoteControlLaunchAgent({ plistPath, execFn, sleepFn });
  const server = await waitForLocalizedCliServer({
    appDataDir, stateDir, previousPid, expectedVersion, kill, sleepFn,
  });
  return { changed, server };
}

export async function ensureLocalizedCliServer({
  prepared,
  stateDir,
  appDataDir = defaultCliAppDataDir(),
  plistPath = remoteControlPlistPath(),
  launcherPath,
  env = process.env,
  execFn = exec,
  kill = process.kill,
  sleepFn = delay,
  log = message => console.error(message),
} = {}) {
  const [running, currentExe] = await Promise.all([
    readRunningCliServer({ appDataDir, stateDir, kill }),
    normalizeExistingPath(prepared.binaryPath),
  ]);
  if (!running) return { action: 'none', running: null };

  const runningExe = await normalizeExistingPath(running.exePath);
  if (running.localized && runningExe === currentExe) {
    return { action: 'already-current', running };
  }

  const isRemote = running.mode === 'remote-control';
  const versionDiff = Boolean(prepared.version && running.version && running.version !== prepared.version);
  const activity = await inspectRunningServerActivity(prepared.binaryPath, { env, execFn, pid: running.pid });

  if (activity.activeTurns === 0) {
    invalidateActivityCache(execFn, running.pid, prepared.binaryPath);
    if (isRemote) {
      const resolvedLauncher = launcherPath ?? await findStableCliLauncher({ env });
      if (!resolvedLauncher) {
        log(`提示：后台远程控制服务正运行${running.localized ? '旧版中文' : '官方原版'} CLI（${running.version ? `v${running.version}` : '未知版本'}，PID ${running.pid}）；未找到已安装的 agy-zh 启动器，请先运行“安装CLI汉化.command”后再执行 agy-zh remote-control restart。`);
        return { action: 'warned', running, activity };
      }
      try {
        await access(plistPath, constants.R_OK);
        log(`检测到后台远程控制服务空闲，正在平滑切换为中文 CLI ${prepared.version}…`);
        const { server } = await adoptRemoteControlLaunchAgent({
          launcherPath: resolvedLauncher,
          plistPath,
          appDataDir,
          stateDir,
          expectedVersion: prepared.version,
          previousPid: running.pid,
          reload: true,
          execFn,
          kill,
          sleepFn,
        });
        if (server) {
          log(`已将后台远程控制服务切换为中文 CLI ${server.version}（PID ${server.pid}）。`);
          return { action: 'restarted-remote', running: server, activity };
        }
        log('提示：后台远程控制服务已触发重载，但未在 15 秒内确认就绪；可运行 agy-zh server status 查看。');
        return { action: 'restarted-remote-unverified', running, activity };
      } catch (error) {
        log(`提示：自动切换后台远程控制服务失败（${error.message}），本次将继续启动；可稍后运行 agy-zh remote-control restart。`);
        return { action: 'warned', running, activity, error };
      }
    }

    try {
      log(`检测到后台共享服务空闲，正在平滑切换为中文 CLI ${prepared.version}…`);
      await execFn(prepared.binaryPath, ['server', 'restart', '--force'], {
        timeout: 20000,
        maxBuffer: 256 * 1024,
        env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      });
      const updated = await waitForLocalizedCliServer({
        appDataDir, stateDir, previousPid: running.pid, expectedVersion: prepared.version,
        timeoutMs: 8000, kill, sleepFn,
      });
      if (updated) {
        log(`已将后台共享服务切换为中文 CLI ${updated.version}（PID ${updated.pid}）。`);
        return { action: 'restarted-local', running: updated, activity };
      }
      return { action: 'restarted-local-unverified', running, activity };
    } catch (error) {
      log(`提示：自动切换后台共享服务失败（${error.message}），本次将继续启动；可稍后运行 agy-zh server restart。`);
      return { action: 'warned', running, activity, error };
    }
  }

  // Never interrupt active turns or unknown server states.
  if (!running.localized) {
    const cmd = isRemote ? 'agy-zh remote-control restart' : 'agy-zh server restart';
    const turnNote = Number.isSafeInteger(activity.activeTurns) && activity.activeTurns > 0
      ? `当前有 ${activity.activeTurns} 个活跃对话`
      : '无法确认是否空闲';
    log(`提示：后台${isRemote ? '远程控制' : '共享'}服务正运行官方原版 CLI（${running.version ? `v${running.version}` : '未知版本'}，PID ${running.pid}），${turnNote}，暂未自动切换；新建会话仍可能生成英文标题。待当前任务结束后运行 ${cmd} 即可恢复中文标题（或本次使用 agy-zh -- --no-server 独立启动）。`);
    return { action: 'warned-busy', running, activity };
  }
  if (versionDiff) {
    const cmd = isRemote ? 'agy-zh remote-control restart' : 'agy-zh server restart';
    log(`提示：后台${isRemote ? '远程控制' : '共享'}服务正运行旧版中文 CLI（v${running.version} -> v${prepared.version}，PID ${running.pid}），待当前对话结束后运行 ${cmd} 即可升级。`);
    return { action: 'warned-outdated', running, activity };
  }
  return { action: 'kept-busy-same-version', running, activity };
}

export async function isPathUsedByRunningServer(candidateDir, {
  appDataDir = defaultCliAppDataDir(),
  kill = process.kill,
} = {}) {
  const running = await readRunningCliServer({ appDataDir, kill });
  if (!running?.exePath) return false;
  const [resolvedExe, resolvedDir] = await Promise.all([
    normalizeExistingPath(running.exePath),
    normalizeExistingPath(candidateDir),
  ]);
  const rel = relative(resolvedDir, resolvedExe);
  return Boolean(rel) && !rel.startsWith('..') && !rel.startsWith('/');
}
