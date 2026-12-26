#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { CliCompatibilityError } from './cli-compatibility.mjs';
import { prepareCachedCliCopy } from './cli-copy-cache.mjs';
import { CONTEXT_OVERRIDES_ENABLED } from './context-policy.mjs';

const exec = promisify(execFile);
const runtimeDir = dirname(fileURLToPath(import.meta.url));
export const defaultCliStateDir = join(homedir(), 'Library', 'Application Support', 'AntigravityChineseHelper', 'cli');
const dictionaryPath = join(runtimeDir, 'translations.json');
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

export function cliHudCommand({ runtimeDir: dir = runtimeDir, nodePath = process.execPath } = {}) {
  const clientPath = join(dir, 'cli-hud-client');
  try {
    accessSync(clientPath, constants.X_OK);
    if (statSync(clientPath).isFile()) {
      return `${shellQuote(clientPath)} ${shellQuote(nodePath)} ${shellQuote(dir)}`;
    }
  } catch {}
  return `${shellQuote(nodePath)} --experimental-sqlite --disable-warning=ExperimentalWarning ${shellQuote(join(dir, 'cli-hud.mjs'))}`;
}

export async function withInteractiveCliHud(args, { runtimeDir: dir = runtimeDir, nodePath = process.execPath, valueFlags: flags = valueFlags } = {}) {
  const { withCliHud, cliHudSettings } = await import('./cli-hud.mjs');
  const hudPath = join(dir, 'cli-hud.mjs');
  const defaultCommand = cliHudSettings({ nodePath, hudPath }).command;
  const result = await withCliHud(args, { valueFlags: flags, nodePath, hudPath });
  const preferredCommand = cliHudCommand({ runtimeDir: dir, nodePath });
  if (preferredCommand === defaultCommand) return result;
  if (result[0] === '--settings' && typeof result[1] === 'string') {
    const settings = JSON.parse(result[1]);
    if (settings?.statusLine?.type === 'command' && settings.statusLine.command === defaultCommand) {
      settings.statusLine = { ...settings.statusLine, command: preferredCommand };
      return ['--settings', JSON.stringify(settings), ...result.slice(2)];
    }
  }
  return result;
}
const valueFlags = new Set(['--add-dir', '--agent', '--conversation', '--resume', '-r', '--effort', '--hub-port', '--input-format', '--json-schema',
  '--log-file', '--mode', '--model', '--output-format', '--print', '--prompt', '-p', '--print-timeout', '--project',
  '--prompt-interactive', '-i', '--settings']);
const mayNeedNativeHelp = args => args.length > 0 && (
  ['help', 'conversations', 'mcp', 'plugin', 'plugins', 'remote-control'].includes(args[0]) ||
  args.some(arg => arg === 'help' || /^-h(?:=|$)|^--?help(?:full|short|xml|=|$)/.test(arg))
);

export function parseContextK(value) {
  if (value === 'default') return null;
  const match = /^(\d+)([kKmM]?)$/.exec(value ?? '');
  const tokens = match && Number(match[1]) * (match[2].toLowerCase() === 'm' ? 1000000 : 1000);
  if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 2147483647) {
    throw new Error('上下文请填正整数 K（例如 500 或 500K），也可填 1M；default 表示恢复默认');
  }
  return tokens;
}

export function parseCliArguments(argv, { contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED } = {}) {
  const args = [], overrides = {};
  let help = false, collect = false, resolveBinary = false, version = false, command = null;
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (item === '--') {
      // Everything after -- belongs to agy, including option-looking prompts.
      args.push(...argv.slice(index + 1));
      version ||= nativeVersionFlag(argv.slice(index + 1));
      command ??= nativeCommand(argv.slice(index + 1));
      break;
    }
    if (!contextOverridesEnabled && ['--main-context', '--subagent-context'].includes(item.split('=')[0])) throw new Error('上下文调节功能已停用，CLI 使用原生默认上下文');
    const key = item === '--main-context' ? 'mainTokens' : item === '--subagent-context' ? 'subagentTokens' : null;
    if (key) { overrides[key] = parseContextK(argv[++index]); continue; }
    if (argv.length === 1 && (item === '--help' || item === '-h')) { help = true; continue; }
    if (item === '--collect-cli') { collect = true; continue; }
    if (item === '--resolve-binary') { resolveBinary = true; continue; }
    if (item === '--version') version = true;
    if (command === null && !item.startsWith('-')) command = item;
    args.push(item);
    if (valueFlags.has(item) && index + 1 < argv.length) args.push(argv[++index]);
  }
  if (!contextOverridesEnabled && (command === 'context' || nativeTokens(args).some(item => ['--main-context', '--subagent-context'].includes(item.split('=')[0])))) {
    throw new Error('上下文调节功能已停用，CLI 使用原生默认上下文');
  }
  return { args, overrides, help, collect, resolveBinary, version, command };
}

function nativeTokens(args) {
  const tokens = [];
  for (let index = 0; index < args.length; index++) {
    tokens.push(args[index]);
    if (valueFlags.has(args[index])) index++;
  }
  return tokens;
}
const nativeVersionFlag = args => nativeTokens(args).includes('--version');
const nativePositionals = args => nativeTokens(args).filter(item => !item.startsWith('-'));
const nativeCommand = args => nativePositionals(args)[0] ?? null;
const nativeAction = args => nativePositionals(args)[1] ?? null;

async function readObject(path, missing = {}) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return missing;
    throw new Error(`无法读取配置：${path}`);
  }
}

async function writeObject(path, value) {
  const folder = dirname(path);
  await mkdir(folder, { recursive:true, mode:0o700 });
  const temporary = await mkdtemp(join(folder, '.write-'));
  try {
    const file = join(temporary, 'value.json');
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode:0o600 });
    await rename(file, path);
  } finally { await rm(temporary, { recursive:true, force:true }); }
}

export async function readCliContext(stateDir, { contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED } = {}) {
  if (!contextOverridesEnabled) return { mainTokens:null, subagentTokens:null };
  const value = await readObject(join(stateDir, 'context.json'));
  const result = { mainTokens:value.mainTokens ?? null, subagentTokens:value.subagentTokens ?? null };
  for (const tokens of Object.values(result)) {
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 2147483647)) {
      throw new Error('CLI 上下文配置中的 token 数无效');
    }
  }
  return result;
}

export async function findCliExecutable(candidate = process.env.ANTIGRAVITY_HELPER_CLI) {
  const candidates = candidate ? [candidate] : [...(process.env.PATH ?? '').split(':').filter(Boolean).map(path => join(path, 'agy')),
    join(homedir(), '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  for (const path of new Set(candidates)) {
    try { await access(path, constants.X_OK); return await realpath(path); }
    catch (error) { if (candidate) throw new Error(`无法运行 Antigravity CLI：${candidate}`); }
  }
  throw new Error('未找到 agy；请先安装官方 Antigravity CLI，或用 ANTIGRAVITY_HELPER_CLI 指定路径');
}

export async function prepareCliCopy({ officialCliPath, stateDir, translationsPath = dictionaryPath,
  mainTokens = null, contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED, allowFallback = false }) {
  if (!contextOverridesEnabled) mainTokens = null;
  const [dictionary, entries] = await Promise.all([stat(translationsPath), readdir(runtimeDir)]);
  const adapterFiles = entries.filter(file =>
    (file.startsWith('cli-') || ['cli.mjs','context-policy.mjs','native-copy.mjs','native-title.mjs','native-strings.mjs','backend-metadata.mjs','backend-layout.mjs','backend-hook.js'].includes(file)) &&
    (/\.m?js$/.test(file) || file === 'cli-release-notes.zh-CN.json') && !file.startsWith('cli-hud') &&
    !['cli-command-output.mjs','cli-update.mjs','cli-server-daemon.mjs'].includes(file)).sort();
  const adapter = await Promise.all(adapterFiles.map(async file => [file, (await stat(join(runtimeDir, file))).mtimeMs]));
  let incompatibleTypes = [CliCompatibilityError];
  return prepareCachedCliCopy({ officialCliPath, stateDir, allowFallback,
    verifyCandidate:contextOverridesEnabled ? undefined : async candidatePath => {
      const { verifyLocalizedCliScreen } = await import('./cli-screen-check.mjs');
      return verifyLocalizedCliScreen(candidatePath);
    },
    isRetainedPath:async dir => {
      const { isPathUsedByRunningServer } = await import('./cli-server-daemon.mjs');
      return isPathUsedByRunningServer(dir);
    },
    inputs:{ dictionary:{size:dictionary.size, modified:dictionary.mtimeMs}, adapter, mainTokens, contextOverridesEnabled },
    isIncompatible:error => incompatibleTypes.some(Type => error instanceof Type),
    async build({sourcePath, destinationPath}) {
      const [translations, { buildLocalizedCli }, { prepareSignedNativeCopy }, { UnsupportedNativeMetadata }, { NativeLocalizationError }] =
        await Promise.all([
          readObject(translationsPath),
          import('./cli-build.mjs'),
          import('./native-copy.mjs'),
          import('./backend-metadata.mjs'),
          import('./native-strings.mjs'),
        ]);
      incompatibleTypes = [CliCompatibilityError, UnsupportedNativeMetadata, NativeLocalizationError];
      return prepareSignedNativeCopy({sourcePath, destinationPath, debugEntitlements:true,
        transform:original => buildLocalizedCli(original, translations, {mainTokens, contextOverridesEnabled})});
    },
  });
}

export async function ensureCliTools(stateDir) {
  const folder = join(resolve(stateDir), 'native');
  await mkdir(folder, { recursive:true, mode:0o700 });
  const paths = {};
  for (const [name, source] of [['machExecutablePath', 'backend-mach.c'], ['launchExecutablePath', 'cli-launch.c']]) {
    const sourcePath = join(runtimeDir, source), binaryPath = join(folder, source.replace(/\.c$/, ''));
    let current = false;
    try { current = (await stat(binaryPath)).mtimeMs >= (await stat(sourcePath)).mtimeMs; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!current) {
      const temporary = await mkdtemp(join(folder, '.compile-'));
      try {
        const file = join(temporary, 'tool');
        await exec('/usr/bin/xcrun', ['clang', '-O2', '-Wall', '-Wextra', sourcePath, '-o', file],
          { timeout:30000, maxBuffer:1024 * 1024 });
        await exec('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', file],
          { timeout:30000, maxBuffer:1024 * 1024 });
        await rename(file, binaryPath);
      } finally { await rm(temporary, { recursive:true, force:true }); }
    }
    paths[name] = await realpath(binaryPath);
  }
  return paths;
}

/** The C gate holds the first instruction until the shared budget engine is ready. */
export async function launchCliSession({ binaryPath, args, layout, subagentTokens, machExecutablePath,
  launchExecutablePath, env = process.env, stdio = ['inherit', 'inherit', 'inherit'], onReady,
  contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED }) {
  env = {...env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
  if (!contextOverridesEnabled) {
    const child = spawn(binaryPath, args, { env, stdio });
    const interrupt = () => {}, term = () => child.kill('SIGTERM'), hup = () => child.kill('SIGHUP');
    process.on('SIGINT', interrupt); process.on('SIGTERM', term); process.on('SIGHUP', hup);
    try {
      const exit = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
      });
      await onReady?.({ pid:child.pid, runtime:null, child });
      return await exit;
    } finally {
      process.off('SIGINT', interrupt); process.off('SIGTERM', term); process.off('SIGHUP', hup);
    }
  }
  const child = spawn(launchExecutablePath, [binaryPath, ...args], { env, stdio:[...stdio, 'pipe', 'pipe'] });
  child.stdio[4].on('error', () => {}); // Closing the gate cancels an exited/stopped child.
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
  const runtime = subagentTokens === null ? null : (await import('./backend-runtime.mjs')).createBackendRuntime({
    machExecutablePath, expectedBinaryPath:binaryPath, layout, targetTokens:subagentTokens,
  });
  const interrupt = () => {};
  const terminate = signal => child.kill(signal);
  const term = () => terminate('SIGTERM'), hup = () => terminate('SIGHUP');
  process.on('SIGINT', interrupt); process.on('SIGTERM', term); process.on('SIGHUP', hup);
  const lines = createInterface({ input:child.stdio[3] });
  let timeout;
  try {
    const pid = await Promise.race([
      new Promise((resolve, reject) => {
        lines.once('line', line => {
          try {
            const { pid } = JSON.parse(line);
            if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid PID');
            resolve(pid);
          } catch { reject(new Error('CLI 启动器未返回有效 PID')); }
        });
        lines.once('close', () => reject(new Error('CLI 在上下文设置前结束')));
      }),
      exit.then(() => { throw new Error('CLI 启动器提前结束'); }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('CLI 启动超时')), 15000); }),
    ]);
    clearTimeout(timeout); lines.close();
    if (runtime) await runtime.attach(pid);
    await onReady?.({ pid, runtime, child });
    child.stdio[4].end('R');
    return await exit;
  } finally {
    clearTimeout(timeout); lines.close(); child.stdio[4].end();
    try { await runtime?.dispose(); }
    finally {
      await exit.catch(() => {});
      process.off('SIGINT', interrupt); process.off('SIGTERM', term); process.off('SIGHUP', hup);
    }
  }
}

export function cliHelp(contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED) {
  if (!contextOverridesEnabled) return `Antigravity CLI 汉化助手\n命令：agy-zh / agyzh / agyz\n\n用法：\n  agy-zh                         启动中文 CLI\n  agy-zh remote-control restart  将后台远程控制服务平滑切换为最新中文版\n  agy-zh server restart          将后台共享服务平滑切换为最新中文版\n  agy-zh --collect-cli           列出当前词库缺少的固定文案\n\n原生参数放在 -- 后传入，例如 agy-zh -- --continue。\n上下文使用官方原生默认值。\n直接运行 agy 仍使用官方原版。`;
  return `Antigravity CLI 汉化助手\n命令：agy-zh / agyzh / agyz\n\n用法：\n  agy-zh                                  启动中文 CLI\n  agy-zh context                          查看上下文设置\n  agy-zh context --main 500 --subagent 500  保存主、子智能体各 500K\n  agy-zh context --main default --subagent default\n                                          恢复原生默认\n  agy-zh --main-context 500 --subagent-context 500 -- [agy 参数]\n                                          仅本次使用指定上下文\n  agy-zh --collect-cli                     列出当前词库缺少的固定文案\n\n上下文数字以 K 为单位，1K = 1000 tokens；也可写 1M。\n保存的上下文用于下次启动。\n原生参数放在 -- 后传入，例如 agy-zh -- --continue。\n直接运行 agy 仍使用官方原版。`;
}

async function contextCommand(argv, stateDir, contextOverridesEnabled) {
  const value = await readCliContext(stateDir, { contextOverridesEnabled });
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index] === '--main' ? 'mainTokens' : argv[index] === '--subagent' ? 'subagentTokens' : null;
    if (!key) throw new Error('context 支持 --main 和 --subagent，例如 context --main 500 --subagent 500');
    value[key] = parseContextK(argv[++index]);
  }
  if (argv.length) await writeObject(join(stateDir, 'context.json'), value);
  const label = tokens => tokens === null ? '原生默认' : `${tokens / 1000}K`;
  console.log(`主智能体：${label(value.mainTokens)}\n子智能体：${label(value.subagentTokens)}${argv.length ? '\n已保存，下次启动 CLI 生效。' : ''}`);
}

export async function main(argv = process.argv.slice(2), { stateDir = defaultCliStateDir,
  contextOverridesEnabled = CONTEXT_OVERRIDES_ENABLED } = {}) {
  if (argv[0] === 'context' && !contextOverridesEnabled) throw new Error('上下文调节功能已停用，CLI 使用原生默认上下文');
  if (argv[0] === 'context') { await contextCommand(argv.slice(1), stateDir, contextOverridesEnabled); return 0; }
  const parsed = parseCliArguments(argv, { contextOverridesEnabled });
  if (parsed.help) { console.log(cliHelp(contextOverridesEnabled)); return 0; }
  const officialCliPath = await findCliExecutable();
  if (parsed.collect) {
    const [binary, dictionary, { collectCliBuildPlan }] = await Promise.all([
      readFile(officialCliPath),
      readObject(dictionaryPath),
      import('./cli-build.mjs'),
    ]);
    const {report} = collectCliBuildPlan(binary, dictionary);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  if (parsed.resolveBinary) {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('CLI 汉化目前仅支持 macOS arm64');
    const context = { ...await readCliContext(stateDir, { contextOverridesEnabled }), ...parsed.overrides };
    const prepared = await prepareCliCopy({officialCliPath, stateDir, mainTokens:context.mainTokens, contextOverridesEnabled,
      allowFallback:!process.env.ANTIGRAVITY_HELPER_CLI && !contextOverridesEnabled});
    process.stdout.write(`${prepared.binaryPath}\n`);
    return 0;
  }
  const action = nativeAction(parsed.args);
  if (parsed.command === 'remote-control' && action === 'restart' &&
      parsed.args.some(item => item === '--help' || item === '-h')) {
    console.log('用法：agy-zh remote-control restart [--force]\n\n将后台远程控制服务切换或重启为最新中文 CLI 版本。\n默认在检测到活跃对话时取消重启以免中断任务；传入 --force 可强制重启。');
    return 0;
  }
  let nativeHelp = null;
  if (!parsed.version && mayNeedNativeHelp(parsed.args)) {
    const { localizeCliNativeHelp, nativeCliHelpArgs } = await import('./cli-native-help.mjs');
    nativeHelp = nativeCliHelpArgs(parsed.args, valueFlags);
    if (nativeHelp) {
      const [dictionary, { cliOutputCommand, commandLineTranslator }, result] = await Promise.all([
        readObject(dictionaryPath),
        import('./cli-command-output.mjs'),
        exec(officialCliPath, nativeHelp, {maxBuffer:1024 * 1024,
          env:{...process.env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'}}).catch(error => {
          if (typeof error.code !== 'number') throw error;
          return error;
        }),
      ]);
      const command = cliOutputCommand(nativeHelp, valueFlags);
      const translate = command && commandLineTranslator(command.command, command.action, dictionary);
      process.stdout.write(localizeCliNativeHelp(result.stdout, dictionary));
      process.stderr.write(localizeCliNativeHelp(result.stderr, dictionary, translate));
      return result.code ?? 0;
    }
  }
  let outputCommand = null;
  let outputModule = null;
  if (!parsed.version && parsed.args.length > 0) {
    outputModule = await import('./cli-command-output.mjs');
    outputCommand = outputModule.cliOutputCommand(parsed.args, valueFlags);
  }
  // The native agent list shows a heading only on a TTY. Its localized
  // executable keeps the native TTY and the raw list/JSON output contract.
  // Shared server, ACP, and remote-control daemon registration must also run
  // on the localized binary so backend-generated Chinese titles stay active.
  const agentListOnTerminal = outputCommand?.command === 'agents' && process.stdout.isTTY;
  const localizedBackendCommand = ['server', 'acp'].includes(outputCommand?.command) ||
    (outputCommand?.command === 'remote-control' && ['start', 'restart'].includes(outputCommand?.action));
  if (outputCommand && !agentListOnTerminal && !localizedBackendCommand) {
    const dictionary = outputCommand.machineOutput || outputCommand.command === 'changelog'
      ? undefined : await readObject(dictionaryPath);
    return outputModule.runCliOutputCommand(officialCliPath, parsed.args, outputCommand, dictionary);
  }
  // Commands that install/update the executable or own a non-LLM helper service
  // retain the official program path and lifecycle.
  const remoteControlManaged = parsed.command === 'remote-control' && ['start', 'restart', 'serve'].includes(action);
  if (['install', 'update', 'mic-serve'].includes(parsed.command) ||
      (parsed.command === 'remote-control' && !remoteControlManaged) || parsed.version) {
    const child = spawn(officialCliPath, parsed.args, { stdio:'inherit' });
    return await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('CLI 汉化目前仅支持 macOS arm64');
  const context = { ...await readCliContext(stateDir, { contextOverridesEnabled }), ...parsed.overrides };
  const printMode = nativeTokens(parsed.args).some(arg => /^(?:-p|--print|--prompt)(?:=|$)/.test(arg));
  const interactive = parsed.command === null && !printMode;
  const foregroundDaemon = (parsed.command === 'remote-control' && action === 'serve') ||
    (parsed.command === 'server' && (!action || action === 'run'));
  let prepared;
  try {
    prepared = await prepareCliCopy({officialCliPath, stateDir, mainTokens:context.mainTokens, contextOverridesEnabled,
      allowFallback:!process.env.ANTIGRAVITY_HELPER_CLI && !contextOverridesEnabled});
  } finally {
    if (interactive) void import('./cli-update.mjs').then(({ scheduleOfficialCliUpdate }) =>
      scheduleOfficialCliUpdate({officialCliPath, stateDir}));
  }
  if (prepared.fallback) {
    console.error(`官方 CLI ${prepared.fallback.version} 尚未通过汉化检查，本次回退使用中文版 CLI ${prepared.version}。原因：${prepared.fallback.reason}`);
  } else if (interactive && (prepared.localization.unsupported?.length || prepared.localization.missing)) {
    // Warn once for this particular published build. Other output formats stay machine-readable.
    try {
      await writeFile(join(dirname(prepared.binaryPath), '.partial-notified'), '', {flag:'wx', mode:0o600});
      const features = [...new Set(prepared.localization.unsupported.map(item => item.feature))];
      const summary = [features.length ? `${features.join('、')}暂未完全适配` : '',
        prepared.localization.missing ? `${prepared.localization.missing} 处文案缺少译文` : ''].filter(Boolean).join('，');
      console.error(`CLI ${prepared.version}：${summary}。运行 agy-zh --collect-cli 查看详情。`);
    } catch (error) { if (error.code !== 'EEXIST') console.error('部分界面暂用英文。'); }
  }
  const localizedEnv = {...process.env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'};
  if (parsed.command === 'remote-control' && action === 'restart') {
    const {
      adoptRemoteControlLaunchAgent,
      findStableCliLauncher,
      inspectRunningServerActivity,
      readRunningCliServer,
      remoteControlPlistPath,
    } = await import('./cli-server-daemon.mjs');
    const force = parsed.args.includes('--force');
    const running = await readRunningCliServer({ stateDir });
    if (running && !force) {
      const activity = await inspectRunningServerActivity(prepared.binaryPath, { env: localizedEnv, pid: running.pid });
      if (activity.activeTurns === null || activity.activeTurns > 0) {
        const countText = activity.activeTurns > 0 ? `当前有 ${activity.activeTurns} 个活跃对话` : '无法确认后台是否空闲';
        console.error(`后台远程控制服务（PID ${running.pid}）${countText}，已取消重启以免中断任务。`);
        for (const title of activity.activeTitles) console.error(`  - ${title}`);
        console.error('请待当前对话结束后再运行 agy-zh remote-control restart，或加 --force 强制重启。');
        return 1;
      }
    }
    const launcherPath = await findStableCliLauncher();
    const plistPath = remoteControlPlistPath();
    let hasPlist = false;
    try { await access(plistPath, constants.R_OK); hasPlist = true; } catch {}
    if (!hasPlist) {
      const [dictionary, { runCliOutputCommand }] = await Promise.all([
        readObject(dictionaryPath),
        outputModule ? Promise.resolve(outputModule) : import('./cli-command-output.mjs'),
      ]);
      const startArgs = parsed.args.map(item => item === 'restart' ? 'start' : item).filter(item => item !== '--force');
      const code = await runCliOutputCommand(prepared.binaryPath, startArgs, {command:'remote-control', action:'start'}, dictionary, {env:localizedEnv});
      if (code !== 0) return code;
    }
    const { server } = await adoptRemoteControlLaunchAgent({
      launcherPath, plistPath, stateDir, expectedVersion:prepared.version,
      previousPid:running?.pid ?? null, reload:true,
    });
    if (server) console.log(`后台远程控制服务已切换为中文 CLI ${server.version}（PID ${server.pid}）。`);
    else console.log('后台远程控制服务已重载；可运行 agy-zh server status 确认状态。');
    return 0;
  }
  if (parsed.command === 'remote-control' && action === 'start') {
    const [dictionary, { runCliOutputCommand }, { adoptRemoteControlLaunchAgent, findStableCliLauncher }] = await Promise.all([
      readObject(dictionaryPath),
      outputModule ? Promise.resolve(outputModule) : import('./cli-command-output.mjs'),
      import('./cli-server-daemon.mjs'),
    ]);
    const code = await runCliOutputCommand(prepared.binaryPath, parsed.args, outputCommand, dictionary, {env:localizedEnv});
    if (code !== 0) return code;
    const launcherPath = await findStableCliLauncher();
    if (launcherPath) {
      const { server } = await adoptRemoteControlLaunchAgent({
        launcherPath, stateDir, expectedVersion:prepared.version, reload:true,
      });
      if (server) console.log(`已将后台远程控制服务绑定至中文启动器（CLI ${server.version}，PID ${server.pid}）。`);
    } else {
      console.error('提示：未找到已安装的 agy-zh 启动器，请运行“安装CLI汉化.command”后再执行 agy-zh remote-control restart 以固定中文入口。');
    }
    return 0;
  }
  if (foregroundDaemon) {
    return await launchCliSession({ ...prepared, args:parsed.args, env:localizedEnv, subagentTokens:null, contextOverridesEnabled:false });
  }
  if (outputCommand) {
    const dictionary = outputCommand.machineOutput || outputCommand.command === 'changelog'
      ? undefined : await readObject(dictionaryPath);
    return outputModule.runCliOutputCommand(prepared.binaryPath, parsed.args, outputCommand, dictionary, {env:localizedEnv});
  }
  const sharedServerPromise = (parsed.command === null || parsed.command === 'agentview') && !printMode
    ? import('./cli-server-daemon.mjs').then(({ ensureLocalizedCliServer, usesSharedServer }) =>
        usesSharedServer(parsed.args, process.env) ? ensureLocalizedCliServer({ prepared, stateDir }) : null)
    : null;
  const toolsPromise = contextOverridesEnabled ? ensureCliTools(stateDir) : Promise.resolve({});
  const argsPromise = interactive
    ? withInteractiveCliHud(parsed.args, { valueFlags })
    : Promise.resolve(parsed.args);
  const [, tools, args] = await Promise.all([sharedServerPromise, toolsPromise, argsPromise]);
  const env = interactive
    ? {
        ...process.env,
        ...(stateDir !== defaultCliStateDir && !process.env.ANTIGRAVITY_HELPER_CLI_STATE_DIR
          ? { ANTIGRAVITY_HELPER_CLI_STATE_DIR: stateDir }
          : {}),
        ANTIGRAVITY_HELPER_CLI_HUD_RUN: `${process.pid}-${Date.now()}`,
      }
    : process.env;
  return await launchCliSession({ ...prepared, ...tools, args, env, subagentTokens:context.subagentTokens, contextOverridesEnabled });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }, error => {
    console.error(`CLI 汉化助手：${error.message}`); process.exitCode = 1;
  });
}
