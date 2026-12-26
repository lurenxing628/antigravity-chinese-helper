import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { readlinkSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import {
  decodeCounter,
  decodeVarint,
  readTimestampMs,
  scanFields,
  utf8Slice,
} from './cli-hud-proto.mjs';

const CACHE_VERSION = 4;
const WORKER_SCAN_THRESHOLD = 24;
const MEMORY_TTL_MS = 2500;
export const IDLE_EVICT_MS = 5 * 60_000;
const HOT_WINDOW_MS = 48 * 60 * 60 * 1000;
// Cold (>48h) DBs updated externally without touching summaries.db or dir mtime are caught on this sweep.
const FULL_SWEEP_INTERVAL_MS = 3 * 60 * 1000;
const MAX_OVERVIEW_MEMO_ENTRIES = 24;
const HEATMAP_DAYS = 364;
const FAST_FIRST_DIRTY_COUNT_THRESHOLD = 2;
const FAST_FIRST_DIRTY_BYTES_THRESHOLD = 8 * 1024 * 1024;
const MAX_DETAIL_CACHE_ENTRIES = 8;
const MAX_MEMBER_REQUESTS_CACHE_ENTRIES = 64;
const COLD_MISS_MIN_INPUT = 1000;
const COLD_MISS_LOW_HIT_RATE = 0.2;
const COLD_MISS_LOW_HIT_MIN_UNCACHED = 4000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const MAX_SANE_TOOL_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_DETAIL_REQUESTS = 500;
const VALID_RANGES = new Set(['today', '7d', '14d', '30d', '90d', 'all']);
const VALID_SOURCES = new Set(['all', 'desktop', 'cli']);
const VALID_FILTERS = new Set(['all', 'cold-miss', 'has-subagents']);
const VALID_CURRENCIES = new Set(['USD', 'CNY']);
const ZERO_MISS_REASONS = Object.freeze([0, 0, 0, 0, 0]);
const ZERO_CONTEXT_MIX = Object.freeze([0, 0, 0, 0, 0, 0]);
const EMPTY_OBJ = Object.freeze({});
const EMPTY_ARR = Object.freeze([]);
const TOOL_STEP_TYPES = new Set([5, 7, 8, 9, 21, 25, 28, 31, 33, 38, 65, 73, 84, 85, 86, 91, 100, 127, 132]);
const ASYNC_WAIT_TOOLS = new Set([
  'swarm_wait',
  'schedule',
  'wait',
  'sleep',
  'wait_for_task',
  'wait_for_agent',
  'wait_for_message',
  'ask_question',
  'notify_user',
  'request_review',
  'wait_for_user',
]);
const TOOL_HIST_EDGES = Object.freeze([
  5, 10, 20, 35, 50, 75, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000,
  5000, 7500, 10000, 15000, 25000, 45000, 90000, 180000, 360000, 900000, 1800000, 3600000,
]);
const CONTEXT_MIX_META = Object.freeze([
  Object.freeze({ key: 'toolOutputs', label: '工具输出' }),
  Object.freeze({ key: 'assistantReplies', label: '助手回复' }),
  Object.freeze({ key: 'thinking', label: '深度思考' }),
  Object.freeze({ key: 'userMessages', label: '用户输入' }),
  Object.freeze({ key: 'systemAndTools', label: '系统与工具定义' }),
  Object.freeze({ key: 'compactionSummaries', label: '压缩摘要' }),
  Object.freeze({ key: 'subagentNotices', label: '子代理同步' }),
]);
export const DEFAULT_USAGE_PREFS = Object.freeze({
  currency: 'USD',
  usdToCny: 7.2,
  dailyBudgetTokens: 0,
  dailyBudgetUsd: 0,
  fiveHourBudgetTokens: 0,
});
const ALLOWED_PREF_KEYS = new Set(Object.keys(DEFAULT_USAGE_PREFS));

// Equivalent public API pricing reference table (USD per 1M tokens).
export const MODEL_PRICING = Object.freeze({
  'gemini-pro-flagship': Object.freeze({ input: 2.0, cacheRead: 0.2, cacheWrite: 2.0, output: 12.0, estimated: false }),
  'gemini-pro-standard': Object.freeze({ input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10.0, estimated: false }),
  'gemini-flash': Object.freeze({ input: 0.3, cacheRead: 0.03, cacheWrite: 0.3, output: 2.5, estimated: false }),
  'gemini-flash-lite': Object.freeze({ input: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.4, estimated: false }),
  'claude-opus': Object.freeze({ input: 15.0, cacheRead: 1.5, cacheWrite: 18.75, output: 75.0, estimated: false }),
  'claude-sonnet': Object.freeze({ input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0, estimated: false }),
  'claude-haiku': Object.freeze({ input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4.0, estimated: false }),
  'gpt-5': Object.freeze({ input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0, estimated: false }),
  'gpt-4o': Object.freeze({ input: 2.5, cacheRead: 1.25, cacheWrite: 2.5, output: 10.0, estimated: false }),
  'gpt-mini': Object.freeze({ input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6, estimated: false }),
  'openai-o3': Object.freeze({ input: 2.0, cacheRead: 0.5, cacheWrite: 2.0, output: 8.0, estimated: false }),
  'deepseek-reasoner': Object.freeze({ input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19, estimated: false }),
  'deepseek-chat': Object.freeze({ input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1, estimated: false }),
  default: Object.freeze({ input: 1.5, cacheRead: 0.15, cacheWrite: 1.5, output: 6.0, estimated: true }),
});
const modelPricingMemo = new Map();

const TOOL_STEP_TYPES_SQL = '5, 7, 8, 9, 21, 25, 28, 31, 33, 38, 65, 73, 84, 85, 86, 91, 100, 127, 132';
const STEPS_META_TYPES_SQL = `15, 23, ${TOOL_STEP_TYPES_SQL}`;
const STEPS_FAST_SQL =
  `SELECT idx, step_type, status, CASE WHEN step_type IN (${STEPS_META_TYPES_SQL}) THEN metadata ELSE NULL END AS metadata, CASE WHEN step_type = 23 THEN step_payload ELSE NULL END AS cp_payload, length(step_payload) AS payload_len, CASE WHEN error_details IS NOT NULL AND length(error_details) > 0 THEN 1 ELSE 0 END AS has_err FROM steps ORDER BY idx`;
const SUMMARIES_FAST_SQL =
  'SELECT conversation_id, title, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth, step_count, not_fully_idle FROM conversation_summaries';

const MISS_REASONS = ['cold-start', 'ttl-expired', 'model-switch', 'compaction', 'prefix-change'];
const MISS_REASON_INDEX = new Map(MISS_REASONS.map((reason, idx) => [reason, idx]));
const ROLES = ['main', 'subagent', 'background'];
const ROLE_INDEX = new Map(ROLES.map((role, idx) => [role, idx]));
const BACKGROUND_AGENT_NAMES = new Set(['monitor', 'background', 'title', 'summary', 'compaction']);

const KNOWN_MODEL_DISPLAY_NAMES = new Map([
  [1532, 'Gemini Neon (High)'],
  [1533, 'Gemini Neon (Medium)'],
  [1437, 'Gemini Carbon (Medium)'],
  [1427, 'Gemini Carbon (High)'],
  [1417, 'Gemini Argon (High)'],
  [1418, 'Gemini Argon (Medium)'],
  [1530, 'Gemini Hydrogen Tiered (High)'],
  [1525, 'Gemini Hydrogen (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1322, 'Gemini 3.8 Flash Tiered'],
  [1557, 'Gemini Helium (Medium)'],
  [1403, 'Model M403'],
]);

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function getModelPricing(modelName) {
  const key = typeof modelName === 'string' ? modelName : '';
  const cached = modelPricingMemo.get(key);
  if (cached) return cached;
  const s = key.toLowerCase();
  let pricing;
  if (/claude|opus|sonnet|haiku/.test(s)) {
    if (/opus/.test(s)) pricing = MODEL_PRICING['claude-opus'];
    else if (/haiku/.test(s)) pricing = MODEL_PRICING['claude-haiku'];
    else pricing = MODEL_PRICING['claude-sonnet'];
  } else if (/deepseek/.test(s)) {
    if (/r1|reason/.test(s)) pricing = MODEL_PRICING['deepseek-reasoner'];
    else pricing = MODEL_PRICING['deepseek-chat'];
  } else if (/gpt|codex|astra|\bo[134](?:[-.\s]|$)/.test(s)) {
    if (/mini|nano/.test(s)) pricing = MODEL_PRICING['gpt-mini'];
    else if (/\bo[134](?:[-.\s]|$)/.test(s)) pricing = MODEL_PRICING['openai-o3'];
    else if (/gpt[-.\s]?4/.test(s)) pricing = MODEL_PRICING['gpt-4o'];
    else pricing = MODEL_PRICING['gpt-5'];
  } else if (/gemini|neon|carbon|hydrogen|argon|helium|flash/.test(s)) {
    if (/lite/.test(s)) pricing = MODEL_PRICING['gemini-flash-lite'];
    else if (/flash|helium/.test(s)) pricing = MODEL_PRICING['gemini-flash'];
    else if (/neon|hydrogen|ultra/.test(s)) pricing = MODEL_PRICING['gemini-pro-flagship'];
    else pricing = MODEL_PRICING['gemini-pro-standard'];
  } else {
    pricing = MODEL_PRICING.default;
  }
  if (modelPricingMemo.size < 256) modelPricingMemo.set(key, pricing);
  return pricing;
}

export function estimateModelCost(modelName, { uncachedInput = 0, cacheRead = 0, cacheWrite = 0, outputTokens = 0 } = {}) {
  const p = getModelPricing(modelName);
  const costUsd =
    (uncachedInput * p.input +
      cacheRead * p.cacheRead +
      cacheWrite * p.cacheWrite +
      outputTokens * p.output) /
    1e6;
  const costWithoutCacheUsd =
    ((uncachedInput + cacheRead + cacheWrite) * p.input + outputTokens * p.output) /
    1e6;
  const cacheSavedUsd = Math.max(0, costWithoutCacheUsd - costUsd);
  return { costUsd, costWithoutCacheUsd, cacheSavedUsd, estimated: p.estimated };
}

export function normalizeUsagePrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const currency = VALID_CURRENCIES.has(src.currency) ? src.currency : DEFAULT_USAGE_PREFS.currency;
  const usdToCny =
    typeof src.usdToCny === 'number' && Number.isFinite(src.usdToCny) && src.usdToCny >= 0.01 && src.usdToCny <= 1000
      ? round4(src.usdToCny)
      : DEFAULT_USAGE_PREFS.usdToCny;
  const nonNeg = (v, fallback) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e15 ? v : fallback;
  return {
    currency,
    usdToCny,
    dailyBudgetTokens: Math.round(nonNeg(src.dailyBudgetTokens, DEFAULT_USAGE_PREFS.dailyBudgetTokens)),
    dailyBudgetUsd: round4(nonNeg(src.dailyBudgetUsd, DEFAULT_USAGE_PREFS.dailyBudgetUsd)),
    fiveHourBudgetTokens: Math.round(nonNeg(src.fiveHourBudgetTokens, DEFAULT_USAGE_PREFS.fiveHourBudgetTokens)),
  };
}

export function validateUsagePrefsPatch(patch, base = DEFAULT_USAGE_PREFS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('prefs must be a plain object');
  }
  const current = normalizeUsagePrefs(base);
  const next = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (!ALLOWED_PREF_KEYS.has(k)) {
      throw new Error(`Unknown preference key: ${k}`);
    }
    if (k === 'currency') {
      if (typeof v !== 'string' || !VALID_CURRENCIES.has(v)) {
        throw new Error(`Invalid currency: ${v} (expected USD or CNY)`);
      }
      next.currency = v;
    } else if (k === 'usdToCny') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.01 || v > 1000) {
        throw new Error('usdToCny must be a finite number in [0.01, 1000]');
      }
      next.usdToCny = round4(v);
    } else if (k === 'dailyBudgetTokens' || k === 'fiveHourBudgetTokens') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e15) {
        throw new Error(`${k} must be a non-negative finite number`);
      }
      next[k] = Math.round(v);
    } else if (k === 'dailyBudgetUsd') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1e12) {
        throw new Error('dailyBudgetUsd must be a non-negative finite number');
      }
      next.dailyBudgetUsd = round4(v);
    }
  }
  return next;
}

function toolDurationBucket(ms) {
  let lo = 0;
  let hi = TOOL_HIST_EDGES.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ms <= TOOL_HIST_EDGES[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function computeHistogramP90(buckets, totalCount, maxMs) {
  if (totalCount <= 0) return 0;
  if (totalCount === 1) return Math.round(maxMs);
  const target = totalCount * 0.9;
  let cum = 0;
  for (let b = 0; b < buckets.length; b++) {
    const c = buckets[b];
    if (!c) continue;
    const prevCum = cum;
    cum += c;
    if (cum >= target) {
      const lo = b === 0 ? 0 : TOOL_HIST_EDGES[b - 1];
      const hi = b < TOOL_HIST_EDGES.length ? TOOL_HIST_EDGES[b] : Math.max(maxMs, TOOL_HIST_EDGES[TOOL_HIST_EDGES.length - 1]);
      const cappedHi = maxMs > 0 ? Math.min(hi, maxMs) : hi;
      if (cappedHi <= lo) return Math.round(cappedHi);
      const frac = Math.min(1, Math.max(0, (target - prevCum) / c));
      return Math.round(lo + frac * (cappedHi - lo));
    }
  }
  return Math.round(maxMs);
}

function mergeIntervalsMs(intervals) {
  if (!intervals.length) return 0;
  if (intervals.length === 1) return Math.max(0, intervals[0][1] - intervals[0][0]);
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  for (let i = 1; i < intervals.length; i++) {
    const s = intervals[i][0];
    const e = intervals[i][1];
    if (e <= s) continue;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

function isOverthinkRequest(outputTokens, thinkingTokens) {
  if (!(thinkingTokens > 0)) return false;
  const responseOutput = Math.max(0, outputTokens - thinkingTokens);
  return (
    (thinkingTokens > outputTokens * 4 && outputTokens > 0 && outputTokens < 200) ||
    (thinkingTokens >= 2000 && responseOutput < 120)
  );
}

function formatLocalDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localStartOfDayMs(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function addLocalDays(date, deltaDays) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + deltaDays);
}

function getLocalTimezoneKey() {
  let tzName = typeof process.env.TZ === 'string' ? process.env.TZ.trim() : '';
  if (!tzName) {
    try {
      const link = readlinkSync('/etc/localtime');
      const m = link.match(/zoneinfo\/(.+)$/);
      if (m) tzName = m[1];
    } catch {
      // Fallback to Intl on platforms without /etc/localtime symlink.
    }
  }
  if (!tzName) {
    try {
      tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      tzName = '';
    }
  }
  return `${tzName}|${new Date().getTimezoneOffset()}`;
}

function parseSqlDateTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  let isoLike = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  // SQLite UTC strings without explicit timezone suffix (e.g. "2026-12-26 11:00:00") must be parsed as UTC.
  if (!/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(isoLike)) {
    isoLike = `${isoLike}Z`;
  }
  const parsed = Date.parse(isoLike);
  if (Number.isFinite(parsed)) return parsed;
  const stripped = isoLike.replace(/\.\d+/, '');
  const fallback = Date.parse(stripped);
  return Number.isFinite(fallback) ? fallback : null;
}

function extractProjectName(workspaceUrisJson) {
  if (!workspaceUrisJson || typeof workspaceUrisJson !== 'string') return '未关联项目';
  try {
    const parsed = JSON.parse(workspaceUrisJson);
    const list = Array.isArray(parsed) ? parsed : [];
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      let pathStr = raw.trim();
      if (pathStr.startsWith('file://')) pathStr = pathStr.slice(7);
      try {
        pathStr = decodeURIComponent(pathStr);
      } catch {
        // Keep raw path when URI encoding is malformed.
      }
      pathStr = pathStr.replace(/\/+$/, '');
      const name = basename(pathStr);
      if (name) return name;
    }
  } catch {
    // Ignore malformed workspace_uris JSON.
  }
  return '未关联项目';
}

function humanizeModelSlug(slug) {
  if (!slug || typeof slug !== 'string') return null;
  const trimmed = slug.trim();
  if (!trimmed) return null;
  if (trimmed.includes(' ')) return trimmed;
  return trimmed
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => (/^\d/.test(part) ? part : part[0].toUpperCase() + part.slice(1)))
    .join(' ');
}

function resolveModelName({ displayName, slug, enumName, modelId, dbModelNames }) {
  if (displayName && displayName.trim()) {
    const clean = displayName.trim();
    if (modelId !== null && dbModelNames && !dbModelNames.has(modelId)) {
      dbModelNames.set(modelId, clean);
    }
    return clean;
  }
  if (modelId !== null && dbModelNames?.has(modelId)) {
    return dbModelNames.get(modelId);
  }
  if (modelId !== null && KNOWN_MODEL_DISPLAY_NAMES.has(modelId)) {
    return KNOWN_MODEL_DISPLAY_NAMES.get(modelId);
  }
  if (slug && slug.trim()) {
    return humanizeModelSlug(slug) || slug.trim();
  }
  if (enumName && enumName.trim()) {
    return enumName.replace(/^MODEL_PLACEHOLDER_/, 'Model ');
  }
  if (modelId !== null) return `Model #${modelId}`;
  return 'Unknown Model';
}

function computeCacheGrade(hitRate) {
  if (hitRate >= 0.9) return 'S';
  if (hitRate >= 0.8) return 'A';
  if (hitRate >= 0.65) return 'B';
  if (hitRate >= 0.45) return 'C';
  return 'D';
}

function openReadOnlyDb(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 1500; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY;');
  return db;
}

function fastAsciiOrUtf8(bytes, s, e) {
  let out = '';
  for (let i = s; i < e; i++) {
    const b = bytes[i];
    if (b >= 0x80) return utf8Slice(bytes, s, e);
    out += String.fromCharCode(b);
  }
  return out;
}

function statDirMtimeNsSync(dirPath) {
  try {
    const st = statSync(dirPath, { bigint: true, throwIfNoEntry: false });
    return st ? String(st.mtimeNs) : null;
  } catch {
    return null;
  }
}

function statStampSync(filePath) {
  try {
    const main = statSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!main) return null;
    const wal = statSync(`${filePath}-wal`, { bigint: true, throwIfNoEntry: false });
    // A 0-byte -wal file contains zero uncheckpointed SQLite frames; treating it as absent
    // prevents phantom re-scans when SQLite creates/unlinks empty WAL files during read-only opens.
    const hasWal = Boolean(wal && wal.size > 0n);
    return {
      ino: String(main.ino),
      size: String(main.size),
      mtimeNs: String(main.mtimeNs),
      mtimeMs: Number(main.mtimeNs / 1000000n),
      walIno: hasWal ? String(wal.ino) : '',
      walSize: hasWal ? String(wal.size) : '',
      walMtimeNs: hasWal ? String(wal.mtimeNs) : '',
      walMtimeMs: hasWal ? Number(wal.mtimeNs / 1000000n) : 0,
    };
  } catch {
    return null;
  }
}

function sameStamp(a, b) {
  return Boolean(
    a &&
    b &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.walIno === b.walIno &&
    a.walSize === b.walSize &&
    a.walMtimeNs === b.walMtimeNs,
  );
}

function sameOptionalStamp(a, b) {
  if (!a && !b) return true;
  return sameStamp(a, b);
}

async function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = JSON.stringify(data);
  try {
    await writeFile(tmpPath, body, { mode: 0o600 });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tmpPath, body, { mode: 0o600 });
  }
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function safeCounter(bytes, s, e) {
  try {
    return decodeCounter(bytes, s, e);
  } catch {
    const raw = decodeVarint(bytes, s, e);
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0;
  }
}

function parseUsageMessage(bytes, start, end) {
  let modelId = null;
  let uncachedInput = 0;
  let outputTokens = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let thinkingTokens = 0;
  let hasAny = false;
  scanFields(bytes, start, end, (number, wire, s, e) => {
    if (wire !== 0) return;
    if (number === 1) {
      modelId = safeCounter(bytes, s, e);
    } else if (number === 2) {
      uncachedInput = safeCounter(bytes, s, e);
      hasAny = true;
    } else if (number === 3) {
      outputTokens = safeCounter(bytes, s, e);
      hasAny = true;
    } else if (number === 4) {
      cacheWrite = safeCounter(bytes, s, e);
      hasAny = true;
    } else if (number === 5) {
      cacheRead = safeCounter(bytes, s, e);
      hasAny = true;
    } else if (number === 9) {
      thinkingTokens = safeCounter(bytes, s, e);
    }
  });
  return { hasAny, modelId, uncachedInput, outputTokens, cacheWrite, cacheRead, thinkingTokens };
}

function parsePackedStepIndices(bytes, start, end) {
  let first = null;
  let last = null;
  let val = 0;
  let mult = 1;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    val += (b & 127) * mult;
    if (b & 128) {
      mult *= 128;
    } else {
      if (first === null) first = val;
      last = val;
      val = 0;
      mult = 1;
    }
  }
  return { first, last };
}

function parseIdentityBlob(data) {
  let parent = null;
  let subagent = false;
  let fork = false;
  if (!(data instanceof Uint8Array)) return { parent, subagent, fork };
  try {
    scanFields(data, 0, data.length, (number, wire, s, e) => {
      if (number === 5 && wire === 2 && parent === null) {
        const str = utf8Slice(data, s, e).trim();
        if (str) parent = str;
      } else if (number === 8) {
        subagent = true;
      } else if (number === 16 && wire === 0) {
        fork = safeCounter(data, s, e) !== 0;
      }
    });
  } catch {
    // Ignore malformed identity blob.
  }
  return { parent, subagent, fork };
}

function safeReadTimestampMs(bytes, s, e) {
  try {
    const ms = readTimestampMs(bytes, s, e);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

function isEffectiveCheckpointPayload(stepPayload) {
  // Matches cli-hud-metrics.mjs parseCheckpointCandidate:
  // field 30 = checkpoint message; field 9 inside it = intentOnly (non-zero means not an actual compaction).
  if (!(stepPayload instanceof Uint8Array) || stepPayload.length === 0) return true;
  let cpStart = -1;
  let cpEnd = -1;
  try {
    scanFields(stepPayload, 0, stepPayload.length, (number, wire, s, e) => {
      if (cpStart < 0 && number === 30 && wire === 2) {
        cpStart = s;
        cpEnd = e;
      }
    });
  } catch {
    return true;
  }
  if (cpStart < 0) return true;
  let intentOnly = false;
  try {
    scanFields(stepPayload, cpStart, cpEnd, (number, wire, s, e) => {
      if (number === 9) {
        if (wire === 0) {
          const val = decodeVarint(stepPayload, s, e);
          intentOnly = val !== 0 && val !== 0n;
        } else {
          intentOnly = true;
        }
      }
    });
  } catch {
    return true;
  }
  return !intentOnly;
}

function parseStepMetadataInto(bytes, needUsage, needTool, out) {
  let createdMs = null;
  let generatedMs = null;
  let completedMs = null;
  let startedMs = null;
  let toolName = null;
  let usageStart = -1;
  let usageEnd = -1;
  let retryCount = 0;
  let lastRetryUsageStart = -1;
  let lastRetryUsageEnd = -1;

  if (bytes instanceof Uint8Array) {
    try {
      scanFields(bytes, 0, bytes.length, (number, wire, s, e) => {
        if (wire !== 2) return;
        if (number === 1) {
          if (createdMs === null) createdMs = safeReadTimestampMs(bytes, s, e);
        } else if (number === 4) {
          if (needTool && toolName === null) {
            let f1s = -1;
            let f1e = -1;
            let f2s = -1;
            let f2e = -1;
            try {
              scanFields(bytes, s, e, (tn, tw, ts, te) => {
                if (tw !== 2) return;
                if (tn === 2 && f2s < 0) {
                  f2s = ts;
                  f2e = te;
                } else if (tn === 1 && f1s < 0) {
                  f1s = ts;
                  f1e = te;
                }
              });
            } catch {
              // Ignore malformed toolCall message.
            }
            if (f2s >= 0) {
              const name = fastAsciiOrUtf8(bytes, f2s, f2e).trim();
              if (name) toolName = name;
            } else if (f1s >= 0) {
              const name = fastAsciiOrUtf8(bytes, f1s, f1e).trim();
              if (name && !name.startsWith('call_')) toolName = name;
            }
          }
        } else if (number === 7) {
          if (generatedMs === null) generatedMs = safeReadTimestampMs(bytes, s, e);
        } else if (number === 8) {
          if (completedMs === null) completedMs = safeReadTimestampMs(bytes, s, e);
        } else if (number === 32) {
          if (startedMs === null) startedMs = safeReadTimestampMs(bytes, s, e);
        } else if (needUsage && number === 9) {
          if (usageStart < 0) {
            usageStart = s;
            usageEnd = e;
          }
        } else if (needUsage && number === 28) {
          retryCount++;
          try {
            scanFields(bytes, s, e, (rn, rw, rs, re) => {
              if (rn === 2 && rw === 2) {
                lastRetryUsageStart = rs;
                lastRetryUsageEnd = re;
              }
            });
          } catch {
            // Ignore malformed retry entry.
          }
        }
      });
    } catch {
      // Ignore malformed step metadata.
    }
  }

  out.tsMs = generatedMs ?? completedMs ?? createdMs ?? startedMs ?? null;
  out.createdMs = createdMs;
  out.generatedMs = generatedMs;
  out.startedMs = startedMs;
  out.completedMs = completedMs;
  out.toolName = toolName;
  out.usage = null;
  out.retries = 0;

  if (needUsage) {
    const uStart = lastRetryUsageStart >= 0 ? lastRetryUsageStart : usageStart;
    const uEnd = lastRetryUsageStart >= 0 ? lastRetryUsageEnd : usageEnd;
    if (uStart >= 0) {
      try {
        const parsed = parseUsageMessage(bytes, uStart, uEnd);
        if (parsed.hasAny) out.usage = parsed;
      } catch {
        // Ignore malformed usage.
      }
    }
    out.retries = Math.max(0, retryCount - 1);
  }
  return out;
}

function parseStepMetadata(bytes, needUsage = true, needTool = false) {
  return parseStepMetadataInto(bytes, needUsage, needTool, {});
}

function parseGenMetadataRow(data) {
  if (!(data instanceof Uint8Array)) return null;
  let chatStart = -1;
  let chatEnd = -1;
  let firstStep = null;
  let lastStep = null;
  let configModelId = null;
  let configModelSlug = null;
  let configContextMax = null;

  try {
    scanFields(data, 0, data.length, (number, wire, s, e) => {
      if (number === 1 && wire === 2 && chatStart < 0) {
        chatStart = s;
        chatEnd = e;
      } else if (number === 2) {
        if (wire === 0) {
          const idx = safeCounter(data, s, e);
          if (firstStep === null) firstStep = idx;
          lastStep = idx;
        } else if (wire === 2) {
          const packed = parsePackedStepIndices(data, s, e);
          if (firstStep === null && packed.first !== null) firstStep = packed.first;
          if (packed.last !== null) lastStep = packed.last;
        }
      } else if (number === 3 && wire === 2) {
        try {
          scanFields(data, s, e, (cn, cw, cs, ce) => {
            if (cn === 1 && cw === 0 && configModelId === null) {
              configModelId = safeCounter(data, cs, ce);
            } else if (cn === 6 && cw === 0 && configContextMax === null) {
              configContextMax = safeCounter(data, cs, ce);
            } else if (cn === 28 && cw === 2 && configModelSlug === null) {
              configModelSlug = utf8Slice(data, cs, ce);
            }
          });
        } catch {
          // Ignore malformed field 3.
        }
      }
    });
  } catch {
    return null;
  }

  if (chatStart < 0) return null;

  let chatModelId = null;
  let firstUsageStart = -1;
  let firstUsageEnd = -1;
  let retryUsageStart = -1;
  let retryUsageEnd = -1;
  let retryInfosCount = 0;
  let explicitRetries = null;
  let startCheckpoint = null;
  let contextUsed = null;
  let contextMax = configContextMax;
  let ttftMs = null;
  let streamingMs = null;
  let modelSlug = null;
  let modelDisplayName = null;
  let modelEnum = null;
  let subagentType = null;
  let parentCascadeId = null;

  try {
    scanFields(data, chatStart, chatEnd, (number, wire, s, e) => {
      if (number === 3 && wire === 0 && chatModelId === null) {
        chatModelId = safeCounter(data, s, e);
      } else if (number === 4 && wire === 2 && firstUsageStart < 0) {
        firstUsageStart = s;
        firstUsageEnd = e;
      } else if (number === 9 && wire === 2) {
        try {
          scanFields(data, s, e, (sn, sw, ss, se) => {
            if (sn === 2 && sw === 0 && startCheckpoint === null) {
              const raw = decodeVarint(data, ss, se);
              startCheckpoint = typeof raw === 'number' ? raw : -1;
            } else if (sn === 10 && sw === 2) {
              scanFields(data, ss, se, (cn, cw, cs, ce) => {
                if (cn === 1 && cw === 0 && contextUsed === null) {
                  contextUsed = safeCounter(data, cs, ce);
                } else if (cn === 4 && cw === 0) {
                  contextMax = safeCounter(data, cs, ce);
                }
              });
            }
          });
        } catch {
          // Ignore malformed start message.
        }
      } else if (number === 11 && wire === 2 && ttftMs === null) {
        try {
          ttftMs = readTimestampMs(data, s, e);
        } catch {
          ttftMs = null;
        }
      } else if (number === 12 && wire === 2 && streamingMs === null) {
        try {
          streamingMs = readTimestampMs(data, s, e);
        } catch {
          streamingMs = null;
        }
      } else if (number === 14 && wire === 0 && explicitRetries === null) {
        explicitRetries = safeCounter(data, s, e);
      } else if (number === 17 && wire === 2) {
        retryInfosCount++;
        try {
          scanFields(data, s, e, (rn, rw, rs, re) => {
            if (rn === 2 && rw === 2) {
              retryUsageStart = rs;
              retryUsageEnd = re;
            }
          });
        } catch {
          // Ignore malformed retryInfo.
        }
      } else if (number === 19 && wire === 2 && modelSlug === null) {
        modelSlug = utf8Slice(data, s, e);
      } else if (number === 20 && wire === 2) {
        let key = '';
        let val = '';
        try {
          scanFields(data, s, e, (kn, kw, ks, ke) => {
            if (kn === 1 && kw === 2) key = utf8Slice(data, ks, ke);
            else if (kn === 2 && kw === 2) val = utf8Slice(data, ks, ke);
          });
        } catch {
          // Ignore malformed map entry.
        }
        if (key === 'model_enum' && !modelEnum) modelEnum = val;
        else if (key === 'subagent_type' && !subagentType) subagentType = val;
        else if (key === 'parent_cascade_id' && !parentCascadeId && val) parentCascadeId = val;
      } else if (number === 21 && wire === 2 && modelDisplayName === null) {
        modelDisplayName = utf8Slice(data, s, e);
      }
    });
  } catch {
    return null;
  }

  const uStart = retryUsageStart >= 0 ? retryUsageStart : firstUsageStart;
  const uEnd = retryUsageStart >= 0 ? retryUsageEnd : firstUsageEnd;
  if (uStart < 0) return null;

  let usage;
  try {
    usage = parseUsageMessage(data, uStart, uEnd);
  } catch {
    return null;
  }
  if (!usage.hasAny) return null;

  const modelId = chatModelId ?? usage.modelId ?? configModelId;
  const retries = Math.max(explicitRetries ?? 0, Math.max(0, retryInfosCount - 1));
  const totalInput = usage.uncachedInput + usage.cacheRead + usage.cacheWrite;
  const effectiveContextUsed = contextUsed ?? (totalInput > 0 ? totalInput : null);

  return {
    firstStep,
    lastStep,
    modelId,
    modelDisplayName,
    modelSlug: modelSlug || configModelSlug,
    modelEnum,
    subagentType,
    parentCascadeId,
    startCheckpoint,
    contextUsed: effectiveContextUsed,
    contextMax,
    ttftMs,
    streamingMs,
    retries,
    uncachedInput: usage.uncachedInput,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    outputTokens: usage.outputTokens,
    thinkingTokens: usage.thinkingTokens,
  };
}

function loadSummariesFromDir(baseDir) {
  const map = new Map();
  if (!baseDir) return map;
  const summaryPath = join(baseDir, 'conversation_summaries.db');
  let db;
  try {
    if (!statSync(summaryPath, { throwIfNoEntry: false })) return map;
    db = openReadOnlyDb(summaryPath);
    let stmt;
    try {
      stmt = db.prepare(SUMMARIES_FAST_SQL);
    } catch (err) {
      if (err && /no such column/i.test(String(err.message))) {
        const cols = new Set(
          db.prepare('PRAGMA table_info(conversation_summaries)').all().map(c => c.name),
        );
        const selectCols = [
          'conversation_id',
          cols.has('title') ? 'title' : "'' AS title",
          cols.has('last_modified_time') ? 'last_modified_time' : "'' AS last_modified_time",
          cols.has('workspace_uris') ? 'workspace_uris' : "'' AS workspace_uris",
          cols.has('agent_name') ? 'agent_name' : "'' AS agent_name",
          cols.has('parent_conversation_id') ? 'parent_conversation_id' : "'' AS parent_conversation_id",
          cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
          cols.has('step_count') ? 'step_count' : '-1 AS step_count',
          cols.has('not_fully_idle') ? 'not_fully_idle' : '0 AS not_fully_idle',
        ];
        stmt = db.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`);
      } else {
        return map;
      }
    }
    const projectMemo = new Map();
    for (const row of stmt.iterate()) {
      if (!row.conversation_id) continue;
      const rawUris = row.workspace_uris || '';
      let project = projectMemo.get(rawUris);
      if (project === undefined) {
        project = extractProjectName(rawUris);
        projectMemo.set(rawUris, project);
      }
      map.set(row.conversation_id, {
        title: typeof row.title === 'string' ? row.title.trim() : '',
        lastModifiedMs: parseSqlDateTimeMs(row.last_modified_time),
        project,
        agentName: typeof row.agent_name === 'string' ? row.agent_name.trim() : '',
        parentId: typeof row.parent_conversation_id === 'string' && row.parent_conversation_id.trim()
          ? row.parent_conversation_id.trim()
          : null,
        nestingDepth: Number(row.nesting_depth) || 0,
        stepCount: Number(row.step_count ?? -1),
        notFullyIdle: Boolean(row.not_fully_idle),
      });
    }
  } catch {
    // Summaries DB is optional; degrade gracefully.
  } finally {
    db?.close();
  }
  return map;
}

function computeGenRowSig(data) {
  if (!(data instanceof Uint8Array) || data.length === 0) return '';
  return createHash('sha1').update(data).digest('base64url');
}

function computeCheckpointSig(status, metadata, stepPayload) {
  const metaLen = metadata instanceof Uint8Array ? metadata.length : 0;
  const payloadLen = stepPayload instanceof Uint8Array ? stepPayload.length : 0;
  const h = createHash('sha1');
  h.update(`${status ?? ''}:${metaLen}:${payloadLen}:`);
  if (metaLen > 0) h.update(metadata);
  if (payloadLen > 0) h.update(stepPayload);
  return h.digest('base64url');
}

function computeToolStepSig(status, hasErr, metadata) {
  const metaLen = metadata instanceof Uint8Array ? metadata.length : 0;
  const h = createHash('sha1');
  h.update(`${status ?? ''}:${hasErr ? 1 : 0}:${metaLen}:`);
  if (metaLen > 0) h.update(metadata);
  return h.digest('base64url');
}

function detectConversationRequests(db, {
  fileStem,
  source,
  summaryMeta,
  fallbackTsMs,
}) {
  let cascadeId = fileStem;
  try {
    const row = db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 1').get();
    if (row?.cascade_id) cascadeId = String(row.cascade_id);
  } catch {
    // Minimal fixtures may omit trajectory_meta.
  }

  let identity = { parent: null, subagent: false, fork: false };
  try {
    const blob = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    if (blob?.data) identity = parseIdentityBlob(blob.data);
  } catch {
    // Minimal fixtures may omit trajectory_metadata_blob.
  }

  const stepTimestamps = new Map();
  const checkpointStepIndices = [];
  const compactionCalls = [];
  const toolEvents = [];
  const rawRetryLoops = [];
  const stepByteEvents = []; // { idx, kind: 0=tool|1=user|3=comp|4=sub|5=reply, bytes, tsMs }
  const pendingUntimedByteEvents = [];
  let minStepTs = null;
  let maxStepTs = null;
  let lastKnownStepTs = null;
  let cpCount = 0;
  let lastCpStepIdx = -1;
  let lastCpRow = null;
  let toolStepCount = 0;
  let lastToolStepIdx = -1;
  let lastToolRow = null;

  let streakTool = null;
  let streakCount = 0;
  let streakBytes = 0;
  let streakStartIdx = -1;
  let streakEndIdx = -1;
  let streakLastTs = null;

  const flushRetryStreak = () => {
    if (streakCount >= 3 && streakTool) {
      rawRetryLoops.push({
        tool: streakTool,
        streak: streakCount,
        bytes: streakBytes,
        startIdx: streakStartIdx,
        endIdx: streakEndIdx,
        tsMs: streakLastTs,
      });
    }
    streakTool = null;
    streakCount = 0;
    streakBytes = 0;
    streakStartIdx = -1;
    streakEndIdx = -1;
    streakLastTs = null;
  };

  try {
    // Fast path: run full SELECT directly without per-DB PRAGMA table_info(steps).
    // Only fall back to PRAGMA inspection if a minimal fixture omits status/step_payload/error_details.
    let stepStmt;
    try {
      stepStmt = db.prepare(STEPS_FAST_SQL);
    } catch (err) {
      if (err && /no such column/i.test(String(err.message))) {
        const stepCols = new Set(db.prepare('PRAGMA table_info(steps)').all().map(c => c.name));
        const hasStatus = stepCols.has('status');
        const hasPayload = stepCols.has('step_payload');
        const hasErrDetails = stepCols.has('error_details');
        const querySql = `SELECT idx, step_type, ${hasStatus ? 'status' : '3 AS status'}, CASE WHEN step_type IN (${STEPS_META_TYPES_SQL}) THEN metadata ELSE NULL END AS metadata, ${
          hasPayload ? 'CASE WHEN step_type = 23 THEN step_payload ELSE NULL END AS cp_payload' : 'NULL AS cp_payload'
        }, ${hasPayload ? 'length(step_payload) AS payload_len' : '0 AS payload_len'}, ${
          hasErrDetails ? 'CASE WHEN error_details IS NOT NULL AND length(error_details) > 0 THEN 1 ELSE 0 END AS has_err' : '0 AS has_err'
        } FROM steps ORDER BY idx`;
        stepStmt = db.prepare(querySql);
      } else {
        throw err;
      }
    }
    const stepMetaScratch = {
      tsMs: null,
      createdMs: null,
      generatedMs: null,
      startedMs: null,
      completedMs: null,
      toolName: null,
      usage: null,
      retries: 0,
    };
    for (const row of stepStmt.iterate()) {
      const stepType = row.step_type;
      const isCheckpoint = stepType === 23;
      const isToolType = TOOL_STEP_TYPES.has(stepType);
      const payloadLen = Number(row.payload_len) || 0;

      let parsed = null;
      if (row.metadata instanceof Uint8Array) {
        parsed = parseStepMetadataInto(row.metadata, isCheckpoint, isToolType, stepMetaScratch);
        if (parsed.tsMs !== null && Number.isFinite(parsed.tsMs) && parsed.tsMs > 0) {
          stepTimestamps.set(row.idx, parsed.tsMs);
          lastKnownStepTs = parsed.tsMs;
          if (minStepTs === null || parsed.tsMs < minStepTs) minStepTs = parsed.tsMs;
          if (maxStepTs === null || parsed.tsMs > maxStepTs) maxStepTs = parsed.tsMs;
          if (pendingUntimedByteEvents.length > 0) {
            for (let k = 0; k < pendingUntimedByteEvents.length; k++) {
              pendingUntimedByteEvents[k].tsMs = parsed.tsMs;
            }
            pendingUntimedByteEvents.length = 0;
          }
        }
      }

      if (stepType === 14 || isCheckpoint) {
        flushRetryStreak();
      }

      if (isToolType) {
        toolStepCount += 1;
        lastToolStepIdx = row.idx;
        lastToolRow = {
          status: row.status,
          hasErr: row.has_err === 1,
          metadata: row.metadata,
        };
      }

      if (isCheckpoint) {
        cpCount += 1;
        lastCpStepIdx = row.idx;
        lastCpRow = {
          status: row.status,
          metadata: row.metadata,
          cpPayload: row.cp_payload,
        };
        if (row.status === 3 && isEffectiveCheckpointPayload(row.cp_payload)) {
          checkpointStepIndices.push(row.idx);
        }
        if (parsed?.usage) {
          compactionCalls.push({
            stepIdx: row.idx,
            tsMs: parsed.tsMs,
            usage: parsed.usage,
            retries: parsed.retries,
          });
        }
      }

      // Context mix byte classification (pure numeric length, zero content stored)
      if (payloadLen > 0) {
        let cmKind = -1;
        if (isToolType || parsed?.toolName) cmKind = 0; // toolOutputs
        else if (stepType === 14) cmKind = 1; // userMessages
        else if (isCheckpoint) cmKind = 3; // compactionSummaries
        else if (stepType === 101 || stepType === 17 || stepType === 90) cmKind = 4; // subagentNotices
        else if (stepType === 15) cmKind = 5; // assistantReplies fallback
        if (cmKind >= 0) {
          const evTs = parsed?.tsMs ?? lastKnownStepTs;
          const ev = { idx: row.idx, kind: cmKind, bytes: payloadLen, tsMs: evTs };
          stepByteEvents.push(ev);
          if (evTs === null) pendingUntimedByteEvents.push(ev);
        }
      }

      // Tool timing & retry loop detection
      if (parsed?.toolName) {
        const toolName = parsed.toolName;
        const isErr = row.status === 7 || row.has_err === 1;
        const startMs = parsed.startedMs ?? parsed.generatedMs ?? parsed.createdMs;
        const endMs = parsed.completedMs;
        const rawDur = startMs && endMs && endMs > startMs ? endMs - startMs : 0;
        const durMs = rawDur > 0 && rawDur <= MAX_SANE_TOOL_DURATION_MS ? Math.round(rawDur) : 0;
        const evTs = endMs ?? startMs ?? parsed.tsMs ?? lastKnownStepTs;

        if (!ASYNC_WAIT_TOOLS.has(toolName.toLowerCase())) {
          toolEvents.push({
            tool: toolName,
            startMs: durMs > 0 ? startMs : null,
            endMs: durMs > 0 ? endMs : null,
            durMs,
            isErr,
            tsMs: evTs,
          });
        }

        if (isErr) {
          if (streakTool === toolName) {
            streakCount += 1;
            streakBytes += payloadLen;
            streakEndIdx = row.idx;
            if (evTs) streakLastTs = evTs;
          } else {
            flushRetryStreak();
            streakTool = toolName;
            streakCount = 1;
            streakBytes = payloadLen;
            streakStartIdx = row.idx;
            streakEndIdx = row.idx;
            streakLastTs = evTs;
          }
        } else {
          flushRetryStreak();
        }
      }
    }
    flushRetryStreak();
  } catch {
    // Steps table may be empty or absent in minimal fixtures.
  }

  const lastCpSig = lastCpRow
    ? computeCheckpointSig(lastCpRow.status, lastCpRow.metadata, lastCpRow.cpPayload)
    : '';
  const lastToolSig = lastToolRow
    ? computeToolStepSig(lastToolRow.status, lastToolRow.hasErr, lastToolRow.metadata)
    : '';

  const dbModelNames = new Map();
  const rawChatCalls = [];
  let inferredParent = null;
  let inferredSubagentType = null;
  const missingStepIndices = new Set();
  let lastGenIdx = -1;
  let lastGenData = null;

  try {
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').iterate()) {
      if (typeof row.idx === 'number') {
        lastGenIdx = row.idx;
        lastGenData = row.data;
      }
      const parsed = parseGenMetadataRow(row.data);
      if (!parsed) continue;
      if (parsed.parentCascadeId && !inferredParent) inferredParent = parsed.parentCascadeId;
      if (parsed.subagentType && !inferredSubagentType) inferredSubagentType = parsed.subagentType;
      const model = resolveModelName({
        displayName: parsed.modelDisplayName,
        slug: parsed.modelSlug,
        enumName: parsed.modelEnum,
        modelId: parsed.modelId,
        dbModelNames,
      });
      const stepTs =
        (parsed.firstStep !== null ? stepTimestamps.get(parsed.firstStep) : null) ??
        (parsed.lastStep !== null ? stepTimestamps.get(parsed.lastStep) : null) ??
        null;
      if (stepTs === null) {
        if (parsed.firstStep !== null) missingStepIndices.add(parsed.firstStep);
        if (parsed.lastStep !== null) missingStepIndices.add(parsed.lastStep);
      }
      rawChatCalls.push({
        genIdx: row.idx,
        firstStep: parsed.firstStep,
        stepIdx: parsed.firstStep ?? parsed.lastStep ?? row.idx,
        lastStep: parsed.lastStep ?? parsed.firstStep ?? null,
        kind: 'chat',
        model,
        tsMs: stepTs,
        ttftMs: parsed.ttftMs,
        streamingMs: parsed.streamingMs,
        uncachedInput: parsed.uncachedInput,
        cacheRead: parsed.cacheRead,
        cacheWrite: parsed.cacheWrite,
        outputTokens: parsed.outputTokens,
        thinkingTokens: parsed.thinkingTokens,
        retries: parsed.retries,
        contextUsed: parsed.contextUsed,
        contextMax: parsed.contextMax,
        startCheckpoint: parsed.startCheckpoint,
      });
    }
  } catch {
    // gen_metadata table may be absent in minimal fixtures.
  }

  // Fallback query for any gen_metadata calls referencing non-15/23 step types
  if (missingStepIndices.size > 0) {
    try {
      const ids = [...missingStepIndices];
      const placeholders = ids.map(() => '?').join(',');
      for (const row of db.prepare(`SELECT idx, metadata FROM steps WHERE idx IN (${placeholders})`).iterate(...ids)) {
        const parsed = parseStepMetadata(row.metadata, false);
        if (parsed.tsMs !== null && Number.isFinite(parsed.tsMs) && parsed.tsMs > 0) {
          stepTimestamps.set(row.idx, parsed.tsMs);
          if (minStepTs === null || parsed.tsMs < minStepTs) minStepTs = parsed.tsMs;
          if (maxStepTs === null || parsed.tsMs > maxStepTs) maxStepTs = parsed.tsMs;
        }
      }
      for (const call of rawChatCalls) {
        if (call.tsMs === null) {
          call.tsMs =
            (call.firstStep !== null ? stepTimestamps.get(call.firstStep) : null) ??
            (call.lastStep !== null ? stepTimestamps.get(call.lastStep) : null) ??
            null;
        }
      }
    } catch {
      // Ignore fallback failure on minimal fixtures.
    }
  }

  const parentId = identity.fork
    ? null
    : (identity.parent || summaryMeta?.parentId || inferredParent || null);
  const effectiveParentId = parentId && parentId !== cascadeId ? parentId : null;
  const agentName = summaryMeta?.agentName || inferredSubagentType || '';
  const isBackgroundAgent = BACKGROUND_AGENT_NAMES.has(agentName.toLowerCase());
  const isSubagent = Boolean(
    !identity.fork &&
    (identity.subagent || effectiveParentId || inferredSubagentType || (summaryMeta?.nestingDepth ?? 0) > 0),
  );
  const chatRole = isBackgroundAgent ? 'background' : (isSubagent ? 'subagent' : 'main');

  // Assign deterministic timestamps to any calls lacking step timestamps
  const anchorTs = maxStepTs ?? summaryMeta?.lastModifiedMs ?? fallbackTsMs;
  for (let i = 0; i < rawChatCalls.length; i++) {
    if (!rawChatCalls[i].tsMs) {
      rawChatCalls[i].tsMs = anchorTs;
    }
  }

  // Classify cold misses across chat requests within this conversation stream
  const allRequests = [];
  let prevChat = null;
  let cpCursor = 0;

  for (const call of rawChatCalls) {
    let hadCompactionBetween = false;
    if (prevChat && call.stepIdx !== null) {
      while (cpCursor < checkpointStepIndices.length && checkpointStepIndices[cpCursor] <= (prevChat.lastStep ?? prevChat.stepIdx)) {
        cpCursor++;
      }
      if (cpCursor < checkpointStepIndices.length && checkpointStepIndices[cpCursor] <= call.stepIdx) {
        hadCompactionBetween = true;
      }
    }

    const totalInput = call.uncachedInput + call.cacheRead + call.cacheWrite;
    const hitRate = totalInput > 0 ? call.cacheRead / totalInput : 0;
    const isColdMiss =
      totalInput >= COLD_MISS_MIN_INPUT &&
      (call.cacheRead === 0 ||
        (prevChat !== null &&
          hitRate < COLD_MISS_LOW_HIT_RATE &&
          (call.uncachedInput + call.cacheWrite) >= COLD_MISS_LOW_HIT_MIN_UNCACHED));

    let missReason = null;
    if (isColdMiss) {
      const checkpointIncreased =
        prevChat !== null &&
        typeof call.startCheckpoint === 'number' &&
        call.startCheckpoint >= 0 &&
        (typeof prevChat.startCheckpoint !== 'number' || call.startCheckpoint > prevChat.startCheckpoint);
      const contextDroppedSharply =
        prevChat !== null &&
        prevChat.contextUsed !== null &&
        call.contextUsed !== null &&
        prevChat.contextUsed >= 20000 &&
        call.contextUsed < prevChat.contextUsed * 0.65;

      if (!prevChat) {
        missReason = 'cold-start';
      } else if (hadCompactionBetween || checkpointIncreased || contextDroppedSharply) {
        missReason = 'compaction';
      } else if (call.model !== prevChat.model) {
        missReason = 'model-switch';
      } else if (call.tsMs && prevChat.tsMs && call.tsMs - prevChat.tsMs >= CACHE_TTL_MS) {
        missReason = 'ttl-expired';
      } else {
        missReason = 'prefix-change';
      }
    }

    const totalGenMs =
      call.streamingMs !== null && call.streamingMs > 0 && call.ttftMs !== null
        ? call.ttftMs + call.streamingMs
        : null;
    const tps = totalGenMs && call.outputTokens > 0 ? (call.outputTokens * 1000) / totalGenMs : null;

    allRequests.push({
      source,
      agentName: chatRole === 'main' ? '' : agentName,
      kind: 'chat',
      role: chatRole,
      model: call.model,
      tsMs: call.tsMs,
      ttftMs: call.ttftMs !== null ? Math.round(call.ttftMs) : null,
      streamingMs: call.streamingMs !== null ? Math.round(call.streamingMs) : null,
      tps: tps !== null ? round1(tps) : null,
      uncachedInput: call.uncachedInput,
      cacheRead: call.cacheRead,
      cacheWrite: call.cacheWrite,
      outputTokens: call.outputTokens,
      thinkingTokens: call.thinkingTokens,
      hitRate: round4(hitRate),
      retries: call.retries,
      contextUsed: call.contextUsed,
      contextMax: call.contextMax,
      coldMiss: isColdMiss,
      missReason,
      sortKey: call.stepIdx ?? call.genIdx,
    });
    prevChat = call;
  }

  // Add background compaction calls (step_type = 23 with ModelUsage)
  for (const cp of compactionCalls) {
    const model = resolveModelName({
      displayName: null,
      slug: null,
      enumName: null,
      modelId: cp.usage.modelId,
      dbModelNames,
    });
    const totalInput = cp.usage.uncachedInput + cp.usage.cacheRead + cp.usage.cacheWrite;
    const hitRate = totalInput > 0 ? cp.usage.cacheRead / totalInput : 0;
    allRequests.push({
      source,
      agentName: '',
      kind: 'compaction',
      role: 'background',
      model,
      tsMs: cp.tsMs ?? anchorTs,
      ttftMs: null,
      streamingMs: null,
      tps: null,
      uncachedInput: cp.usage.uncachedInput,
      cacheRead: cp.usage.cacheRead,
      cacheWrite: cp.usage.cacheWrite,
      outputTokens: cp.usage.outputTokens,
      thinkingTokens: cp.usage.thinkingTokens,
      hitRate: round4(hitRate),
      retries: cp.retries,
      contextUsed: totalInput > 0 ? totalInput : null,
      contextMax: null,
      coldMiss: false,
      missReason: null,
      sortKey: cp.stepIdx,
    });
  }

  allRequests.sort((a, b) => (a.tsMs - b.tsMs) || (a.sortKey - b.sortKey));

  const lastModifiedMs = Math.max(
    summaryMeta?.lastModifiedMs ?? 0,
    maxStepTs ?? 0,
    allRequests.length ? allRequests[allRequests.length - 1].tsMs : 0,
    fallbackTsMs || 0,
  );

  // Attribute retry loop wasted token estimates using payload bytes + overlapping chat turn tokens
  const retryLoops = [];
  for (let i = 0; i < rawRetryLoops.length; i++) {
    const loop = rawRetryLoops[i];
    let turnTokens = 0;
    for (let j = 0; j < rawChatCalls.length; j++) {
      const c = rawChatCalls[j];
      const cStart = c.firstStep ?? c.stepIdx;
      const cEnd = c.lastStep ?? cStart;
      if (cStart !== null && cEnd !== null && cEnd >= loop.startIdx && cStart <= loop.endIdx) {
        turnTokens += c.uncachedInput + c.outputTokens;
      }
    }
    const payloadTok = Math.round(loop.bytes / 4);
    const wastedTokensEst = Math.max(payloadTok + turnTokens, payloadTok || loop.streak * 150);
    retryLoops.push({
      tool: loop.tool,
      streak: loop.streak,
      wastedTokensEst,
      tsMs: loop.tsMs ?? anchorTs,
    });
  }

  // Estimate system prompt + tool definitions overhead from the session's first chat call
  let systemOverheadEst = null;
  if (rawChatCalls.length > 0) {
    const firstCall = rawChatCalls[0];
    const firstStepIdx = firstCall.firstStep ?? firstCall.stepIdx ?? Infinity;
    let priorBytes = 0;
    for (let i = 0; i < stepByteEvents.length; i++) {
      const ev = stepByteEvents[i];
      if (ev.idx <= firstStepIdx && (ev.kind === 1 || ev.kind === 4)) {
        priorBytes += ev.bytes;
      }
    }
    const firstInput = firstCall.uncachedInput + firstCall.cacheRead + firstCall.cacheWrite;
    const sysTokens = Math.max(0, firstInput - Math.round(priorBytes / 4));
    if (sysTokens > 0) {
      systemOverheadEst = { tokens: sysTokens, tsMs: firstCall.tsMs || anchorTs };
    }
  }

  for (let i = 0; i < toolEvents.length; i++) {
    if (!toolEvents[i].tsMs) toolEvents[i].tsMs = anchorTs;
  }
  for (let i = 0; i < stepByteEvents.length; i++) {
    if (!stepByteEvents[i].tsMs) stepByteEvents[i].tsMs = anchorTs;
  }

  const lastGenHash = computeGenRowSig(lastGenData);

  return {
    id: cascadeId,
    source,
    parentId: effectiveParentId,
    isSubagent,
    isFork: identity.fork,
    agentName,
    lastModifiedMs,
    lastGenIdx,
    lastGenHash,
    cpCount,
    lastCpStepIdx,
    lastCpSig,
    toolStepCount,
    lastToolStepIdx,
    lastToolSig,
    requests: allRequests,
    toolEvents,
    retryLoops,
    stepByteEvents,
    systemOverheadEst,
  };
}

function createEmptyDaySummary() {
  return {
    reqs: 0,
    uncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
    ttftSum: 0,
    ttftN: 0,
    tpsSum: 0,
    tpsN: 0,
    coldMisses: 0,
    missReasons: [0, 0, 0, 0, 0],
    subagentTokens: 0,
    modelWaitMs: 0,
    toolExecMs: 0,
    hours: {},
    models: {},
    tools: {},
    retryLoops: [],
    contextMix: [0, 0, 0, 0, 0, 0],
  };
}

function buildCachedSessionSummary(
  parsed,
  fileName,
  stamp,
  roleSig = '',
  summarySig = '',
  notFullyIdle = false,
) {
  // Aggregate by local calendar date so every range filter (today/7d/14d/30d/90d/all) is exact
  // while keeping the persisted disk cache compact.
  const days = {};
  const ensureDay = tsMs => {
    const dt = new Date(tsMs);
    const dateKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    let day = days[dateKey];
    if (!day) {
      day = createEmptyDaySummary();
      days[dateKey] = day;
    }
    return { day, dt, dateKey };
  };

  for (const req of parsed.requests) {
    const { day, dt } = ensureDay(req.tsMs);

    const totalInput = req.uncachedInput + req.cacheRead + req.cacheWrite;
    const totalTokens = totalInput + req.outputTokens;
    const reqCost = estimateModelCost(req.model, {
      uncachedInput: req.uncachedInput,
      cacheRead: req.cacheRead,
      cacheWrite: req.cacheWrite,
      outputTokens: req.outputTokens,
    });
    day.reqs += 1;
    day.uncached += req.uncachedInput;
    day.cacheRead += req.cacheRead;
    day.cacheWrite += req.cacheWrite;
    day.output += req.outputTokens;
    day.thinking += req.thinkingTokens;
    if (req.ttftMs !== null) {
      day.ttftSum += req.ttftMs;
      day.ttftN += 1;
    }
    if (req.ttftMs !== null && req.streamingMs !== null && (req.ttftMs + req.streamingMs) > 0) {
      day.modelWaitMs += Math.round(req.ttftMs + req.streamingMs);
    }
    if (req.tps !== null) {
      day.tpsSum += req.tps;
      day.tpsN += 1;
    }
    if (req.coldMiss) {
      day.coldMisses += 1;
      const reasonIdx = MISS_REASON_INDEX.get(req.missReason);
      if (reasonIdx !== undefined) day.missReasons[reasonIdx] += 1;
    }
    if (req.role === 'subagent') {
      day.subagentTokens += totalTokens;
    }

    const hour = dt.getHours();
    const hBucket = day.hours[hour] || [0, 0, 0];
    hBucket[0] += 1;
    hBucket[1] += totalTokens;
    hBucket[2] = (hBucket[2] || 0) + reqCost.costUsd;
    day.hours[hour] = hBucket;

    const roleIdx = ROLE_INDEX.get(req.role) ?? 0;
    const mKey = `${roleIdx}|${req.model}`;
    let mBucket = day.models[mKey];
    if (!mBucket) {
      // [calls, uncached, cacheRead, cacheWrite, output, thinking, ttftSum, ttftN, tpsSum, tpsN, retries, thinkingCalls, overthinkSteps]
      mBucket = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      day.models[mKey] = mBucket;
    }
    mBucket[0] += 1;
    mBucket[1] += req.uncachedInput;
    mBucket[2] += req.cacheRead;
    mBucket[3] += req.cacheWrite;
    mBucket[4] += req.outputTokens;
    mBucket[5] += req.thinkingTokens;
    if (req.ttftMs !== null) {
      mBucket[6] += req.ttftMs;
      mBucket[7] += 1;
    }
    if (req.tps !== null) {
      mBucket[8] += req.tps;
      mBucket[9] += 1;
    }
    mBucket[10] += req.retries;
    if (req.thinkingTokens > 0) {
      mBucket[11] += 1;
      if (isOverthinkRequest(req.outputTokens, req.thinkingTokens)) {
        mBucket[12] += 1;
      }
    }
  }

  // Tool intervals (union per date) + per-tool latency histograms
  const intervalsByDate = new Map();
  const toolEvents = parsed.toolEvents || [];
  for (let i = 0; i < toolEvents.length; i++) {
    const ev = toolEvents[i];
    const { day, dateKey } = ensureDay(ev.tsMs);
    if (ev.startMs !== null && ev.endMs !== null && ev.endMs > ev.startMs) {
      let ivList = intervalsByDate.get(dateKey);
      if (!ivList) {
        ivList = [];
        intervalsByDate.set(dateKey, ivList);
      }
      ivList.push([ev.startMs, ev.endMs]);
    }
    let tAgg = day.tools[ev.tool];
    if (!tAgg) {
      // { calls, totalMs, errors, maxMs, hist: Map<bucketIdx, count> }
      tAgg = { calls: 0, totalMs: 0, errors: 0, maxMs: 0, hist: null };
      day.tools[ev.tool] = tAgg;
    }
    tAgg.calls += 1;
    tAgg.totalMs += ev.durMs;
    if (ev.isErr) tAgg.errors += 1;
    if (ev.durMs > tAgg.maxMs) tAgg.maxMs = ev.durMs;
    if (!tAgg.hist) tAgg.hist = new Map();
    const bIdx = toolDurationBucket(ev.durMs);
    tAgg.hist.set(bIdx, (tAgg.hist.get(bIdx) || 0) + 1);
  }
  for (const [dateKey, ivList] of intervalsByDate) {
    const day = days[dateKey];
    if (day) day.toolExecMs = Math.round(mergeIntervalsMs(ivList));
  }
  // Convert per-day tool objects into compact array format:
  // calls === 1: [1, totalMs, errors] (trimmed)
  // calls >= 2: [calls, totalMs, errors, maxMs, b0, c0, ...]
  for (const day of Object.values(days)) {
    const compactedTools = {};
    for (const [toolName, tAgg] of Object.entries(day.tools)) {
      if (tAgg.calls === 1) {
        const arr = [1, Math.round(tAgg.totalMs), tAgg.errors];
        while (arr.length > 2 && arr[arr.length - 1] === 0) arr.pop();
        compactedTools[toolName] = arr;
      } else {
        const arr = [tAgg.calls, Math.round(tAgg.totalMs), tAgg.errors, Math.round(tAgg.maxMs)];
        if (tAgg.hist) {
          const sortedBuckets = [...tAgg.hist.entries()].sort((a, b) => a[0] - b[0]);
          for (let j = 0; j < sortedBuckets.length; j++) {
            arr.push(sortedBuckets[j][0], sortedBuckets[j][1]);
          }
        }
        compactedTools[toolName] = arr;
      }
    }
    day.tools = compactedTools;
  }

  // Retry loops per day: aggregate by tool -> [tool, loopCount, maxStreak, wastedSteps, wastedTokensEst]
  const retryLoops = parsed.retryLoops || [];
  if (retryLoops.length > 0) {
    const byDateTool = new Map();
    for (let i = 0; i < retryLoops.length; i++) {
      const lp = retryLoops[i];
      const { dateKey } = ensureDay(lp.tsMs);
      let toolMap = byDateTool.get(dateKey);
      if (!toolMap) {
        toolMap = new Map();
        byDateTool.set(dateKey, toolMap);
      }
      let agg = toolMap.get(lp.tool);
      if (!agg) {
        agg = [lp.tool, 0, 0, 0, 0];
        toolMap.set(lp.tool, agg);
      }
      agg[1] += 1;
      if (lp.streak > agg[2]) agg[2] = lp.streak;
      agg[3] += lp.streak;
      agg[4] += lp.wastedTokensEst;
    }
    for (const [dateKey, toolMap] of byDateTool) {
      days[dateKey].retryLoops = [...toolMap.values()];
    }
  }

  // Context mix token estimates per day: [toolTok, userTok, sysTok, compTok, subTok, replyFallbackTok]
  const stepByteEvents = parsed.stepByteEvents || [];
  const bytesByDate = new Map();
  for (let i = 0; i < stepByteEvents.length; i++) {
    const ev = stepByteEvents[i];
    const { dateKey } = ensureDay(ev.tsMs);
    let arr = bytesByDate.get(dateKey);
    if (!arr) {
      arr = [0, 0, 0, 0, 0, 0];
      bytesByDate.set(dateKey, arr);
    }
    arr[ev.kind] += ev.bytes;
  }
  for (const [dateKey, bArr] of bytesByDate) {
    const cm = days[dateKey].contextMix;
    cm[0] += Math.round(bArr[0] / 4);
    cm[1] += Math.round(bArr[1] / 4);
    cm[3] += Math.round(bArr[3] / 4);
    cm[4] += Math.round(bArr[4] / 4);
    cm[5] += Math.round(bArr[5] / 4);
  }
  if (parsed.systemOverheadEst && parsed.systemOverheadEst.tokens > 0) {
    const { day } = ensureDay(parsed.systemOverheadEst.tsMs);
    day.contextMix[2] += parsed.systemOverheadEst.tokens;
  }

  return {
    fileName,
    stamp,
    roleSig,
    summarySig,
    notFullyIdle: Boolean(notFullyIdle),
    id: parsed.id,
    source: parsed.source,
    parentId: parsed.parentId,
    isSubagent: parsed.isSubagent,
    isFork: parsed.isFork,
    agentName: parsed.agentName,
    lastModifiedMs: parsed.lastModifiedMs,
    lastGenIdx: parsed.lastGenIdx,
    lastGenHash: parsed.lastGenHash,
    cpCount: parsed.cpCount,
    lastCpStepIdx: parsed.lastCpStepIdx,
    lastCpSig: parsed.lastCpSig,
    toolStepCount: parsed.toolStepCount,
    lastToolStepIdx: parsed.lastToolStepIdx,
    lastToolSig: parsed.lastToolSig,
    days,
  };
}

function computeRoleSig(summaryMeta) {
  if (!summaryMeta) return '';
  return `${summaryMeta.parentId || ''}|${summaryMeta.agentName || ''}|${summaryMeta.nestingDepth || 0}`;
}

function computeSummarySig(summaryMeta) {
  if (!summaryMeta) return '';
  return `${summaryMeta.lastModifiedMs ?? ''}|${summaryMeta.stepCount ?? -1}|${summaryMeta.notFullyIdle ? 1 : 0}`;
}

function nsStringToMs(nsStr) {
  if (!nsStr) return 0;
  const s = String(nsStr);
  if (s.length > 6) return Number(s.slice(0, -6)) || 0;
  return Math.floor(Number(s) / 1e6) || 0;
}

function packStamp(stamp) {
  if (stamp.walIno || stamp.walSize || stamp.walMtimeNs) {
    return [stamp.ino, stamp.size, stamp.mtimeNs, stamp.walIno, stamp.walSize, stamp.walMtimeNs];
  }
  return [stamp.ino, stamp.size, stamp.mtimeNs];
}

function unpackStamp(st) {
  if (!Array.isArray(st) || st.length < 3) return null;
  const mtimeNs = String(st[2]);
  const walMtimeNs = st[5] ? String(st[5]) : '';
  return {
    ino: String(st[0]),
    size: String(st[1]),
    mtimeNs,
    mtimeMs: nsStringToMs(mtimeNs),
    walIno: st[3] ? String(st[3]) : '',
    walSize: st[4] ? String(st[4]) : '',
    walMtimeNs,
    walMtimeMs: walMtimeNs ? nsStringToMs(walMtimeNs) : 0,
  };
}

function packCacheV4(cache) {
  const modelTable = [];
  const modelToIdx = new Map();
  const internModel = name => {
    let idx = modelToIdx.get(name);
    if (idx === undefined) {
      idx = modelTable.length;
      modelTable.push(name);
      modelToIdx.set(name, idx);
    }
    return idx;
  };

  const toolTable = [];
  const toolToIdx = new Map();
  const internTool = name => {
    let idx = toolToIdx.get(name);
    if (idx === undefined) {
      idx = toolTable.length;
      toolTable.push(name);
      toolToIdx.set(name, idx);
    }
    return idx;
  };

  const packedEntries = [];
  for (const entry of Object.values(cache.entries)) {
    const packedDays = {};
    for (const [dateStr, day] of Object.entries(entry.days || {})) {
      const pd = {};
      if (day.coldMisses) pd.mr = day.missReasons;
      if (day.hours && Object.keys(day.hours).length) {
        const ph = {};
        for (const [hKey, hVals] of Object.entries(day.hours)) {
          if (!Array.isArray(hVals)) continue;
          const cost = hVals[2] ? Math.round(hVals[2] * 1e6) / 1e6 : 0;
          ph[hKey] = cost > 0 ? [hVals[0] || 0, hVals[1] || 0, cost] : [hVals[0] || 0, hVals[1] || 0];
        }
        if (Object.keys(ph).length) pd.h = ph;
      }

      const packedModels = {};
      for (const [mKey, mVals] of Object.entries(day.models || {})) {
        const sep = mKey.indexOf('|');
        const rolePart = sep >= 0 ? mKey.slice(0, sep) : '0';
        const modelName = sep >= 0 ? mKey.slice(sep + 1) : mKey;
        const mIdx = internModel(modelName);
        // Sparse-tail order:
        // [calls, uncached, cacheRead, output, ttftSum, ttftN, tpsSum, tpsN, thinking, cacheWrite, retries, thinkingCalls, overthinkSteps]
        const arr = [
          mVals[0] || 0,
          mVals[1] || 0,
          mVals[2] || 0,
          mVals[4] || 0,
          mVals[6] || 0,
          mVals[7] || 0,
          mVals[9] ? round1(mVals[8] || 0) : 0,
          mVals[9] || 0,
          mVals[5] || 0,
          mVals[3] || 0,
          mVals[10] || 0,
          mVals[11] || 0,
          mVals[12] || 0,
        ];
        while (arr.length > 1 && arr[arr.length - 1] === 0) arr.pop();
        packedModels[`${rolePart}|${mIdx}`] = arr;
      }
      if (Object.keys(packedModels).length) pd.m = packedModels;

      if (day.modelWaitMs) pd.mw = Math.round(day.modelWaitMs);
      if (day.toolExecMs) pd.te = Math.round(day.toolExecMs);

      if (day.toolsIdx && entry._toolTable) {
        const packedTools = {};
        for (const tIdxStr in day.toolsIdx) {
          const tArr = day.toolsIdx[tIdxStr];
          if (!Array.isArray(tArr) || !tArr.length) continue;
          const tName = entry._toolTable[Number(tIdxStr)] || `tool_${tIdxStr}`;
          packedTools[internTool(tName)] = tArr;
        }
        if (Object.keys(packedTools).length) pd.tl = packedTools;
      } else if (day.tools && Object.keys(day.tools).length) {
        const packedTools = {};
        for (const [tName, tArr] of Object.entries(day.tools)) {
          if (!Array.isArray(tArr) || !tArr.length) continue;
          packedTools[internTool(tName)] = tArr;
        }
        if (Object.keys(packedTools).length) pd.tl = packedTools;
      }

      if (Array.isArray(day.retryLoops) && day.retryLoops.length) {
        pd.rl = day.retryLoops.map(lp => [internTool(lp[0]), lp[1], lp[2], lp[3], lp[4]]);
      }

      if (Array.isArray(day.contextMix)) {
        const cmArr = [
          day.contextMix[0] || 0,
          day.contextMix[1] || 0,
          day.contextMix[2] || 0,
          day.contextMix[3] || 0,
          day.contextMix[4] || 0,
          day.contextMix[5] || 0,
        ];
        while (cmArr.length > 0 && cmArr[cmArr.length - 1] === 0) cmArr.pop();
        if (cmArr.length > 0) pd.cm = cmArr;
      }

      packedDays[dateStr] = pd;
    }

    const pe = {
      id: entry.id,
      src: entry.source === 'cli' ? 1 : 0,
      st: packStamp(entry.stamp),
      lm: entry.lastModifiedMs || 0,
      d: packedDays,
    };
    if (entry.fileName && entry.fileName !== `${entry.id}.db`) pe.fn = entry.fileName;
    if (entry.parentId) pe.p = entry.parentId;
    if (entry.isSubagent) pe.sub = 1;
    if (entry.isFork) pe.fk = 1;
    if (entry.agentName) pe.ag = entry.agentName;
    if (entry.roleSig) {
      if (entry.roleSig === '||0') pe.rs = 1;
      else if (entry.roleSig === `${entry.parentId || ''}|${entry.agentName || ''}|1`) pe.rs = 2;
      else pe.rs = entry.roleSig;
    }
    if (entry.summarySig) pe.ss = entry.summarySig;
    if (entry.notFullyIdle) pe.ni = 1;
    if (typeof entry.lastGenIdx === 'number' && typeof entry.lastGenHash === 'string') {
      pe.lg = entry.lastGenIdx;
      pe.lgh = entry.lastGenHash;
      if (entry.cpCount) pe.cpc = entry.cpCount;
      if (typeof entry.lastCpStepIdx === 'number' && entry.lastCpStepIdx >= 0) {
        pe.lcp = entry.lastCpStepIdx;
      }
      if (entry.lastCpSig) pe.lcps = entry.lastCpSig;
      if (entry.toolStepCount) pe.tc = entry.toolStepCount;
      if (typeof entry.lastToolStepIdx === 'number' && entry.lastToolStepIdx >= 0) {
        pe.lt = entry.lastToolStepIdx;
      }
      if (entry.lastToolSig) pe.lts = entry.lastToolSig;
    }
    packedEntries.push(pe);
  }

  return {
    version: CACHE_VERSION,
    tzKey: cache.tzKey,
    sources: cache.sources || {},
    modelTable,
    toolTable,
    entries: packedEntries,
  };
}

function unpackCacheV4(parsed) {
  if (
    !parsed ||
    parsed.version !== CACHE_VERSION ||
    typeof parsed.tzKey !== 'string' ||
    !Array.isArray(parsed.modelTable) ||
    !Array.isArray(parsed.toolTable) ||
    !Array.isArray(parsed.entries)
  ) {
    return null;
  }

  const modelTable = parsed.modelTable;
  const toolTable = parsed.toolTable;
  const entries = {};
  for (let i = 0; i < parsed.entries.length; i++) {
    const pe = parsed.entries[i];
    if (!pe || typeof pe !== 'object' || typeof pe.id !== 'string') continue;
    const stamp = unpackStamp(pe.st);
    if (!stamp) continue;
    const source = pe.src === 1 ? 'cli' : 'desktop';
    const fileName = pe.fn || `${pe.id}.db`;
    const key = `${source}:${fileName}`;
    const days = {};
    for (const [dateStr, pd] of Object.entries(pe.d || {})) {
      if (!pd || typeof pd !== 'object') continue;
      const models = {};
      let reqs = 0;
      let uncached = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let output = 0;
      let thinking = 0;
      let ttftSum = 0;
      let ttftN = 0;
      let tpsSum = 0;
      let tpsN = 0;
      let subagentTokens = 0;

      if (pd.m && typeof pd.m === 'object') {
        for (const [pmKey, arr] of Object.entries(pd.m)) {
          if (!Array.isArray(arr)) continue;
          const sep = pmKey.indexOf('|');
          const rolePart = sep >= 0 ? pmKey.slice(0, sep) : '0';
          const mIdx = Number(sep >= 0 ? pmKey.slice(sep + 1) : pmKey);
          const modelName = modelTable[mIdx] || 'Unknown Model';

          const calls = arr[0] || 0;
          const u = arr[1] || 0;
          const cr = arr[2] || 0;
          const o = arr[3] || 0;
          const ts = arr[4] || 0;
          const tn = arr[5] || 0;
          const ps = arr[6] || 0;
          const pn = arr[7] || 0;
          const th = arr[8] || 0;
          const cw = arr[9] || 0;
          const rt = arr[10] || 0;
          const tc = arr[11] || 0;
          const ot = arr[12] || 0;

          // Restore in-memory order: [calls, uncached, cacheRead, cacheWrite, output, thinking, ttftSum, ttftN, tpsSum, tpsN, retries, thinkingCalls, overthinkSteps]
          models[`${rolePart}|${modelName}`] = [calls, u, cr, cw, o, th, ts, tn, ps, pn, rt, tc, ot];
          reqs += calls;
          uncached += u;
          cacheRead += cr;
          cacheWrite += cw;
          output += o;
          thinking += th;
          ttftSum += ts;
          ttftN += tn;
          tpsSum += ps;
          tpsN += pn;
          if (rolePart === '1') {
            subagentTokens += u + cr + cw + o;
          }
        }
      }

      const hasMr = Array.isArray(pd.mr) && pd.mr.length === 5;
      const missReasons = hasMr ? pd.mr : ZERO_MISS_REASONS;
      const coldMisses = hasMr
        ? (missReasons[0] || 0) + (missReasons[1] || 0) + (missReasons[2] || 0) + (missReasons[3] || 0) + (missReasons[4] || 0)
        : 0;

      const toolsIdx = pd.tl && typeof pd.tl === 'object' ? pd.tl : null;

      let retryLoops = EMPTY_ARR;
      if (Array.isArray(pd.rl) && pd.rl.length) {
        retryLoops = pd.rl.map(lp => [
          toolTable[Number(lp[0])] || `tool_${lp[0]}`,
          lp[1] || 0,
          lp[2] || 0,
          lp[3] || 0,
          lp[4] || 0,
        ]);
      }

      const contextMix = Array.isArray(pd.cm) && pd.cm.length
        ? [pd.cm[0] || 0, pd.cm[1] || 0, pd.cm[2] || 0, pd.cm[3] || 0, pd.cm[4] || 0, pd.cm[5] || 0]
        : ZERO_CONTEXT_MIX;

      days[dateStr] = {
        reqs,
        uncached,
        cacheRead,
        cacheWrite,
        output,
        thinking,
        ttftSum,
        ttftN,
        tpsSum: tpsN ? round1(tpsSum) : 0,
        tpsN,
        coldMisses,
        missReasons,
        subagentTokens,
        modelWaitMs: pd.mw || 0,
        toolExecMs: pd.te || 0,
        hours: pd.h && typeof pd.h === 'object' ? pd.h : EMPTY_OBJ,
        models,
        tools: EMPTY_OBJ,
        toolsIdx,
        retryLoops,
        contextMix,
      };
    }

    const parentId = pe.p || null;
    const agentName = pe.ag || '';
    let roleSig = '';
    if (pe.rs === 1) roleSig = '||0';
    else if (pe.rs === 2) roleSig = `${parentId || ''}|${agentName}|1`;
    else if (typeof pe.rs === 'string') roleSig = pe.rs;

    const hasFastMeta = typeof pe.lg === 'number' && typeof pe.lgh === 'string';
    entries[key] = {
      fileName,
      stamp,
      roleSig,
      summarySig: pe.ss || '',
      notFullyIdle: Boolean(pe.ni),
      id: pe.id,
      source,
      parentId,
      isSubagent: Boolean(pe.sub),
      isFork: Boolean(pe.fk),
      agentName,
      lastModifiedMs: pe.lm || 0,
      lastGenIdx: hasFastMeta ? pe.lg : undefined,
      lastGenHash: hasFastMeta ? pe.lgh : undefined,
      cpCount: hasFastMeta ? (pe.cpc || 0) : 0,
      lastCpStepIdx: hasFastMeta ? (typeof pe.lcp === 'number' ? pe.lcp : -1) : -1,
      lastCpSig: hasFastMeta ? (pe.lcps || '') : '',
      toolStepCount: hasFastMeta ? (pe.tc || 0) : 0,
      lastToolStepIdx: hasFastMeta ? (typeof pe.lt === 'number' ? pe.lt : -1) : -1,
      lastToolSig: hasFastMeta ? (pe.lts || '') : '',
      _toolTable: toolTable,
      days,
    };
  }

  return {
    version: CACHE_VERSION,
    tzKey: parsed.tzKey,
    sources: parsed.sources && typeof parsed.sources === 'object' ? parsed.sources : {},
    entries,
  };
}

function queryDbFastCounters(db) {
  let lastGenIdx = -1;
  let lastGenHash = '';
  try {
    const row = db
      .prepare('SELECT idx AS maxGen, data FROM gen_metadata ORDER BY idx DESC LIMIT 1')
      .get();
    if (row && typeof row.maxGen === 'number') {
      lastGenIdx = row.maxGen;
      lastGenHash = computeGenRowSig(row.data);
    }
  } catch {
    return null;
  }

  let cpCount = 0;
  let lastCpStepIdx = -1;
  let lastCpSig = '';
  try {
    const cpRow = db
      .prepare('SELECT COUNT(*) AS cpCount, MAX(idx) AS maxCp FROM steps WHERE step_type = 23')
      .get();
    cpCount = Number(cpRow?.cpCount) || 0;
    if (cpCount > 0 && typeof cpRow?.maxCp === 'number') {
      lastCpStepIdx = cpRow.maxCp;
      const lastCp = db
        .prepare('SELECT status, metadata, step_payload FROM steps WHERE idx = ?')
        .get(lastCpStepIdx);
      if (!lastCp) return null;
      lastCpSig = computeCheckpointSig(lastCp.status, lastCp.metadata, lastCp.step_payload);
    }
  } catch {
    return null;
  }

  let toolStepCount = 0;
  let lastToolStepIdx = -1;
  let lastToolSig = '';
  try {
    const tRow = db
      .prepare(`SELECT COUNT(*) AS toolCount, MAX(idx) AS maxTool FROM steps WHERE step_type IN (${TOOL_STEP_TYPES_SQL})`)
      .get();
    toolStepCount = Number(tRow?.toolCount) || 0;
    if (toolStepCount > 0 && typeof tRow?.maxTool === 'number') {
      lastToolStepIdx = tRow.maxTool;
      let lastTool;
      try {
        lastTool = db
          .prepare('SELECT status, metadata, CASE WHEN error_details IS NOT NULL AND length(error_details) > 0 THEN 1 ELSE 0 END AS has_err FROM steps WHERE idx = ?')
          .get(lastToolStepIdx);
      } catch (err) {
        if (err && /no such column/i.test(String(err.message))) {
          lastTool = db
            .prepare('SELECT status, metadata, 0 AS has_err FROM steps WHERE idx = ?')
            .get(lastToolStepIdx);
        } else {
          return null;
        }
      }
      if (!lastTool) return null;
      lastToolSig = computeToolStepSig(lastTool.status, lastTool.has_err === 1, lastTool.metadata);
    }
  } catch {
    return null;
  }

  return {
    lastGenIdx,
    lastGenHash,
    cpCount,
    lastCpStepIdx,
    lastCpSig,
    toolStepCount,
    lastToolStepIdx,
    lastToolSig,
  };
}

function scanSingleDbFile(
  filePath,
  fileName,
  source,
  stamp,
  summaryMeta,
  roleSig,
  summarySig = '',
  notFullyIdle = false,
  skipMeta = null,
) {
  let db;
  try {
    db = openReadOnlyDb(filePath);
    const fallbackTsMs = Math.max(stamp.mtimeMs, stamp.walMtimeMs || 0);

    // Fast-skip path: when an active DB's stamp changed only due to non-LLM/non-tool steps or WAL frames,
    // verify gen_metadata last-row digest, step_type=23 count/last-row digest, and tool-step count/last-row
    // digest via lightweight index lookups so in-place Varint / intentOnly / trailing tool updates are never missed.
    if (
      skipMeta &&
      typeof skipMeta.lastGenIdx === 'number' &&
      typeof skipMeta.lastGenHash === 'string' &&
      (skipMeta.roleSig ?? '') === roleSig
    ) {
      const counters = queryDbFastCounters(db);
      if (
        counters &&
        counters.lastGenIdx === skipMeta.lastGenIdx &&
        counters.lastGenHash === skipMeta.lastGenHash &&
        counters.cpCount === (skipMeta.cpCount || 0) &&
        counters.lastCpStepIdx === (skipMeta.lastCpStepIdx ?? -1) &&
        counters.lastCpSig === (skipMeta.lastCpSig || '') &&
        counters.toolStepCount === (skipMeta.toolStepCount || 0) &&
        counters.lastToolStepIdx === (skipMeta.lastToolStepIdx ?? -1) &&
        counters.lastToolSig === (skipMeta.lastToolSig || '')
      ) {
        return {
          __fastSkipped: true,
          lastModifiedMs: Math.max(summaryMeta?.lastModifiedMs || 0, fallbackTsMs),
        };
      }
    }

    const fileStem = fileName.endsWith('.db') ? fileName.slice(0, -3) : fileName;
    const parsed = detectConversationRequests(db, {
      fileStem,
      source,
      summaryMeta,
      fallbackTsMs,
    });
    return buildCachedSessionSummary(parsed, fileName, stamp, roleSig, summarySig, notFullyIdle);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function scanItemInline(item) {
  return {
    key: item.key,
    record: scanSingleDbFile(
      item.filePath,
      item.fileName,
      item.source,
      item.stamp,
      item.summaryMeta,
      item.roleSig,
      item.summarySig,
      item.notFullyIdle,
      item.skipMeta ?? null,
    ),
  };
}

async function scanDiscovered(discovered, workerThreshold = WORKER_SCAN_THRESHOLD) {
  if (!discovered.length) return [];
  if (discovered.length < workerThreshold) {
    return discovered.map(scanItemInline);
  }

  const cpuCount = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  const maxWorkers = Math.min(10, Math.max(2, cpuCount - 1));
  const workerCount = Math.min(maxWorkers, Math.max(2, Math.ceil(discovered.length / 8)));

  // Sort descending by total DB+WAL bytes so heavy conversations start first (LPT scheduling).
  const sorted = [...discovered].sort((a, b) => {
    const sizeA = (Number(a.stamp.size) || 0) + (Number(a.stamp.walSize) || 0);
    const sizeB = (Number(b.stamp.size) || 0) + (Number(b.stamp.walSize) || 0);
    return sizeB - sizeA;
  });

  const resultsByKey = new Map();
  const failedItems = [];
  const workers = [];
  let nextIdx = 0;

  const takeNextBatch = () => {
    const remaining = sorted.length - nextIdx;
    if (remaining <= 0) return null;
    const batchSize =
      nextIdx < workerCount * 2
        ? Math.min(2, remaining)
        : Math.max(1, Math.min(24, Math.ceil(remaining / (workerCount * 4))));
    const batch = sorted.slice(nextIdx, nextIdx + batchSize);
    nextIdx += batch.length;
    return batch;
  };

  try {
    await new Promise(resolveAll => {
      let activeWorkers = 0;
      const finishWorker = () => {
        activeWorkers -= 1;
        if (activeWorkers <= 0) resolveAll();
      };

      for (let i = 0; i < workerCount; i++) {
        const firstBatch = takeNextBatch();
        if (!firstBatch) break;

        let worker;
        try {
          worker = new Worker(new URL(import.meta.url), {
            workerData: { __analyticsWorker: true },
            execArgv: ['--disable-warning=ExperimentalWarning'],
          });
        } catch {
          failedItems.push(...firstBatch);
          continue;
        }

        workers.push(worker);
        activeWorkers += 1;
        let currentBatch = firstBatch;
        let settled = false;

        const settle = isFailure => {
          if (settled) return;
          settled = true;
          if (isFailure && currentBatch) {
            failedItems.push(...currentBatch);
            currentBatch = null;
          }
          finishWorker();
        };

        worker.on('message', msg => {
          if (!msg || msg.type !== 'results' || !Array.isArray(msg.results)) return;
          for (const entry of msg.results) {
            resultsByKey.set(entry.key, entry.record);
          }
          currentBatch = null;
          const next = takeNextBatch();
          if (next) {
            currentBatch = next;
            worker.postMessage({ type: 'scan', items: next });
          } else {
            worker.postMessage({ type: 'done' });
            settle(false);
          }
        });

        worker.on('error', () => settle(true));
        worker.on('messageerror', () => settle(true));
        worker.on('exit', code => {
          if (code !== 0 || currentBatch) settle(true);
          else settle(false);
        });

        worker.postMessage({ type: 'scan', items: firstBatch });
      }

      if (activeWorkers === 0) resolveAll();
    });
  } finally {
    await Promise.allSettled(workers.map(w => w.terminate()));
  }

  // Fallback scan on main thread for any items not completed by workers
  while (nextIdx < sorted.length) {
    failedItems.push(sorted[nextIdx++]);
  }
  for (const item of failedItems) {
    if (!resultsByKey.has(item.key)) {
      const scanned = scanItemInline(item);
      resultsByKey.set(scanned.key, scanned.record);
    }
  }

  // Emit in original discovered order for deterministic cache key ordering
  return discovered.map(item => ({
    key: item.key,
    record: resultsByKey.get(item.key) ?? null,
  }));
}

function getRangeCutoffDateStr(range, nowDate) {
  if (range === 'all') return null;
  if (range === 'today') return formatLocalDate(nowDate.getTime());
  const daysMap = { '7d': 7, '14d': 14, '30d': 30, '90d': 90 };
  const n = daysMap[range] ?? 30;
  return formatLocalDate(addLocalDays(nowDate, -(n - 1)).getTime());
}

function enumerateRangeDates(range, nowDate, activeDatesSorted) {
  if (range === 'all') {
    return activeDatesSorted;
  }
  const daysMap = { today: 1, '7d': 7, '14d': 14, '30d': 30, '90d': 90 };
  const n = daysMap[range] ?? 30;
  const dates = [];
  for (let i = n - 1; i >= 0; i--) {
    dates.push(formatLocalDate(addLocalDays(nowDate, -i).getTime()));
  }
  return dates;
}

function computeStreaks(activeDatesSet, nowDate) {
  if (!activeDatesSet.size) return { currentStreak: 0, longestStreak: 0 };
  const sorted = [...activeDatesSet].sort();

  // Compute longest streak across all active dates
  let longest = 1;
  let run = 1;
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(`${sorted[i - 1]}T00:00:00`);
    const cur = new Date(`${sorted[i]}T00:00:00`);
    const diffDays = Math.round((cur.getTime() - prev.getTime()) / 86400000);
    if (diffDays === 1) {
      run++;
      if (run > longest) longest = run;
    } else if (diffDays > 1) {
      run = 1;
    }
  }

  // Current streak: consecutive days ending today or yesterday
  const todayStr = formatLocalDate(nowDate.getTime());
  const yesterdayStr = formatLocalDate(addLocalDays(nowDate, -1).getTime());
  let cursor = activeDatesSet.has(todayStr)
    ? new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate())
    : activeDatesSet.has(yesterdayStr)
      ? addLocalDays(nowDate, -1)
      : null;

  let current = 0;
  while (cursor && activeDatesSet.has(formatLocalDate(cursor.getTime()))) {
    current++;
    cursor = addLocalDays(cursor, -1);
  }

  return { currentStreak: current, longestStreak: longest };
}

function buildCacheTips(kpis, coldMissByReason) {
  const tips = [];
  if (kpis.requests === 0) {
    return ['当前时间窗口内暂无本地会话请求记录，尝试切换更长时间范围或确认 Antigravity 数据目录。'];
  }
  if (kpis.cacheHitRate >= 0.85) {
    tips.push(`整体 Prompt 缓存命中率达到 ${(kpis.cacheHitRate * 100).toFixed(1)}%（${kpis.cacheGrade} 级），已累计节省 ${(kpis.savedTokens / 1e6).toFixed(2)}M 输入 Token。`);
  } else {
    tips.push(`当前 Prompt 缓存命中率为 ${(kpis.cacheHitRate * 100).toFixed(1)}%（${kpis.cacheGrade} 级），仍有明显优化空间。`);
  }

  const orderedReasons = Object.entries(coldMissByReason)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);

  if (orderedReasons.length) {
    const [topReason, topCount] = orderedReasons[0];
    if (topReason === 'ttl-expired') {
      tips.push(`主要冷未命中原因为「缓存超时过期」（${topCount} 次）：连续操作间隔超过 5 分钟会触发 KV 缓存失效，建议将关联改动集中在同一工作批次内完成。`);
    } else if (topReason === 'model-switch') {
      tips.push(`主要冷未命中原因为「会话中切换模型」（${topCount} 次）：不同模型无法复用彼此前缀缓存，建议单任务固定模型或拆分新会话。`);
    } else if (topReason === 'compaction') {
      tips.push(`主要冷未命中原因为「上下文压缩重写」（${topCount} 次）：长会话触发 Checkpoint 压缩后前缀会重置，建议按阶段拆分子任务以控制上下文体积。`);
    } else if (topReason === 'prefix-change') {
      tips.push(`主要冷未命中原因为「前缀变更」（${topCount} 次）：动态变更 MCP 工具集、系统提示或频繁编辑前序指令会破坏前缀匹配，建议保持会话内工具配置稳定。`);
    } else if (topReason === 'cold-start') {
      tips.push(`「新会话冷启动」占冷未命中主因（${topCount} 次）：属于正常建暖成本；若存在大量短会话，可将同类小任务合并到同一上下文会话中复用前缀。`);
    }
  }

  if (kpis.subagentShare >= 0.35) {
    tips.push(`子代理 / Swarm 消耗占总 Token 的 ${(kpis.subagentShare * 100).toFixed(1)}%，建议精简派发给子代理的上下文范围并避免无谓重复读取大文件。`);
  }
  return tips;
}

function formatTokensCompact(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function buildSessionMarkdown(session, subagents, requests) {
  const lines = [
    `# 会话复盘报告：${session.title || session.id}`,
    '',
    `- **会话 ID**: \`${session.id}\``,
    `- **来源**: ${session.source === 'cli' ? 'Antigravity CLI' : 'Antigravity Desktop'}`,
    `- **所属项目**: ${session.project}`,
    `- **最后活跃**: ${new Date(session.lastModifiedMs).toISOString()}`,
    `- **请求次数**: ${session.requests}（子代理数：${session.subagentCount}）`,
    `- **总 Token**: ${formatTokensCompact(session.totalTokens)}（输入 ${formatTokensCompact(session.inputTokens)} / 未命中 ${formatTokensCompact(session.uncachedInput)} / 缓存读 ${formatTokensCompact(session.cacheRead)} / 输出 ${formatTokensCompact(session.outputTokens)} / 思考 ${formatTokensCompact(session.thinkingTokens)}）`,
    `- **缓存命中率**: ${(session.hitRate * 100).toFixed(1)}%（冷未命中 ${session.coldMisses} 次）`,
    `- **性能指标**: 平均首字 ${session.avgTtftMs ?? '-'} ms / 平均吞吐 ${session.avgTps ?? '-'} tok/s`,
    `- **涉及模型**: ${session.models.length ? session.models.join(', ') : '-'}`,
    '',
  ];

  if (subagents.length) {
    lines.push('## 子代理 / Swarm 成员汇总', '');
    lines.push('| 成员 | 请求数 | 总 Token | 缓存命中率 | 输出/思考 | 平均 TPS |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const sub of subagents) {
      lines.push(
        `| ${sub.agentName || sub.title || sub.id.slice(0, 8)} | ${sub.requests} | ${formatTokensCompact(sub.totalTokens)} | ${(sub.hitRate * 100).toFixed(1)}% | ${formatTokensCompact(sub.outputTokens)} / ${formatTokensCompact(sub.thinkingTokens)} | ${sub.avgTps ?? '-'} |`,
      );
    }
    lines.push('');
  }

  lines.push(`## 逐轮请求明细（共 ${requests.length} 条）`, '');
  lines.push('| # | 成员 | 类型 | 模型 | 首字(ms) | TPS | 未命中 | 缓存读 | 输出(思考) | 命中率 | 状态 |');
  lines.push('| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of requests.slice(0, 100)) {
    const status = r.coldMiss ? `冷未命中(${r.missReason})` : (r.retries > 0 ? `重试×${r.retries}` : '正常');
    const memberLabel = r.agentName || (r.kind === 'compaction' ? '后台压缩' : '主智能体');
    lines.push(
      `| ${r.index} | ${memberLabel} | ${r.kind} | ${r.model} | ${r.ttftMs ?? '-'} | ${r.tps ?? '-'} | ${formatTokensCompact(r.uncachedInput)} | ${formatTokensCompact(r.cacheRead)} | ${formatTokensCompact(r.outputTokens)}(${formatTokensCompact(r.thinkingTokens)}) | ${(r.hitRate * 100).toFixed(1)}% | ${status} |`,
    );
  }
  if (requests.length > 100) {
    lines.push('', `> 已省略其余 ${requests.length - 100} 条请求明细。`);
  }
  return lines.join('\n');
}

export function createAnalyticsLedger({
  dataDir = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-usage-hub', 'data'),
  cacheDir = null,
  desktopDir = join(homedir(), '.gemini', 'antigravity'),
  cliDir = join(homedir(), '.gemini', 'antigravity-cli'),
  nowFn = () => Date.now(),
  memoryTtlMs = MEMORY_TTL_MS,
  idleEvictMs = IDLE_EVICT_MS,
  workerThreshold = WORKER_SCAN_THRESHOLD,
} = {}) {
  const effectiveCacheDir = cacheDir || dataDir;
  const cachePath = effectiveCacheDir ? join(effectiveCacheDir, 'analytics-ledger-cache.json') : null;
  const prefsPath = dataDir ? join(dataDir, 'prefs.json') : null;
  let memoryCache = null; // { version, tzKey, sources, entries }
  const summaryCache = new Map(); // source -> { stamp, map }
  let hydratedCache = null; // { scanGen, hydratedAtPerfMs, tzKey, summaryStamps, dirMtimeNsBySource, graph }
  let prefsCache = null; // { stamp, prefs }
  let scanGen = 0;
  let inFlightScan = null; // { forceRefresh: boolean, dirtyCount: number, promise: Promise<...> }
  let diskCacheLoadPromise = null;
  let diskCacheLoadTzKey = null;
  const overviewMemo = new Map(); // `${scanGen}|${tzKey}|${todayStr}|${range}|${source}` -> overview
  const detailCache = new Map(); // `${source}:${id}` -> { stampsSig, detail }
  const memberRequestsCache = new Map(); // `${source}:${fileName}` -> { stamp, metaSig, parsed }
  let flushTail = Promise.resolve();
  let flushScheduled = false;
  let flushDirtySeq = 0;
  let flushedSeq = 0;
  let lastScanMs = 0;
  let activeScans = 0;
  let idleTimer = null;

  const sourceConfigs = [
    { source: 'desktop', baseDir: desktopDir },
    { source: 'cli', baseDir: cliDir },
  ];

  function isLedgerBusy() {
    return activeScans > 0 || Boolean(inFlightScan) || flushedSeq < flushDirtySeq;
  }

  function evictIdleMemory() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    hydratedCache = null;
    overviewMemo.clear();
    detailCache.clear();
    memberRequestsCache.clear();
    summaryCache.clear();
    prefsCache = null;
    // Only drop memoryCache if no disk flush or active scan still needs it;
    // if busy, reschedule idle eviction so memoryCache is never permanently leaked.
    if (!isLedgerBusy()) {
      memoryCache = null;
    } else {
      scheduleIdleEviction();
    }
    scanGen += 1;
  }

  function scheduleIdleEviction() {
    if (!(idleEvictMs > 0)) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (isLedgerBusy()) {
        scheduleIdleEviction();
        return;
      }
      evictIdleMemory();
    }, idleEvictMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function getMemoryStats() {
    return {
      hasMemoryCache: memoryCache !== null,
      hasHydratedCache: hydratedCache !== null,
      overviewMemoSize: overviewMemo.size,
      detailCacheSize: detailCache.size,
      memberRequestsCacheSize: memberRequestsCache.size,
      summaryCacheSize: summaryCache.size,
      hasPrefsCache: prefsCache !== null,
    };
  }

  async function getPrefs() {
    scheduleIdleEviction();
    if (!prefsPath) return { ...DEFAULT_USAGE_PREFS };
    const stamp = statStampSync(prefsPath);
    if (prefsCache && sameOptionalStamp(prefsCache.stamp, stamp)) {
      return { ...prefsCache.prefs };
    }
    if (!stamp) {
      const defaults = { ...DEFAULT_USAGE_PREFS };
      prefsCache = { stamp: null, prefs: defaults };
      return { ...defaults };
    }
    try {
      const raw = await readFile(prefsPath, 'utf8');
      const parsed = JSON.parse(raw);
      const normalized = normalizeUsagePrefs(parsed);
      prefsCache = { stamp, prefs: normalized };
      return { ...normalized };
    } catch {
      const defaults = { ...DEFAULT_USAGE_PREFS };
      prefsCache = { stamp, prefs: defaults };
      return { ...defaults };
    }
  }

  async function savePrefs(patch) {
    scheduleIdleEviction();
    const current = await getPrefs();
    const next = validateUsagePrefsPatch(patch, current);
    if (prefsPath) {
      await writeJsonAtomic(prefsPath, next);
      prefsCache = { stamp: statStampSync(prefsPath), prefs: next };
    } else {
      prefsCache = { stamp: null, prefs: next };
    }
    return { ...next };
  }

  function lruGet(map, key) {
    if (!map.has(key)) return undefined;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
  }

  function lruSet(map, key, value, maxSize) {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxSize) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
  }

  function flushCacheAsync() {
    if (!cachePath) return;
    flushDirtySeq += 1;
    if (flushScheduled) return;
    flushScheduled = true;
    flushTail = flushTail.then(async () => {
      try {
        // Yield one turn so caller responses (e.g., MCP stdout write) flush before synchronous pack+stringify.
        await new Promise(resolve => setImmediate(resolve));
        while (flushedSeq < flushDirtySeq) {
          const targetSeq = flushDirtySeq;
          const snapshot = memoryCache;
          if (snapshot) {
            try {
              const packed = packCacheV4(snapshot);
              await writeJsonAtomic(cachePath, packed);
            } catch {
              // Cache persistence is best-effort; never fail queries or break flush chain.
            }
          }
          flushedSeq = targetSeq;
        }
      } finally {
        flushScheduled = false;
        if (flushedSeq < flushDirtySeq) {
          flushCacheAsync();
        } else {
          scheduleIdleEviction();
        }
      }
    });
  }

  async function flush() {
    while (true) {
      if (inFlightScan) {
        await inFlightScan.promise.catch(() => {});
        continue;
      }
      const pendingFlush = flushTail;
      await pendingFlush;
      if (!inFlightScan && flushTail === pendingFlush && flushedSeq >= flushDirtySeq) {
        break;
      }
    }
  }

  function loadSummariesCached(source, baseDir, precomputedStamp) {
    if (!baseDir) return new Map();
    const stamp = precomputedStamp !== undefined
      ? precomputedStamp
      : statStampSync(join(baseDir, 'conversation_summaries.db'));
    const cached = summaryCache.get(source);
    if (cached && sameOptionalStamp(cached.stamp, stamp)) {
      return cached.map;
    }
    const map = stamp ? loadSummariesFromDir(baseDir) : new Map();
    summaryCache.set(source, { stamp, map });
    return map;
  }

  async function loadDiskCache(tzKey) {
    if (memoryCache && memoryCache.tzKey === tzKey) return memoryCache;
    if (!cachePath) {
      memoryCache = { version: CACHE_VERSION, tzKey, sources: {}, entries: {} };
      return memoryCache;
    }
    if (diskCacheLoadPromise && diskCacheLoadTzKey === tzKey) {
      return diskCacheLoadPromise;
    }
    diskCacheLoadTzKey = tzKey;
    const promise = (async () => {
      try {
        const raw = await readFile(cachePath, 'utf8');
        const parsed = JSON.parse(raw);
        const unpacked = unpackCacheV4(parsed);
        if (unpacked && unpacked.tzKey === tzKey) {
          if (!memoryCache || memoryCache.tzKey !== tzKey) {
            memoryCache = unpacked;
          }
          return memoryCache;
        }
      } catch {
        // Cold start or corrupted cache: rebuild cleanly.
      }
      if (!memoryCache || memoryCache.tzKey !== tzKey) {
        memoryCache = { version: CACHE_VERSION, tzKey, sources: {}, entries: {} };
      }
      return memoryCache;
    })();
    diskCacheLoadPromise = promise;
    try {
      return await promise;
    } finally {
      if (diskCacheLoadPromise === promise) {
        diskCacheLoadPromise = null;
        diskCacheLoadTzKey = null;
      }
    }
  }

  function buildHydratedGraph(entries, summariesBySource) {
    // Attach latest titles / projects strictly per source (prevent Desktop <-> CLI cross-talk)
    const sessions = [];
    for (const entry of Object.values(entries)) {
      const summaryMeta = summariesBySource.get(entry.source)?.get(entry.id) ?? null;
      const title = summaryMeta?.title || (entry.agentName ? `[${entry.agentName}] ${entry.id.slice(0, 8)}` : entry.id.slice(0, 12));
      const project = summaryMeta?.project || '未关联项目';
      const parentId = entry.parentId || (!entry.isFork ? summaryMeta?.parentId || null : null);
      const agentName = entry.agentName || summaryMeta?.agentName || '';
      const lastModifiedMs = Math.max(entry.lastModifiedMs || 0, summaryMeta?.lastModifiedMs || 0);
      sessions.push({
        ...entry,
        title,
        project,
        parentId: parentId && parentId !== entry.id ? parentId : null,
        agentName,
        lastModifiedMs,
      });
    }

    // Inherit project name from root ancestor strictly within the same source
    const bySourceId = new Map();
    for (const s of sessions) {
      const sk = `${s.source}:${s.id}`;
      if (!bySourceId.has(sk)) bySourceId.set(sk, s);
    }
    const resolveRoot = session => {
      if (!session.parentId) return session;
      const firstParent = bySourceId.get(`${session.source}:${session.parentId}`);
      if (!firstParent) return session;
      if (!firstParent.parentId) return firstParent;
      const visited = new Set([session.id, firstParent.id]);
      let cur = firstParent;
      while (cur.parentId) {
        const next = bySourceId.get(`${cur.source}:${cur.parentId}`);
        if (!next || visited.has(next.id)) break;
        visited.add(next.id);
        cur = next;
      }
      return cur;
    };
    for (const s of sessions) {
      if (s.project === '未关联项目' && s.parentId) {
        const root = resolveRoot(s);
        if (root.project && root.project !== '未关联项目') {
          s.project = root.project;
        }
      }
    }

    return { sessions, bySourceId, resolveRoot };
  }

  async function warmUp() {
    scheduleIdleEviction();
    try {
      const tzKey = getLocalTimezoneKey();
      const currentSummaryStamps = {};
      const currentDirMtimeNs = {};
      const summariesBySource = new Map();
      const cachePromise = loadDiskCache(tzKey);
      for (const cfg of sourceConfigs) {
        currentSummaryStamps[cfg.source] = cfg.baseDir
          ? statStampSync(join(cfg.baseDir, 'conversation_summaries.db'))
          : null;
        currentDirMtimeNs[cfg.source] = cfg.baseDir
          ? statDirMtimeNsSync(join(cfg.baseDir, 'conversations'))
          : null;
        summariesBySource.set(
          cfg.source,
          loadSummariesCached(cfg.source, cfg.baseDir, currentSummaryStamps[cfg.source]),
        );
      }
      const cache = await cachePromise;
      const entryCount = Object.keys(cache.entries).length;
      if (
        entryCount > 0 &&
        (!hydratedCache ||
          hydratedCache.tzKey !== tzKey ||
          !sameSummarySnapshots(hydratedCache.summaryStamps, currentSummaryStamps))
      ) {
        scanGen += 1;
        overviewMemo.clear();
        hydratedCache = {
          scanGen,
          // Keep hydratedAtPerfMs = 0 so the first real query still validates hot DB stamps
          // instead of bypassing stamp checks via memoryTtlMs.
          hydratedAtPerfMs: 0,
          tzKey,
          summaryStamps: currentSummaryStamps,
          dirMtimeNsBySource: currentDirMtimeNs,
          graph: buildHydratedGraph(cache.entries, summariesBySource),
        };
      }
      return { loaded: entryCount > 0, entries: entryCount };
    } catch {
      return { loaded: false, entries: 0 };
    }
  }

  function sameSourceSnapshots(prev, curr) {
    for (const cfg of sourceConfigs) {
      if (!sameOptionalStamp(prev.summaryStamps[cfg.source], curr.summaryStamps[cfg.source])) {
        return false;
      }
      if (prev.dirMtimeNsBySource[cfg.source] !== curr.dirMtimeNsBySource[cfg.source]) {
        return false;
      }
    }
    return true;
  }

  function sameSummarySnapshots(prevStamps, currStamps) {
    for (const cfg of sourceConfigs) {
      if (!sameOptionalStamp(prevStamps[cfg.source], currStamps[cfg.source])) {
        return false;
      }
    }
    return true;
  }

  function buildSkipMeta(existing, forceRefresh) {
    if (
      forceRefresh ||
      !existing ||
      typeof existing.lastGenIdx !== 'number' ||
      typeof existing.lastGenHash !== 'string'
    ) {
      return null;
    }
    return {
      roleSig: existing.roleSig ?? '',
      lastGenIdx: existing.lastGenIdx,
      lastGenHash: existing.lastGenHash,
      cpCount: existing.cpCount || 0,
      lastCpStepIdx: typeof existing.lastCpStepIdx === 'number' ? existing.lastCpStepIdx : -1,
      lastCpSig: existing.lastCpSig || '',
      toolStepCount: existing.toolStepCount || 0,
      lastToolStepIdx: typeof existing.lastToolStepIdx === 'number' ? existing.lastToolStepIdx : -1,
      lastToolSig: existing.lastToolSig || '',
    };
  }

  function hydrateStaleNow({ tzKey, cache, summariesBySource, currentSummaryStamps, currentDirMtimeNs, t0, dirtyCount }) {
    let graph;
    let curGen;
    if (
      hydratedCache &&
      hydratedCache.tzKey === tzKey &&
      sameSummarySnapshots(hydratedCache.summaryStamps, currentSummaryStamps)
    ) {
      graph = hydratedCache.graph;
      curGen = hydratedCache.scanGen;
    } else {
      scanGen += 1;
      overviewMemo.clear();
      graph = buildHydratedGraph(cache.entries, summariesBySource);
      curGen = scanGen;
      hydratedCache = {
        scanGen: curGen,
        hydratedAtPerfMs: 0,
        tzKey,
        summaryStamps: currentSummaryStamps,
        dirMtimeNsBySource: currentDirMtimeNs,
        graph,
      };
    }
    return {
      ...graph,
      scanMs: Math.max(0, Math.round(performance.now() - t0)),
      scanGen: curGen,
      tzKey,
      stale: true,
      dirtyCount,
    };
  }

  async function finishScanAndHydrate({
    t0,
    tzKey,
    cache,
    summariesBySource,
    currentSummaryStamps,
    currentDirMtimeNs,
    discovered,
    seenKeys,
    pendingSourceUpdates,
    pendingSourceDeletes,
    metaUpdates,
    dirty: initialDirty,
    forceRefresh,
    deferStart = false,
  }) {
    if (deferStart) {
      // Yield one tick so stale: true response flushes to the client before background scanning runs.
      await new Promise(resolve => setImmediate(resolve));
    }

    let dirty = initialDirty;
    if (forceRefresh) {
      detailCache.clear();
      memberRequestsCache.clear();
    }

    for (const source of pendingSourceDeletes) {
      if (cache.sources[source]) {
        delete cache.sources[source];
        dirty = true;
      }
    }
    for (const [source, sourceMeta] of Object.entries(pendingSourceUpdates)) {
      cache.sources[source] = sourceMeta;
      dirty = true;
    }
    for (let i = 0; i < metaUpdates.length; i++) {
      const upd = metaUpdates[i];
      const existing = cache.entries[upd.key];
      if (existing) {
        existing.summarySig = upd.summarySig;
        existing.notFullyIdle = upd.notFullyIdle;
        dirty = true;
      }
    }

    for (const key of Object.keys(cache.entries)) {
      if (!seenKeys.has(key)) {
        delete cache.entries[key];
        dirty = true;
      }
    }

    if (discovered.length) {
      const scanned = await scanDiscovered(discovered, workerThreshold);
      const hadNullScanBySource = new Set();
      for (let i = 0; i < scanned.length; i++) {
        const { key, record } = scanned[i];
        if (record && record.__fastSkipped) {
          const item = discovered[i];
          const existing = cache.entries[key];
          if (existing) {
            cache.entries[key] = {
              ...existing,
              stamp: item.stamp,
              summarySig: item.summarySig,
              notFullyIdle: Boolean(item.notFullyIdle),
              lastModifiedMs: Math.max(existing.lastModifiedMs || 0, record.lastModifiedMs || 0),
            };
            dirty = true;
          }
        } else if (record) {
          cache.entries[key] = record;
          dirty = true;
        } else {
          hadNullScanBySource.add(discovered[i].source);
        }
      }
      // Refresh conversations/ dirMtimeNs after scanning ONLY when a post-scan readdir confirms
      // that the .db file set/count did NOT change and no DB failed to scan (i.e. only WAL/SHM
      // sidecars bumped directory mtime). Otherwise preserve the pre-scan dirMtimeNs so any
      // concurrently created/deleted .db is picked up immediately on the next query.
      for (const cfg of sourceConfigs) {
        if (!cfg.baseDir || !cache.sources[cfg.source] || hadNullScanBySource.has(cfg.source)) continue;
        const convDir = join(cfg.baseDir, 'conversations');
        const preMtimeNs = currentDirMtimeNs[cfg.source];
        const postMtimeNs = statDirMtimeNsSync(convDir);
        if (!postMtimeNs || postMtimeNs === preMtimeNs) continue;
        try {
          const postFiles = await readdir(convDir);
          let postDbCount = 0;
          let allSeen = true;
          for (let i = 0; i < postFiles.length; i++) {
            const f = postFiles[i];
            if (!f.endsWith('.db')) continue;
            postDbCount += 1;
            if (!seenKeys.has(`${cfg.source}:${f}`)) {
              allSeen = false;
              break;
            }
          }
          if (allSeen && postDbCount === cache.sources[cfg.source].fileCount) {
            currentDirMtimeNs[cfg.source] = postMtimeNs;
            if (cache.sources[cfg.source].dirMtimeNs !== postMtimeNs) {
              cache.sources[cfg.source].dirMtimeNs = postMtimeNs;
              dirty = true;
            }
          }
        } catch {
          // Keep pre-scan dirMtimeNs so next query re-checks cleanly.
        }
      }
    }

    if (dirty) {
      const entryCountsBySource = {};
      for (const entry of Object.values(cache.entries)) {
        entryCountsBySource[entry.source] = (entryCountsBySource[entry.source] || 0) + 1;
      }
      for (const cfg of sourceConfigs) {
        if (cache.sources[cfg.source]) {
          cache.sources[cfg.source].entryCount = entryCountsBySource[cfg.source] || 0;
        }
      }
    }

    // Unconditionally ensure memoryCache points to the completed scan's cache before flushing
    // so an intervening idle eviction during fastFirst/forceRefresh can never drop freshly scanned data.
    memoryCache = cache;

    if (dirty && cachePath) {
      flushCacheAsync();
    }

    lastScanMs = Math.max(0, Math.round(performance.now() - t0));

    // If nothing in cache entries or summaries changed since last hydration, reuse graph & scanGen
    if (
      !dirty &&
      hydratedCache &&
      hydratedCache.tzKey === tzKey &&
      sameSummarySnapshots(hydratedCache.summaryStamps, currentSummaryStamps)
    ) {
      hydratedCache.hydratedAtPerfMs = performance.now();
      hydratedCache.dirMtimeNsBySource = currentDirMtimeNs;
      scheduleIdleEviction();
      return {
        ...hydratedCache.graph,
        scanMs: lastScanMs,
        scanGen: hydratedCache.scanGen,
        tzKey,
        stale: false,
        dirtyCount: 0,
      };
    }

    const graph = buildHydratedGraph(cache.entries, summariesBySource);
    scanGen += 1;
    overviewMemo.clear();
    hydratedCache = {
      scanGen,
      hydratedAtPerfMs: performance.now(),
      tzKey,
      summaryStamps: currentSummaryStamps,
      dirMtimeNsBySource: currentDirMtimeNs,
      graph,
    };

    scheduleIdleEviction();
    return { ...graph, scanMs: lastScanMs, scanGen, tzKey, stale: false, dirtyCount: 0 };
  }

  async function ensureScanned({ forceRefresh = false, fastFirst = false } = {}) {
    const wantForce = Boolean(forceRefresh);
    const wantFastFirst = Boolean(fastFirst) && !wantForce;

    if (inFlightScan) {
      if (wantFastFirst) {
        const tzKey = getLocalTimezoneKey();
        if (hydratedCache && hydratedCache.tzKey === tzKey && hydratedCache.graph.sessions.length > 0) {
          return {
            ...hydratedCache.graph,
            scanMs: 0,
            scanGen: hydratedCache.scanGen,
            tzKey,
            stale: true,
            dirtyCount: inFlightScan.dirtyCount || 1,
          };
        }
        if (memoryCache && memoryCache.tzKey === tzKey && Object.keys(memoryCache.entries).length > 0) {
          const t0 = performance.now();
          const currentSummaryStamps = {};
          const currentDirMtimeNs = {};
          const summariesBySource = new Map();
          for (const cfg of sourceConfigs) {
            currentSummaryStamps[cfg.source] = cfg.baseDir
              ? statStampSync(join(cfg.baseDir, 'conversation_summaries.db'))
              : null;
            currentDirMtimeNs[cfg.source] = cfg.baseDir
              ? statDirMtimeNsSync(join(cfg.baseDir, 'conversations'))
              : null;
            summariesBySource.set(
              cfg.source,
              loadSummariesCached(cfg.source, cfg.baseDir, currentSummaryStamps[cfg.source]),
            );
          }
          return hydrateStaleNow({
            tzKey,
            cache: memoryCache,
            summariesBySource,
            currentSummaryStamps,
            currentDirMtimeNs,
            t0,
            dirtyCount: inFlightScan.dirtyCount || 1,
          });
        }
      }
      if (!wantForce || inFlightScan.forceRefresh) {
        return inFlightScan.promise;
      }
      await inFlightScan.promise.catch(() => {});
    }

    if (wantFastFirst) {
      return runEnsureScanned({ forceRefresh: false, fastFirst: true });
    }

    const promise = runEnsureScanned({ forceRefresh: wantForce, fastFirst: false });
    const token = { forceRefresh: wantForce, dirtyCount: 0, promise };
    inFlightScan = token;
    try {
      return await promise;
    } finally {
      if (inFlightScan === token) inFlightScan = null;
    }
  }

  async function runEnsureScanned({ forceRefresh = false, fastFirst = false } = {}) {
    activeScans += 1;
    try {
      return await runEnsureScannedInner({ forceRefresh, fastFirst });
    } finally {
      activeScans = Math.max(0, activeScans - 1);
    }
  }

  async function runEnsureScannedInner({ forceRefresh = false, fastFirst = false } = {}) {
    const t0 = performance.now();
    const tzKey = getLocalTimezoneKey();

    // Fast path: check only summaries.db stamps + conversations/ dir mtimeNs (at most 6 statSync calls)
    const currentSummaryStamps = {};
    const currentDirMtimeNs = {};
    for (const cfg of sourceConfigs) {
      currentSummaryStamps[cfg.source] = cfg.baseDir
        ? statStampSync(join(cfg.baseDir, 'conversation_summaries.db'))
        : null;
      currentDirMtimeNs[cfg.source] = cfg.baseDir
        ? statDirMtimeNsSync(join(cfg.baseDir, 'conversations'))
        : null;
    }

    if (
      !forceRefresh &&
      memoryTtlMs > 0 &&
      hydratedCache &&
      hydratedCache.tzKey === tzKey &&
      hydratedCache.hydratedAtPerfMs > 0 &&
      (t0 - hydratedCache.hydratedAtPerfMs) < memoryTtlMs &&
      sameSourceSnapshots(hydratedCache, {
        summaryStamps: currentSummaryStamps,
        dirMtimeNsBySource: currentDirMtimeNs,
      })
    ) {
      return {
        ...hydratedCache.graph,
        scanMs: 0,
        scanGen: hydratedCache.scanGen,
        tzKey,
        stale: false,
        dirtyCount: 0,
      };
    }

    const cachePromise = forceRefresh
      ? Promise.resolve({ version: CACHE_VERSION, tzKey, sources: {}, entries: {} })
      : loadDiskCache(tzKey);

    const summariesBySource = new Map();
    for (const cfg of sourceConfigs) {
      summariesBySource.set(
        cfg.source,
        loadSummariesCached(cfg.source, cfg.baseDir, currentSummaryStamps[cfg.source]),
      );
    }

    const cache = await cachePromise;
    if (!cache.sources || typeof cache.sources !== 'object') cache.sources = {};

    const realNowMs = Date.now();
    const logicalNowMs = nowFn();
    const hotRealCutoff = realNowMs - HOT_WINDOW_MS;
    const hotLogicalCutoff = logicalNowMs - HOT_WINDOW_MS;

    // Group cached entries by source once so dirMtimeNs-unchanged sources can skip readdir completely
    const cachedBySource = new Map();
    let existingEntryCount = 0;
    for (const [key, entry] of Object.entries(cache.entries)) {
      existingEntryCount += 1;
      let list = cachedBySource.get(entry.source);
      if (!list) {
        list = [];
        cachedBySource.set(entry.source, list);
      }
      list.push([key, entry]);
    }

    const discovered = [];
    const seenKeys = new Set();
    const pendingSourceUpdates = {};
    const pendingSourceDeletes = [];
    const metaUpdates = [];
    const dirty = forceRefresh;
    let dirtyBytes = 0;

    for (const cfg of sourceConfigs) {
      if (!cfg.baseDir) continue;
      const convDir = join(cfg.baseDir, 'conversations');
      const dirMtimeNs = currentDirMtimeNs[cfg.source];
      if (!dirMtimeNs) {
        if (cache.sources[cfg.source]) {
          pendingSourceDeletes.push(cfg.source);
        }
        continue;
      }

      const prevSource = cache.sources[cfg.source];
      const cachedList = cachedBySource.get(cfg.source) || [];
      const expectedCachedCount =
        typeof prevSource?.entryCount === 'number' ? prevSource.entryCount : prevSource?.fileCount;
      const sourceSummaries = summariesBySource.get(cfg.source);
      let canFastSkipReaddir =
        !forceRefresh &&
        Boolean(prevSource) &&
        prevSource.dirMtimeNs === dirMtimeNs &&
        expectedCachedCount === cachedList.length &&
        typeof prevSource.lastFullSweepMs === 'number' &&
        realNowMs - prevSource.lastFullSweepMs < FULL_SWEEP_INTERVAL_MS;

      // Guard against missed new sessions recorded in conversation_summaries.db when dirMtimeNs matched.
      if (canFastSkipReaddir && sourceSummaries && sourceSummaries.size > 0) {
        for (const [convId, meta] of sourceSummaries) {
          const expectedKey = `${cfg.source}:${convId}.db`;
          if (cache.entries[expectedKey]) continue;
          const lm = meta.lastModifiedMs || 0;
          if (!lm || meta.notFullyIdle || lm >= hotRealCutoff || lm >= hotLogicalCutoff) {
            if (statSync(join(convDir, `${convId}.db`), { throwIfNoEntry: false })) {
              canFastSkipReaddir = false;
              break;
            }
          }
        }
      }

      if (canFastSkipReaddir) {
        for (let i = 0; i < cachedList.length; i++) {
          const [key, existing] = cachedList[i];
          const fileName = existing.fileName;
          const stem = fileName.endsWith('.db') ? fileName.slice(0, -3) : fileName;
          const summaryMeta = sourceSummaries?.get(stem) ?? null;
          const roleSig = computeRoleSig(summaryMeta);
          const summarySig = computeSummarySig(summaryMeta);
          const notFullyIdle = Boolean(summaryMeta?.notFullyIdle);

          const hasNonEmptyWal = Boolean(existing.stamp.walSize && existing.stamp.walSize !== '0');
          const fileMtimeMs = Math.max(
            existing.stamp.mtimeMs || 0,
            hasNonEmptyWal ? (existing.stamp.walMtimeMs || 0) : 0,
          );
          const summaryLastModMs = summaryMeta?.lastModifiedMs || 0;
          const isHot =
            (existing.roleSig ?? '') !== roleSig ||
            (existing.summarySig ?? '') !== summarySig ||
            notFullyIdle ||
            Boolean(existing.notFullyIdle) ||
            fileMtimeMs >= hotRealCutoff ||
            summaryLastModMs >= hotLogicalCutoff ||
            (!summaryMeta && (existing.lastModifiedMs || 0) >= hotLogicalCutoff);
          if (!isHot) {
            seenKeys.add(key);
            continue;
          }

          const filePath = join(convDir, fileName);
          const stamp = statStampSync(filePath);
          if (!stamp) continue;
          seenKeys.add(key);

          if (sameStamp(existing.stamp, stamp) && (existing.roleSig ?? '') === roleSig) {
            if ((existing.summarySig ?? '') !== summarySig || Boolean(existing.notFullyIdle) !== notFullyIdle) {
              metaUpdates.push({ key, summarySig, notFullyIdle });
            }
            continue;
          }
          dirtyBytes += (Number(stamp.size) || 0) + (Number(stamp.walSize) || 0);
          discovered.push({
            key,
            source: cfg.source,
            fileName,
            filePath,
            stamp,
            summaryMeta,
            roleSig,
            summarySig,
            notFullyIdle,
            skipMeta: buildSkipMeta(existing, false),
          });
        }
        continue;
      }

      let files;
      try {
        files = await readdir(convDir);
      } catch {
        continue;
      }

      const dbFiles = [];
      for (let i = 0; i < files.length; i++) {
        if (files[i].endsWith('.db')) dbFiles.push(files[i]);
      }

      for (let i = 0; i < dbFiles.length; i++) {
        const fileName = dbFiles[i];
        const key = `${cfg.source}:${fileName}`;
        const filePath = join(convDir, fileName);
        const stamp = statStampSync(filePath);
        if (!stamp) continue;
        seenKeys.add(key);
        const stem = fileName.slice(0, -3);
        const summaryMeta = sourceSummaries?.get(stem) ?? null;
        const roleSig = computeRoleSig(summaryMeta);
        const summarySig = computeSummarySig(summaryMeta);
        const notFullyIdle = Boolean(summaryMeta?.notFullyIdle);
        const existing = cache.entries[key];

        if (!forceRefresh && existing && sameStamp(existing.stamp, stamp) && (existing.roleSig ?? '') === roleSig) {
          if ((existing.summarySig ?? '') !== summarySig || Boolean(existing.notFullyIdle) !== notFullyIdle) {
            metaUpdates.push({ key, summarySig, notFullyIdle });
          }
          continue;
        }
        dirtyBytes += (Number(stamp.size) || 0) + (Number(stamp.walSize) || 0);
        discovered.push({
          key,
          source: cfg.source,
          fileName,
          filePath,
          stamp,
          summaryMeta,
          roleSig,
          summarySig,
          notFullyIdle,
          skipMeta: buildSkipMeta(existing, forceRefresh),
        });
      }

      pendingSourceUpdates[cfg.source] = {
        dirMtimeNs,
        fileCount: dbFiles.length,
        lastFullSweepMs: realNowMs,
      };
    }

    const scanPlan = {
      t0,
      tzKey,
      cache,
      summariesBySource,
      currentSummaryStamps,
      currentDirMtimeNs,
      discovered,
      seenKeys,
      pendingSourceUpdates,
      pendingSourceDeletes,
      metaUpdates,
      dirty,
      forceRefresh,
    };

    const shouldStaleReturn =
      fastFirst &&
      !forceRefresh &&
      existingEntryCount > 0 &&
      (discovered.length > FAST_FIRST_DIRTY_COUNT_THRESHOLD ||
        dirtyBytes > FAST_FIRST_DIRTY_BYTES_THRESHOLD);

    if (shouldStaleReturn) {
      if (!inFlightScan) {
        const bgPromise = finishScanAndHydrate({ ...scanPlan, deferStart: true });
        const token = { forceRefresh: false, dirtyCount: discovered.length, promise: bgPromise };
        inFlightScan = token;
        bgPromise
          .catch(() => {})
          .finally(() => {
            if (inFlightScan === token) inFlightScan = null;
          });
      }
      return hydrateStaleNow({
        tzKey,
        cache,
        summariesBySource,
        currentSummaryStamps,
        currentDirMtimeNs,
        t0,
        dirtyCount: discovered.length,
      });
    }

    if (fastFirst) {
      if (inFlightScan) {
        return inFlightScan.promise;
      }
      const promise = finishScanAndHydrate({ ...scanPlan, deferStart: false });
      const token = { forceRefresh: false, dirtyCount: discovered.length, promise };
      inFlightScan = token;
      try {
        return await promise;
      } finally {
        if (inFlightScan === token) inFlightScan = null;
      }
    }

    return finishScanAndHydrate({ ...scanPlan, deferStart: false });
  }

  function filterBySource(sessions, source) {
    if (source === 'all') return sessions;
    return sessions.filter(s => s.source === source);
  }

  function computeBudgetInsights(filteredSessions, nowMs) {
    const nowDate = new Date(nowMs);
    const todayStr = formatLocalDate(nowMs);
    const todayStartMs = localStartOfDayMs(nowDate);
    const yesterdayDate = addLocalDays(nowDate, -1);
    const yesterdayStr = formatLocalDate(yesterdayDate.getTime());
    const yesterdayStartMs = localStartOfDayMs(yesterdayDate);
    const fiveHourStartMs = nowMs - FIVE_HOURS_MS;

    let todayTokens = 0;
    let todayCostUsd = 0;
    let fiveHourTokens = 0;
    let fiveHourCostUsd = 0;

    const addHoursInWindow = (day, dayStartMs) => {
      const hours = day?.hours;
      if (!hours) return;
      for (const hKey in hours) {
        const h = Number(hKey);
        if (!(h >= 0 && h < 24)) continue;
        const hStart = dayStartMs + h * 3600_000;
        const hEnd = hStart + 3600_000;
        if (hEnd <= fiveHourStartMs || hStart > nowMs) continue;
        const hVals = hours[hKey];
        if (!Array.isArray(hVals)) continue;
        const frac = hStart >= fiveHourStartMs
          ? 1
          : Math.max(0, Math.min(1, (Math.min(hEnd, nowMs) - fiveHourStartMs) / 3600_000));
        fiveHourTokens += (hVals[1] || 0) * frac;
        fiveHourCostUsd += (hVals[2] || 0) * frac;
      }
    };

    for (let i = 0; i < filteredSessions.length; i++) {
      const session = filteredSessions[i];
      const days = session.days;
      if (!days) continue;

      const todayDay = days[todayStr];
      if (todayDay) {
        const dayInput = todayDay.uncached + todayDay.cacheRead + todayDay.cacheWrite;
        todayTokens += dayInput + todayDay.output;
        const dayModels = todayDay.models;
        if (dayModels) {
          for (const mKey in dayModels) {
            const mVals = dayModels[mKey];
            const sep = mKey.indexOf('|');
            const modelName = sep >= 0 ? mKey.slice(sep + 1) : mKey;
            const c = estimateModelCost(modelName, {
              uncachedInput: mVals[1] || 0,
              cacheRead: mVals[2] || 0,
              cacheWrite: mVals[3] || 0,
              outputTokens: mVals[4] || 0,
            });
            todayCostUsd += c.costUsd;
          }
        }
      }

      if (session.lastModifiedMs > 0 && session.lastModifiedMs < fiveHourStartMs) continue;
      if (todayDay) addHoursInWindow(todayDay, todayStartMs);
      const yestDay = days[yesterdayStr];
      if (yestDay) addHoursInWindow(yestDay, yesterdayStartMs);
    }

    return {
      todayTokens: Math.round(todayTokens),
      todayCostUsd: round4(todayCostUsd),
      fiveHourTokens: Math.round(fiveHourTokens),
      fiveHourCostUsd: round4(fiveHourCostUsd),
    };
  }

  function summarizeSessionInRange(session, cutoffDateStr) {
    let requests = 0;
    let uncachedInput = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let ttftSum = 0;
    let ttftN = 0;
    let tpsSum = 0;
    let tpsN = 0;
    let coldMisses = 0;
    let costUsd = 0;
    let costWithoutCacheUsd = 0;
    const modelsSet = new Set();

    const days = session.days;
    if (days) {
      for (const dateStr in days) {
        if (cutoffDateStr && dateStr < cutoffDateStr) continue;
        const day = days[dateStr];
        requests += day.reqs;
        uncachedInput += day.uncached;
        cacheRead += day.cacheRead;
        cacheWrite += day.cacheWrite;
        outputTokens += day.output;
        thinkingTokens += day.thinking;
        ttftSum += day.ttftSum;
        ttftN += day.ttftN;
        tpsSum += day.tpsSum;
        tpsN += day.tpsN;
        coldMisses += day.coldMisses;
        const dayModels = day.models;
        if (dayModels) {
          for (const mKey in dayModels) {
            const mVals = dayModels[mKey];
            const sep = mKey.indexOf('|');
            const modelName = sep >= 0 ? mKey.slice(sep + 1) : mKey;
            modelsSet.add(modelName);
            const c = estimateModelCost(modelName, {
              uncachedInput: mVals[1] || 0,
              cacheRead: mVals[2] || 0,
              cacheWrite: mVals[3] || 0,
              outputTokens: mVals[4] || 0,
            });
            costUsd += c.costUsd;
            costWithoutCacheUsd += c.costWithoutCacheUsd;
          }
        }
      }
    }

    const inputTokens = uncachedInput + cacheRead + cacheWrite;
    const totalTokens = inputTokens + outputTokens;
    const hitRate = inputTokens > 0 ? round4(cacheRead / inputTokens) : 0;

    return {
      requests,
      inputTokens,
      totalTokens,
      uncachedInput,
      cacheRead,
      cacheWrite,
      outputTokens,
      thinkingTokens,
      hitRate,
      coldMisses,
      ttftSum,
      ttftN,
      tpsSum,
      tpsN,
      costUsd,
      costWithoutCacheUsd,
      avgTtftMs: ttftN > 0 ? Math.round(ttftSum / ttftN) : null,
      avgTps: tpsN > 0 ? round1(tpsSum / tpsN) : null,
      models: [...modelsSet],
    };
  }

  async function getOverview({ range = '30d', source = 'all', forceRefresh = false, fastFirst = false } = {}) {
    scheduleIdleEviction();
    const safeRange = VALID_RANGES.has(range) ? range : '30d';
    const safeSource = VALID_SOURCES.has(source) ? source : 'all';
    const [{
      sessions: allSessions,
      scanMs,
      scanGen: curGen,
      tzKey,
      stale = false,
      dirtyCount = 0,
    }, prefs] = await Promise.all([
      ensureScanned({
        forceRefresh: Boolean(forceRefresh),
        fastFirst: Boolean(fastFirst),
      }),
      getPrefs(),
    ]);
    const nowMs = nowFn();
    const nowDate = new Date(nowMs);
    const todayStr = formatLocalDate(nowMs);
    const filteredSessions = filterBySource(allSessions, safeSource);
    const budget = computeBudgetInsights(filteredSessions, nowMs);

    const memoKey = `${curGen}|${tzKey}|${todayStr}|${safeRange}|${safeSource}`;
    const memoized = overviewMemo.get(memoKey);
    if (memoized) {
      scheduleIdleEviction();
      return {
        ...memoized,
        generatedAt: nowMs,
        scanMs,
        stale: Boolean(stale),
        dirtyCount: stale ? dirtyCount : 0,
        prefs,
        insights: {
          ...memoized.insights,
          budget,
        },
      };
    }

    const cutoffDateStr = getRangeCutoffDateStr(safeRange, nowDate);

    // 1. Heatmap (always 364 local days / 52 weeks for selected source) + all-time active dates for streaks
    const heatmapStartStr = formatLocalDate(addLocalDays(nowDate, -(HEATMAP_DAYS - 1)).getTime());
    const heatmapByDate = new Map();
    const allActiveDates = new Set();

    // 2. Range-scoped accumulators
    let totalSessionsActive = 0;
    let totalRequests = 0;
    let totalUncached = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let totalSubagentTokens = 0;
    let totalTtftSum = 0;
    let totalTtftN = 0;
    let totalTpsSum = 0;
    let totalTpsN = 0;
    let totalColdMisses = 0;
    let totalCostUsd = 0;
    let totalCostWithoutCacheUsd = 0;
    let totalModelWaitMs = 0;
    let totalToolExecMs = 0;
    let totalOverthinkSteps = 0;
    let totalRetryLoopCount = 0;
    let totalRetryWastedSteps = 0;
    let totalRetryWastedTokensEst = 0;
    const coldMissReasonsAcc = [0, 0, 0, 0, 0];
    // [toolOutputs, userMessages, systemAndTools, compactionSummaries, subagentNotices, replyFallback]
    const contextMixAcc = [0, 0, 0, 0, 0, 0];

    const dailyMap = new Map();
    const hourlyBuckets = Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, totalTokens: 0 }));
    const modelMap = new Map();
    const thinkingModelMap = new Map();
    const toolMap = new Map();
    const retrySessionList = [];
    const projectMap = new Map();
    const worstCandidates = [];

    const addToolEntry = (toolName, arr) => {
      const calls = arr[0] || 0;
      const totalMs = arr[1] || 0;
      const errors = arr[2] || 0;
      const maxMs = calls === 1 ? totalMs : (arr[3] || 0);
      let tAgg = toolMap.get(toolName);
      if (!tAgg) {
        tAgg = {
          tool: toolName,
          calls: 0,
          totalMs: 0,
          errors: 0,
          maxMs: 0,
          buckets: new Uint32Array(TOOL_HIST_EDGES.length + 1),
        };
        toolMap.set(toolName, tAgg);
      }
      tAgg.calls += calls;
      tAgg.totalMs += totalMs;
      tAgg.errors += errors;
      if (maxMs > tAgg.maxMs) tAgg.maxMs = maxMs;
      if (calls === 1) {
        tAgg.buckets[toolDurationBucket(totalMs)] += 1;
      } else {
        for (let bi = 4; bi + 1 < arr.length; bi += 2) {
          const bIdx = arr[bi];
          const cnt = arr[bi + 1];
          if (bIdx >= 0 && bIdx < tAgg.buckets.length && cnt > 0) {
            tAgg.buckets[bIdx] += cnt;
          }
        }
      }
    };

    for (const session of filteredSessions) {
      let sessionHadRangeActivity = false;
      let sReqs = 0;
      let sUncached = 0;
      let sCacheRead = 0;
      let sCacheWrite = 0;
      let sOutput = 0;
      let sColdMisses = 0;
      let sCostUsd = 0;
      let sLoopCount = 0;
      let sWastedSteps = 0;
      let sWastedTokensEst = 0;
      let sMaxStreak = 0;
      let sTopLoopTool = '';
      let sTopLoopToolWasted = 0;
      const sLoopToolWasted = new Map();
      const sModelsSeen = new Set();

      const days = session.days;
      if (!days) continue;
      for (const dateStr in days) {
        const day = days[dateStr];
        const dayInput = day.uncached + day.cacheRead + day.cacheWrite;
        const dayTotal = dayInput + day.output;

        if (day.reqs > 0 || dayTotal > 0) {
          allActiveDates.add(dateStr);
          if (dateStr >= heatmapStartStr) {
            let hm = heatmapByDate.get(dateStr);
            if (!hm) {
              hm = { totalTokens: 0, requests: 0 };
              heatmapByDate.set(dateStr, hm);
            }
            hm.totalTokens += dayTotal;
            hm.requests += day.reqs;
          }
        }

        if (cutoffDateStr && dateStr < cutoffDateStr) continue;

        // Insights timing / tools / retryLoops / contextMix apply to every day in range
        if (day.modelWaitMs) totalModelWaitMs += day.modelWaitMs;
        if (day.toolExecMs) totalToolExecMs += day.toolExecMs;

        if (day.toolsIdx && session._toolTable) {
          const tt = session._toolTable;
          for (const tIdxStr in day.toolsIdx) {
            const arr = day.toolsIdx[tIdxStr];
            if (!Array.isArray(arr) || !arr.length) continue;
            const toolName = tt[Number(tIdxStr)] || `tool_${tIdxStr}`;
            addToolEntry(toolName, arr);
          }
        } else if (day.tools) {
          for (const toolName in day.tools) {
            const arr = day.tools[toolName];
            if (!Array.isArray(arr) || !arr.length) continue;
            addToolEntry(toolName, arr);
          }
        }

        const dayLoops = day.retryLoops;
        if (Array.isArray(dayLoops) && dayLoops.length) {
          for (let li = 0; li < dayLoops.length; li++) {
            const lp = dayLoops[li];
            const lpTool = lp[0];
            const lpCount = lp[1] || 0;
            const lpMax = lp[2] || 0;
            const lpWasted = lp[3] || 0;
            const lpTok = lp[4] || 0;
            sLoopCount += lpCount;
            sWastedSteps += lpWasted;
            sWastedTokensEst += lpTok;
            if (lpMax > sMaxStreak) sMaxStreak = lpMax;
            const prevToolW = (sLoopToolWasted.get(lpTool) || 0) + lpWasted;
            sLoopToolWasted.set(lpTool, prevToolW);
            if (prevToolW > sTopLoopToolWasted) {
              sTopLoopToolWasted = prevToolW;
              sTopLoopTool = lpTool;
            }
          }
        }

        const dayCm = day.contextMix;
        if (Array.isArray(dayCm)) {
          contextMixAcc[0] += dayCm[0] || 0;
          contextMixAcc[1] += dayCm[1] || 0;
          contextMixAcc[2] += dayCm[2] || 0;
          contextMixAcc[3] += dayCm[3] || 0;
          contextMixAcc[4] += dayCm[4] || 0;
          contextMixAcc[5] += dayCm[5] || 0;
        }

        if (day.reqs === 0 && dayTotal === 0) continue;

        sessionHadRangeActivity = true;
        sReqs += day.reqs;
        sUncached += day.uncached;
        sCacheRead += day.cacheRead;
        sCacheWrite += day.cacheWrite;
        sOutput += day.output;
        sColdMisses += day.coldMisses;

        totalRequests += day.reqs;
        totalUncached += day.uncached;
        totalCacheRead += day.cacheRead;
        totalCacheWrite += day.cacheWrite;
        totalOutput += day.output;
        totalThinking += day.thinking;
        totalSubagentTokens += day.subagentTokens || 0;
        totalTtftSum += day.ttftSum;
        totalTtftN += day.ttftN;
        totalTpsSum += day.tpsSum;
        totalTpsN += day.tpsN;
        totalColdMisses += day.coldMisses;
        const mr = day.missReasons;
        if (mr) {
          coldMissReasonsAcc[0] += mr[0] || 0;
          coldMissReasonsAcc[1] += mr[1] || 0;
          coldMissReasonsAcc[2] += mr[2] || 0;
          coldMissReasonsAcc[3] += mr[3] || 0;
          coldMissReasonsAcc[4] += mr[4] || 0;
        }

        let dAgg = dailyMap.get(dateStr);
        if (!dAgg) {
          dAgg = {
            sessions: new Set(),
            requests: 0,
            uncachedInput: 0,
            cacheRead: 0,
            cacheWrite: 0,
            outputTokens: 0,
            coldMisses: 0,
          };
          dailyMap.set(dateStr, dAgg);
        }
        dAgg.sessions.add(session.id);
        dAgg.requests += day.reqs;
        dAgg.uncachedInput += day.uncached;
        dAgg.cacheRead += day.cacheRead;
        dAgg.cacheWrite += day.cacheWrite;
        dAgg.outputTokens += day.output;
        dAgg.coldMisses += day.coldMisses;

        const hours = day.hours;
        if (hours) {
          for (const hKey in hours) {
            const h = Number(hKey);
            if (h >= 0 && h < 24) {
              const hVals = hours[hKey];
              hourlyBuckets[h].requests += hVals[0];
              hourlyBuckets[h].totalTokens += hVals[1];
            }
          }
        }

        const dayModels = day.models;
        if (dayModels) {
          for (const mKey in dayModels) {
            const mVals = dayModels[mKey];
            const sep = mKey.indexOf('|');
            const roleIdx = sep >= 0 ? Number(mKey.slice(0, sep)) : 0;
            const modelName = sep >= 0 ? mKey.slice(sep + 1) : mKey;
            const role = ROLES[roleIdx] || 'main';
            const aggKey = `${role}|${modelName}`;
            let mAgg = modelMap.get(aggKey);
            if (!mAgg) {
              mAgg = {
                model: modelName,
                role,
                calls: 0,
                sessions: 0,
                uncachedInput: 0,
                cacheRead: 0,
                cacheWrite: 0,
                outputTokens: 0,
                thinkingTokens: 0,
                ttftSum: 0,
                ttftN: 0,
                tpsSum: 0,
                tpsN: 0,
                retries: 0,
              };
              modelMap.set(aggKey, mAgg);
            }
            if (!sModelsSeen.has(aggKey)) {
              sModelsSeen.add(aggKey);
              mAgg.sessions += 1;
            }
            const calls = mVals[0] || 0;
            const u = mVals[1] || 0;
            const cr = mVals[2] || 0;
            const cw = mVals[3] || 0;
            const o = mVals[4] || 0;
            const th = mVals[5] || 0;
            const tc = mVals[11] || 0;
            const ot = mVals[12] || 0;

            mAgg.calls += calls;
            mAgg.uncachedInput += u;
            mAgg.cacheRead += cr;
            mAgg.cacheWrite += cw;
            mAgg.outputTokens += o;
            mAgg.thinkingTokens += th;
            mAgg.ttftSum += mVals[6] || 0;
            mAgg.ttftN += mVals[7] || 0;
            mAgg.tpsSum += mVals[8] || 0;
            mAgg.tpsN += mVals[9] || 0;
            mAgg.retries += mVals[10] || 0;

            const cost = estimateModelCost(modelName, {
              uncachedInput: u,
              cacheRead: cr,
              cacheWrite: cw,
              outputTokens: o,
            });
            sCostUsd += cost.costUsd;
            totalCostUsd += cost.costUsd;
            totalCostWithoutCacheUsd += cost.costWithoutCacheUsd;

            // Thinking ROI by model (aggregated across roles)
            let tm = thinkingModelMap.get(modelName);
            if (!tm) {
              tm = { model: modelName, calls: 0, thinkingCalls: 0, thinkingTokens: 0, outputTokens: 0, overthinkSteps: 0 };
              thinkingModelMap.set(modelName, tm);
            }
            tm.calls += calls;
            tm.thinkingCalls += tc;
            tm.thinkingTokens += th;
            tm.outputTokens += o;
            tm.overthinkSteps += ot;
            totalOverthinkSteps += ot;
          }
        }
      }

      if (sLoopCount > 0) {
        totalRetryLoopCount += sLoopCount;
        totalRetryWastedSteps += sWastedSteps;
        totalRetryWastedTokensEst += sWastedTokensEst;
        retrySessionList.push({
          id: session.id,
          title: session.title,
          source: session.source,
          tool: sTopLoopTool,
          maxStreak: sMaxStreak,
          loopCount: sLoopCount,
          wastedSteps: sWastedSteps,
          wastedTokensEst: sWastedTokensEst,
          lastModifiedMs: session.lastModifiedMs,
        });
      }

      if (sessionHadRangeActivity) {
        totalSessionsActive += 1;
        const projKey = session.project || '未关联项目';
        let pAgg = projectMap.get(projKey);
        if (!pAgg) {
          pAgg = {
            project: projKey,
            sessions: 0,
            requests: 0,
            uncachedInput: 0,
            cacheRead: 0,
            cacheWrite: 0,
            outputTokens: 0,
            costUsd: 0,
          };
          projectMap.set(projKey, pAgg);
        }
        pAgg.sessions += 1;
        pAgg.requests += sReqs;
        pAgg.uncachedInput += sUncached;
        pAgg.cacheRead += sCacheRead;
        pAgg.cacheWrite += sCacheWrite;
        pAgg.outputTokens += sOutput;
        pAgg.costUsd += sCostUsd;

        const sInput = sUncached + sCacheRead + sCacheWrite;
        const sHitRate = sInput > 0 ? sCacheRead / sInput : 0;
        if (sReqs >= 1 && sUncached > 0) {
          worstCandidates.push({
            id: session.id,
            title: session.title,
            source: session.source,
            project: projKey,
            requests: sReqs,
            hitRate: round4(sHitRate),
            uncachedInput: sUncached,
            coldMisses: sColdMisses,
            lastModifiedMs: session.lastModifiedMs,
            _wasteScore: sUncached * (1 - sHitRate) + sColdMisses * 5000,
          });
        }
      }
    }

    const totalInput = totalUncached + totalCacheRead + totalCacheWrite;
    const totalTokens = totalInput + totalOutput;
    const cacheHitRate = totalInput > 0 ? round4(totalCacheRead / totalInput) : 0;
    const cacheGrade = computeCacheGrade(cacheHitRate);
    const { currentStreak, longestStreak } = computeStreaks(allActiveDates, nowDate);
    const activeDays = dailyMap.size;
    const estimatedCostUsd = round4(totalCostUsd);
    const costWithoutCacheUsd = round4(totalCostWithoutCacheUsd);
    const cacheSavedUsd = round4(Math.max(0, totalCostWithoutCacheUsd - totalCostUsd));
    const equivalentExtraTurns =
      totalRequests > 0 && totalInput > 0
        ? Math.round(totalCacheRead / (totalInput / totalRequests))
        : 0;

    // Heatmap (364 days / 52 weeks) with quartile levels 0..4
    const hmRaw = [];
    const nonZeroTokens = [];
    let heatmapActiveDays = 0;
    for (let i = HEATMAP_DAYS - 1; i >= 0; i--) {
      const date = formatLocalDate(addLocalDays(nowDate, -i).getTime());
      const entry = heatmapByDate.get(date);
      const tokens = entry?.totalTokens || 0;
      const requests = entry?.requests || 0;
      if (tokens > 0) nonZeroTokens.push(tokens);
      if (requests > 0 || tokens > 0) heatmapActiveDays += 1;
      hmRaw.push({ date, totalTokens: tokens, requests });
    }
    nonZeroTokens.sort((a, b) => a - b);
    const q1 = nonZeroTokens[Math.floor(nonZeroTokens.length * 0.25)] || 0;
    const q2 = nonZeroTokens[Math.floor(nonZeroTokens.length * 0.5)] || 0;
    const q3 = nonZeroTokens[Math.floor(nonZeroTokens.length * 0.75)] || 0;
    const heatmap = hmRaw.map(cell => {
      let level = 0;
      if (cell.totalTokens > 0) {
        if (cell.totalTokens >= q3 && q3 > 0) level = 4;
        else if (cell.totalTokens >= q2 && q2 > 0) level = 3;
        else if (cell.totalTokens >= q1 && q1 > 0) level = 2;
        else level = 1;
      }
      return { ...cell, level };
    });

    const kpis = {
      sessions: totalSessionsActive,
      requests: totalRequests,
      totalTokens,
      inputTokens: totalInput,
      uncachedInput: totalUncached,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      outputTokens: totalOutput,
      thinkingTokens: totalThinking,
      cacheHitRate,
      cacheGrade,
      savedTokens: totalCacheRead,
      estimatedCostUsd,
      cacheSavedUsd,
      costWithoutCacheUsd,
      equivalentExtraTurns,
      avgTtftMs: totalTtftN > 0 ? Math.round(totalTtftSum / totalTtftN) : 0,
      avgTps: totalTpsN > 0 ? round1(totalTpsSum / totalTpsN) : 0,
      coldMissCount: totalColdMisses,
      subagentShare: totalTokens > 0 ? round4(totalSubagentTokens / totalTokens) : 0,
      activeDays,
      heatmapActiveDays,
      currentStreak,
      longestStreak,
    };

    // Daily array
    const rangeDates = enumerateRangeDates(safeRange, nowDate, [...dailyMap.keys()].sort());
    const daily = rangeDates.map(date => {
      const agg = dailyMap.get(date);
      if (!agg) {
        return {
          date,
          sessions: 0,
          requests: 0,
          totalTokens: 0,
          uncachedInput: 0,
          cacheRead: 0,
          outputTokens: 0,
          hitRate: 0,
          coldMisses: 0,
        };
      }
      const inTok = agg.uncachedInput + agg.cacheRead + agg.cacheWrite;
      return {
        date,
        sessions: agg.sessions.size,
        requests: agg.requests,
        totalTokens: inTok + agg.outputTokens,
        uncachedInput: agg.uncachedInput,
        cacheRead: agg.cacheRead,
        outputTokens: agg.outputTokens,
        hitRate: inTok > 0 ? round4(agg.cacheRead / inTok) : 0,
        coldMisses: agg.coldMisses,
      };
    });

    const coldMissByReason = {
      'cold-start': coldMissReasonsAcc[0],
      'ttl-expired': coldMissReasonsAcc[1],
      'model-switch': coldMissReasonsAcc[2],
      compaction: coldMissReasonsAcc[3],
      'prefix-change': coldMissReasonsAcc[4],
    };

    worstCandidates.sort((a, b) => b._wasteScore - a._wasteScore);
    const worstSessions = worstCandidates.slice(0, 10).map(({ _wasteScore, ...rest }) => rest);
    const tips = buildCacheTips(kpis, coldMissByReason);

    const models = [...modelMap.values()]
      .map(m => {
        const inputTokens = m.uncachedInput + m.cacheRead + m.cacheWrite;
        const mCost = estimateModelCost(m.model, {
          uncachedInput: m.uncachedInput,
          cacheRead: m.cacheRead,
          cacheWrite: m.cacheWrite,
          outputTokens: m.outputTokens,
        });
        return {
          model: m.model,
          role: m.role,
          calls: m.calls,
          sessions: m.sessions,
          inputTokens,
          uncachedInput: m.uncachedInput,
          cacheRead: m.cacheRead,
          outputTokens: m.outputTokens,
          thinkingTokens: m.thinkingTokens,
          hitRate: inputTokens > 0 ? round4(m.cacheRead / inputTokens) : 0,
          avgTtftMs: m.ttftN > 0 ? Math.round(m.ttftSum / m.ttftN) : 0,
          avgTps: m.tpsN > 0 ? round1(m.tpsSum / m.tpsN) : 0,
          retries: m.retries,
          estimatedCostUsd: round4(mCost.costUsd),
          cacheSavedUsd: round4(mCost.cacheSavedUsd),
        };
      })
      .sort((a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens));

    const projects = [...projectMap.values()]
      .map(p => {
        const inputTokens = p.uncachedInput + p.cacheRead + p.cacheWrite;
        return {
          project: p.project,
          sessions: p.sessions,
          requests: p.requests,
          totalTokens: inputTokens + p.outputTokens,
          cacheRead: p.cacheRead,
          uncachedInput: p.uncachedInput,
          outputTokens: p.outputTokens,
          hitRate: inputTokens > 0 ? round4(p.cacheRead / inputTokens) : 0,
          estimatedCostUsd: round4(p.costUsd),
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 30);

    // Insights: 1) timing + slowestTools Top 10
    const totalTimingMs = totalModelWaitMs + totalToolExecMs;
    const modelShare = totalTimingMs > 0 ? round4(totalModelWaitMs / totalTimingMs) : 0;
    const toolShare = totalTimingMs > 0 ? round4(1 - modelShare) : 0;
    const slowestTools = [...toolMap.values()]
      .map(t => ({
        tool: t.tool,
        calls: t.calls,
        avgMs: t.calls > 0 ? Math.round(t.totalMs / t.calls) : 0,
        p90Ms: computeHistogramP90(t.buckets, t.calls, t.maxMs),
        totalMs: Math.round(t.totalMs),
        errors: t.errors,
        errorRate: t.calls > 0 ? round4(t.errors / t.calls) : 0,
      }))
      .sort((a, b) => (b.totalMs - a.totalMs) || (b.avgMs - a.avgMs) || (b.calls - a.calls))
      .slice(0, 10);

    // Insights: 2) contextMix (7 categories)
    const replyTokensEst =
      totalOutput > 0 ? Math.max(0, totalOutput - totalThinking) : contextMixAcc[5];
    const cmValues = [
      contextMixAcc[0], // toolOutputs
      replyTokensEst,   // assistantReplies
      totalThinking,    // thinking
      contextMixAcc[1], // userMessages
      contextMixAcc[2], // systemAndTools
      contextMixAcc[3], // compactionSummaries
      contextMixAcc[4], // subagentNotices
    ];
    const totalContextMixTokensEst = cmValues.reduce((acc, v) => acc + v, 0);
    const contextMixCategories = CONTEXT_MIX_META.map((meta, idx) => ({
      key: meta.key,
      label: meta.label,
      tokensEst: cmValues[idx],
      share: totalContextMixTokensEst > 0 ? round4(cmValues[idx] / totalContextMixTokensEst) : 0,
    }));

    // Insights: 3) thinkingRoi
    const thinkingByModel = [...thinkingModelMap.values()]
      .map(tm => ({
        model: tm.model,
        calls: tm.calls,
        thinkingCalls: tm.thinkingCalls,
        triggerRate: tm.calls > 0 ? round4(tm.thinkingCalls / tm.calls) : 0,
        thinkingTokens: tm.thinkingTokens,
        outputTokens: tm.outputTokens,
        ratio: tm.outputTokens > 0 ? round4(tm.thinkingTokens / tm.outputTokens) : 0,
        overthinkSteps: tm.overthinkSteps,
      }))
      .sort((a, b) => (b.thinkingTokens - a.thinkingTokens) || (b.calls - a.calls))
      .slice(0, 20);

    // Insights: 4) retryLoops Top 10 sessions
    retrySessionList.sort(
      (a, b) =>
        (b.wastedTokensEst - a.wastedTokensEst) ||
        (b.wastedSteps - a.wastedSteps) ||
        (b.maxStreak - a.maxStreak),
    );

    const insights = {
      timing: {
        modelWaitMs: Math.round(totalModelWaitMs),
        toolExecMs: Math.round(totalToolExecMs),
        modelShare,
        toolShare,
        slowestTools,
      },
      contextMix: {
        totalTokensEst: totalContextMixTokensEst,
        categories: contextMixCategories,
      },
      thinkingRoi: {
        totalThinkingTokens: totalThinking,
        totalOutputTokens: totalOutput,
        thinkingShare: totalOutput > 0 ? round4(totalThinking / totalOutput) : 0,
        overthinkSteps: totalOverthinkSteps,
        byModel: thinkingByModel,
      },
      retryLoops: {
        loopCount: totalRetryLoopCount,
        wastedSteps: totalRetryWastedSteps,
        wastedTokensEst: totalRetryWastedTokensEst,
        sessions: retrySessionList.slice(0, 10),
      },
      budget,
    };

    const overview = {
      generatedAt: nowMs,
      scanMs,
      stale: Boolean(stale),
      dirtyCount: stale ? dirtyCount : 0,
      range: safeRange,
      source: safeSource,
      prefs,
      kpis,
      daily,
      heatmap,
      hourly: hourlyBuckets,
      cacheAudit: {
        coldMissByReason,
        worstSessions,
        tips,
      },
      models,
      projects,
      insights,
    };
    if (overviewMemo.size >= MAX_OVERVIEW_MEMO_ENTRIES) {
      const oldestKey = overviewMemo.keys().next().value;
      if (oldestKey !== undefined) overviewMemo.delete(oldestKey);
    }
    overviewMemo.set(memoKey, overview);
    scheduleIdleEviction();
    return overview;
  }

  async function listSessions({
    range = '30d',
    source = 'all',
    query = '',
    filter = 'all',
    limit = 50,
    offset = 0,
  } = {}) {
    scheduleIdleEviction();
    const safeRange = VALID_RANGES.has(range) ? range : '30d';
    const safeSource = VALID_SOURCES.has(source) ? source : 'all';
    const safeFilter = VALID_FILTERS.has(filter) ? filter : 'all';
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const normalizedQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';

    const { sessions: allSessions, resolveRoot } = await ensureScanned();
    const nowDate = new Date(nowFn());
    const cutoffDateStr = getRangeCutoffDateStr(safeRange, nowDate);
    const filtered = filterBySource(allSessions, safeSource);

    // Group subagent sessions under their root ancestor so top-level list shows aggregated tree metrics
    const groups = new Map();
    for (const session of filtered) {
      const root = resolveRoot(session);
      const groupKey = `${root.source}:${root.id}`;
      let grp = groups.get(groupKey);
      if (!grp) {
        grp = {
          root,
          members: [],
        };
        groups.set(groupKey, grp);
      }
      grp.members.push(session);
    }

    const items = [];
    for (const grp of groups.values()) {
      let requests = 0;
      let uncachedInput = 0;
      let cacheRead = 0;
      let cacheWrite = 0;
      let outputTokens = 0;
      let thinkingTokens = 0;
      let coldMisses = 0;
      let ttftSum = 0;
      let ttftN = 0;
      let tpsSum = 0;
      let tpsN = 0;
      let costUsd = 0;
      let costWithoutCacheUsd = 0;
      let lastModifiedMs = grp.root.lastModifiedMs;
      let subagentCount = 0;
      const modelsSet = new Set();
      let queryMatched = !normalizedQuery;

      for (const member of grp.members) {
        if (member.id !== grp.root.id) subagentCount += 1;
        const stats = summarizeSessionInRange(member, cutoffDateStr);
        requests += stats.requests;
        uncachedInput += stats.uncachedInput;
        cacheRead += stats.cacheRead;
        cacheWrite += stats.cacheWrite;
        outputTokens += stats.outputTokens;
        thinkingTokens += stats.thinkingTokens;
        coldMisses += stats.coldMisses;
        ttftSum += stats.ttftSum;
        ttftN += stats.ttftN;
        tpsSum += stats.tpsSum;
        tpsN += stats.tpsN;
        costUsd += stats.costUsd;
        costWithoutCacheUsd += stats.costWithoutCacheUsd;
        if (member.lastModifiedMs > lastModifiedMs) lastModifiedMs = member.lastModifiedMs;
        for (const m of stats.models) modelsSet.add(m);

        if (!queryMatched) {
          const hay = `${member.id} ${member.title} ${member.project} ${member.agentName} ${stats.models.join(' ')}`.toLowerCase();
          if (hay.includes(normalizedQuery)) queryMatched = true;
        }
      }

      if (requests === 0) continue;
      if (!queryMatched) continue;
      if (safeFilter === 'cold-miss' && coldMisses === 0) continue;
      if (safeFilter === 'has-subagents' && subagentCount === 0) continue;

      const inputTokens = uncachedInput + cacheRead + cacheWrite;
      const totalTokens = inputTokens + outputTokens;

      items.push({
        id: grp.root.id,
        title: grp.root.title,
        source: grp.root.source,
        project: grp.root.project,
        lastModifiedMs,
        requests,
        totalTokens,
        uncachedInput,
        cacheRead,
        outputTokens,
        thinkingTokens,
        hitRate: inputTokens > 0 ? round4(cacheRead / inputTokens) : 0,
        coldMisses,
        avgTtftMs: ttftN > 0 ? Math.round(ttftSum / ttftN) : null,
        avgTps: tpsN > 0 ? round1(tpsSum / tpsN) : null,
        estimatedCostUsd: round4(costUsd),
        cacheSavedUsd: round4(Math.max(0, costWithoutCacheUsd - costUsd)),
        subagentCount,
        parentId: grp.root.parentId,
        models: [...modelsSet],
      });
    }

    items.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
    const total = items.length;
    const paged = items.slice(safeOffset, safeOffset + safeLimit);
    scheduleIdleEviction();
    return { total, offset: safeOffset, limit: safeLimit, items: paged };
  }

  function stampToSig(stamp) {
    if (!stamp) return 'missing';
    return `${stamp.ino}|${stamp.size}|${stamp.mtimeNs}|${stamp.walIno}|${stamp.walSize}|${stamp.walMtimeNs}`;
  }

  function memberMetaSig(sessionMeta) {
    return `${sessionMeta.title || ''}|${sessionMeta.project || ''}|${sessionMeta.agentName || ''}|${sessionMeta.parentId || ''}|${sessionMeta.isSubagent ? 1 : 0}|${sessionMeta.lastModifiedMs || 0}`;
  }

  function readLiveSessionRequests(sessionMeta, precomputedStamp) {
    const baseDir = sessionMeta.source === 'cli' ? cliDir : desktopDir;
    const filePath = join(baseDir, 'conversations', sessionMeta.fileName);
    const stamp = precomputedStamp !== undefined ? precomputedStamp : statStampSync(filePath);
    const mSig = memberMetaSig(sessionMeta);
    const memberKey = `${sessionMeta.source}:${sessionMeta.fileName}`;
    const cachedMember = lruGet(memberRequestsCache, memberKey);
    if (cachedMember && sameOptionalStamp(cachedMember.stamp, stamp) && cachedMember.metaSig === mSig) {
      return cachedMember.parsed;
    }

    let db;
    try {
      db = openReadOnlyDb(filePath);
      const fallbackTsMs = stamp ? Math.max(stamp.mtimeMs, stamp.walMtimeMs || 0) : sessionMeta.lastModifiedMs;
      const parsed = detectConversationRequests(db, {
        fileStem: sessionMeta.id,
        source: sessionMeta.source,
        summaryMeta: {
          title: sessionMeta.title,
          lastModifiedMs: sessionMeta.lastModifiedMs,
          project: sessionMeta.project,
          agentName: sessionMeta.agentName,
          parentId: sessionMeta.parentId,
          nestingDepth: sessionMeta.isSubagent ? 1 : 0,
        },
        fallbackTsMs,
      });
      lruSet(memberRequestsCache, memberKey, { stamp, metaSig: mSig, parsed }, MAX_MEMBER_REQUESTS_CACHE_ENTRIES);
      return parsed;
    } catch {
      return null;
    } finally {
      db?.close();
    }
  }

  async function getSessionDetail({ conversationId, source } = {}) {
    scheduleIdleEviction();
    if (!conversationId || typeof conversationId !== 'string') {
      throw new Error('conversationId is required');
    }
    const { sessions } = await ensureScanned();
    const target = sessions.find(
      s => s.id === conversationId && (!source || source === 'all' || s.source === source),
    );
    if (!target) {
      throw new Error(`Session not found: ${conversationId}`);
    }

    // Collect all descendant subagents strictly within the same source (BFS with cycle guard)
    const childrenByParent = new Map();
    for (const s of sessions) {
      if (!s.parentId || s.source !== target.source) continue;
      const pk = `${s.source}:${s.parentId}`;
      let list = childrenByParent.get(pk);
      if (!list) {
        list = [];
        childrenByParent.set(pk, list);
      }
      list.push(s);
    }

    const descendants = [];
    const visited = new Set([target.id]);
    const queue = [...(childrenByParent.get(`${target.source}:${target.id}`) || [])];
    while (queue.length) {
      const cur = queue.shift();
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      descendants.push(cur);
      const next = childrenByParent.get(`${cur.source}:${cur.id}`);
      if (next) queue.push(...next);
    }

    // Compute live stamps signature across target + all descendants for 0ms LRU cache hits
    // and selective subagent re-reads when only a subset of DBs changed.
    const targetBaseDir = target.source === 'cli' ? cliDir : desktopDir;
    const targetStamp = statStampSync(join(targetBaseDir, 'conversations', target.fileName));
    const subStamps = new Map();
    const sortedDescendants = [...descendants].sort((a, b) => a.id.localeCompare(b.id));
    const sigParts = [`${target.id}:${stampToSig(targetStamp)}:${memberMetaSig(target)}`];
    for (let i = 0; i < sortedDescendants.length; i++) {
      const sub = sortedDescendants[i];
      const subStamp = statStampSync(join(targetBaseDir, 'conversations', sub.fileName));
      subStamps.set(sub.id, subStamp);
      sigParts.push(`${sub.id}:${stampToSig(subStamp)}:${memberMetaSig(sub)}`);
    }
    const stampsSig = sigParts.join('\n');
    const detailKey = `${target.source}:${target.id}`;
    const cachedDetail = lruGet(detailCache, detailKey);
    if (cachedDetail && cachedDetail.stampsSig === stampsSig) {
      return cachedDetail.detail;
    }

    const liveTarget = readLiveSessionRequests(target, targetStamp);
    const combinedRequests = [];
    if (liveTarget) {
      for (const req of liveTarget.requests) combinedRequests.push(req);
    }

    const subagents = [];
    for (const sub of descendants) {
      const liveSub = readLiveSessionRequests(sub, subStamps.get(sub.id));
      const subReqs = liveSub?.requests || [];
      let sUncached = 0;
      let sCacheRead = 0;
      let sCacheWrite = 0;
      let sOutput = 0;
      let sThinking = 0;
      let sTpsSum = 0;
      let sTpsN = 0;
      for (const req of subReqs) {
        sUncached += req.uncachedInput;
        sCacheRead += req.cacheRead;
        sCacheWrite += req.cacheWrite;
        sOutput += req.outputTokens;
        sThinking += req.thinkingTokens;
        if (req.tps !== null) {
          sTpsSum += req.tps;
          sTpsN += 1;
        }
        combinedRequests.push({
          ...req,
          agentName: req.kind === 'compaction' ? '' : (sub.agentName || req.agentName || sub.id.slice(0, 8)),
        });
      }
      const sInput = sUncached + sCacheRead + sCacheWrite;
      subagents.push({
        id: sub.id,
        title: sub.title,
        agentName: sub.agentName || 'subagent',
        requests: subReqs.length,
        totalTokens: sInput + sOutput,
        hitRate: sInput > 0 ? round4(sCacheRead / sInput) : 0,
        outputTokens: sOutput,
        thinkingTokens: sThinking,
        avgTps: sTpsN > 0 ? round1(sTpsSum / sTpsN) : null,
      });
    }

    subagents.sort((a, b) => b.totalTokens - a.totalTokens);
    combinedRequests.sort((a, b) => (a.tsMs - b.tsMs) || ((a.sortKey ?? 0) - (b.sortKey ?? 0)));

    let totalUncached = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let totalColdMisses = 0;
    let ttftSum = 0;
    let ttftN = 0;
    let tpsSum = 0;
    let tpsN = 0;
    let totalCostUsd = 0;
    let totalCostWithoutCacheUsd = 0;
    const modelsSet = new Set();

    for (const r of combinedRequests) {
      totalUncached += r.uncachedInput;
      totalCacheRead += r.cacheRead;
      totalCacheWrite += r.cacheWrite;
      totalOutput += r.outputTokens;
      totalThinking += r.thinkingTokens;
      if (r.coldMiss) totalColdMisses += 1;
      if (r.ttftMs !== null) {
        ttftSum += r.ttftMs;
        ttftN += 1;
      }
      if (r.tps !== null) {
        tpsSum += r.tps;
        tpsN += 1;
      }
      const rCost = estimateModelCost(r.model, {
        uncachedInput: r.uncachedInput,
        cacheRead: r.cacheRead,
        cacheWrite: r.cacheWrite,
        outputTokens: r.outputTokens,
      });
      totalCostUsd += rCost.costUsd;
      totalCostWithoutCacheUsd += rCost.costWithoutCacheUsd;
      modelsSet.add(r.model);
    }

    const totalInput = totalUncached + totalCacheRead + totalCacheWrite;
    const totalTokens = totalInput + totalOutput;

    const session = {
      id: target.id,
      title: target.title,
      source: target.source,
      project: target.project,
      lastModifiedMs: target.lastModifiedMs,
      requests: combinedRequests.length,
      totalTokens,
      inputTokens: totalInput,
      uncachedInput: totalUncached,
      cacheRead: totalCacheRead,
      cacheWrite: totalCacheWrite,
      outputTokens: totalOutput,
      thinkingTokens: totalThinking,
      hitRate: totalInput > 0 ? round4(totalCacheRead / totalInput) : 0,
      coldMisses: totalColdMisses,
      avgTtftMs: ttftN > 0 ? Math.round(ttftSum / ttftN) : null,
      avgTps: tpsN > 0 ? round1(tpsSum / tpsN) : null,
      estimatedCostUsd: round4(totalCostUsd),
      cacheSavedUsd: round4(Math.max(0, totalCostWithoutCacheUsd - totalCostUsd)),
      subagentCount: subagents.length,
      parentId: target.parentId,
      models: [...modelsSet],
    };

    const trimmedRequests =
      combinedRequests.length > MAX_DETAIL_REQUESTS
        ? combinedRequests.slice(combinedRequests.length - MAX_DETAIL_REQUESTS)
        : combinedRequests;

    const requests = trimmedRequests.map((r, i) => ({
      index: i + 1,
      source: r.source,
      role: r.role,
      agentName: r.agentName,
      kind: r.kind,
      model: r.model,
      tsMs: r.tsMs,
      ttftMs: r.ttftMs,
      streamingMs: r.streamingMs,
      tps: r.tps,
      uncachedInput: r.uncachedInput,
      cacheRead: r.cacheRead,
      cacheWrite: r.cacheWrite,
      outputTokens: r.outputTokens,
      thinkingTokens: r.thinkingTokens,
      hitRate: r.hitRate,
      retries: r.retries,
      contextUsed: r.contextUsed,
      contextMax: r.contextMax,
      coldMiss: r.coldMiss,
      missReason: r.missReason,
    }));

    const markdown = buildSessionMarkdown(session, subagents, requests);
    const detail = { session, subagents, requests, markdown };
    lruSet(detailCache, detailKey, { stampsSig, detail }, MAX_DETAIL_CACHE_ENTRIES);
    return detail;
  }

  return {
    getOverview,
    listSessions,
    getSessionDetail,
    getPrefs,
    savePrefs,
    warmUp,
    flush,
    evictIdleMemory,
    getMemoryStats,
  };
}

// Self-hosted worker_threads entry point for parallel cold scans (zero extra files to bundle).
if (!isMainThread && workerData?.__analyticsWorker === true && parentPort) {
  parentPort.on('message', msg => {
    if (!msg || msg.type === 'done') {
      parentPort.close();
      return;
    }
    if (msg.type === 'scan' && Array.isArray(msg.items)) {
      const results = new Array(msg.items.length);
      for (let i = 0; i < msg.items.length; i++) {
        results[i] = scanItemInline(msg.items[i]);
      }
      parentPort.postMessage({ type: 'results', results });
    }
  });
}
