#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

/** The official statusLine interface owns drawing, resizing and refreshes. */
export function cliHudSettings({ nodePath = process.execPath, hudPath = scriptPath } = {}) {
  return { type:'command', command:`${shellQuote(nodePath)} --experimental-sqlite --disable-warning=ExperimentalWarning ${shellQuote(hudPath)}`,
    enabled:true, padding:0, stack_with_default:false };
}

/** Merge only the session settings supplied on this command line. */
export async function withCliHud(args, { valueFlags = new Set(), ...options } = {}) {
  const forwarded = [], settingsValues = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') { forwarded.push(...args.slice(index)); break; }
    if (arg === '--settings' || arg.startsWith('--settings=')) {
      const value = arg === '--settings' ? args[++index] : arg.slice('--settings='.length);
      if (value === undefined) throw new Error('--settings 缺少 JSON 或文件路径');
      settingsValues.push(value);
    } else {
      forwarded.push(arg);
      if (valueFlags.has(arg) && index + 1 < args.length) forwarded.push(args[++index]);
    }
  }
  let settings = {};
  for (const value of settingsValues) {
    let parsed;
    try {
      const text = value.trim().startsWith('{') ? value : readFileSync(value.startsWith('~/') ? join(homedir(),value.slice(2)) : resolve(value),'utf8');
      parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    } catch { throw new Error('无法读取 --settings：请提供 JSON 对象或有效的设置文件'); }
    settings = { ...settings, ...parsed };
  }
  // An explicit per-session statusLine remains the caller's choice.
  if (!Object.hasOwn(settings,'statusLine')) settings.statusLine = cliHudSettings(options);
  return ['--settings',JSON.stringify(settings),...forwarded];
}

function quotaBucket(bucket, now) {
  if (!bucket || bucket.disabled) return undefined;
  const remaining = number(bucket.remaining_fraction);
  const parsedTime = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
  const seconds = number(bucket.reset_in_seconds);
  return { remainingPercent:remaining === null ? null : Math.max(0,Math.min(100,remaining * 100)),
    resetsAt:Number.isFinite(parsedTime) ? parsedTime : seconds === null ? null : now + seconds * 1000 };
}

/** Adapt the native JSON; cumulative input is never used as context size. */
export function cliHudSnapshot(data = {}, metrics = {}, { now = Date.now(), cwd: fallbackCwd } = {}) {
  const context = data.context_window ?? {}, usage = context.current_usage;
  const rawWindow = number(context.context_window_size), window = rawWindow > 0 ? rawWindow : null;
  const usageParts = usage && ['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'].map(key => number(usage[key]));
  const nativeInput = usageParts?.every(value => value !== null) ? usageParts.reduce((sum,value) => sum + value,0) : null;
  const saved = metrics.context, isEstimate = saved?.isEstimate === true;
  // A completed checkpoint supersedes current_usage, which may still refer
  // to the call before compaction. Its estimate lasts until a new usage arrives.
  const used = isEstimate ? number(saved.used) : number(saved?.used) ?? nativeInput;
  const model = data.model ?? {}, workspace = data.workspace ?? {};
  const cwd = workspace.current_dir || data.cwd || fallbackCwd || process.cwd();
  const family = /gemini|orchestrator/i.test(`${model.id ?? ''} ${model.display_name ?? ''}`) ? 'gemini' : '3p';
  const fiveHour = quotaBucket(data.quota?.[`${family}-5h`],now);
  const weekly = quotaBucket(data.quota?.[`${family}-weekly`],now);
  const subagents = metrics.subagentMetrics;
  return {
    model:model.display_name || model.id || null, effort:model.effort ?? null,
    context:{used,window,compactAt:number(saved?.compactAt),isEstimate},
    input:number(metrics.input),output:number(metrics.output),
    cacheRead:number(metrics.cacheRead),tps:number(metrics.tps),ttftMs:number(metrics.ttftMs),
    subagentMetrics:subagents ? {inputTokens:number(subagents.input),outputTokens:number(subagents.output),
      tps:number(subagents.tps),ttftMs:number(subagents.ttftMs),cacheHitRate:number(subagents.cacheHitRate)} : null,
    edits:metrics.edits ?? null,activeMs:number(metrics.activeMs),isActive:metrics.isActive ?? false,
    project:basename(workspace.project_dir || cwd),branch:data.vcs?.branch || null,
    quota:fiveHour || weekly ? {fiveHour,weekly} : undefined,now,
  };
}

export function cliHudDatabasePath(data, home = homedir()) {
  const id = data?.conversation_id;
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? join(home,'.gemini','antigravity-cli','conversations',`${id}.db`) : null;
}

function gitBranch(cwd) {
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    const dotGit = join(folder,'.git');
    try {
      const info = statSync(dotGit,{throwIfNoEntry:false});
      if (info) {
        let gitDir = dotGit;
        if (info.isFile()) {
          const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit,'utf8'));
          if (!pointer) return null;
          gitDir = resolve(folder,pointer[1].trim());
        }
        const head = readFileSync(join(gitDir,'HEAD'),'utf8').trim();
        return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0,7);
      }
    } catch { return null; }
    if (dirname(folder) === folder) return null;
  }
}

let renderCliHudFn = null;
let collectCliHudMetricsFn = null;

export async function preloadCliHudModules() {
  const [renderMod, metricsMod] = await Promise.all([
    renderCliHudFn ? null : import('./cli-hud-render.mjs'),
    collectCliHudMetricsFn ? null : import('./cli-hud-metrics.mjs'),
  ]);
  if (renderMod) renderCliHudFn = renderMod.renderCliHud;
  if (metricsMod) collectCliHudMetricsFn = metricsMod.collectCliHudMetrics;
}

export async function runCliHud(input, options = {}) {
  const data = JSON.parse(input);
  const home = options.home || homedir();
  const resolvedStateDir = options.stateDir || process.env.ANTIGRAVITY_HELPER_CLI_STATE_DIR ||
    join(home,'Library','Application Support','AntigravityChineseHelper','cli');
  const cacheDir = options.cacheDir || join(resolvedStateDir,'hud-cache');
  const databasePath = cliHudDatabasePath(data,home);
  const runId = Object.hasOwn(options,'runId') ? options.runId : process.env.ANTIGRAVITY_HELPER_CLI_HUD_RUN;
  const cwd = options.cwd || process.cwd();
  const renderPromise = renderCliHudFn
    ? null
    : import('./cli-hud-render.mjs').then(mod => (renderCliHudFn = mod.renderCliHud));
  const metricsPromise = databasePath
    ? (collectCliHudMetricsFn
        ? collectCliHudMetricsFn({
            databasePath,cacheDir,
            isActive:/^(working|tool_use|reviewing)$/.test(data.agent_state),
            runId,
          })
        : import('./cli-hud-metrics.mjs').then(mod => {
            collectCliHudMetricsFn = mod.collectCliHudMetrics;
            return collectCliHudMetricsFn({
              databasePath,cacheDir,
              isActive:/^(working|tool_use|reviewing)$/.test(data.agent_state),
              runId,
            });
          })
      ).catch(() => ({}))
    : null;
  const branch = data.vcs?.branch || gitBranch(data.workspace?.current_dir || data.cwd || cwd);
  const metrics = metricsPromise ? await metricsPromise : {};
  const renderCliHud = renderCliHudFn ?? await renderPromise;
  const snapshot = cliHudSnapshot(data,metrics,{cwd});
  snapshot.branch ??= branch;
  return renderCliHud(snapshot,{columns:number(data.terminal_width) ?? number(options.columns) ?? process.stdout.columns ?? 80});
}

async function readStdin() {
  try {
    return readFileSync(0,'utf8');
  } catch (error) {
    if (error?.code !== 'EAGAIN') throw error;
  }
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function isMainScript(entry = process.argv[1]) {
  if (!entry) return false;
  const resolved = resolve(entry);
  if (resolved === scriptPath) return true;
  try { return realpathSync(resolved) === realpathSync(scriptPath); }
  catch { return false; }
}

if (isMainScript()) {
  const input = await readStdin();
  try { process.stdout.write(`${await runCliHud(input)}\n`); }
  catch (error) { console.error(`状态栏：${error.message}`); process.exitCode = 1; }
}
