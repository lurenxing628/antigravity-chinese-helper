import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_USAGE_PREFS,
  MODEL_PRICING,
  createAnalyticsLedger,
  estimateModelCost,
  getModelPricing,
} from '../runtime/analytics-ledger.mjs';
import {
  APP_RESOURCE_MIME,
  APP_RESOURCE_URI,
  createMcpServer,
  parseCliArgs,
  resolveEffectiveCacheDir,
} from '../plugins/antigravity-usage-hub/mcp-server.mjs';

// --- Minimal protobuf encoder for realistic Antigravity DB fixtures ---
function encodeVarint(num) {
  let v = BigInt(num);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return Buffer.from(out);
}

function fieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function fieldBytes(fieldNum, buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes]);
}

function fieldString(fieldNum, str) {
  return fieldBytes(fieldNum, Buffer.from(str, 'utf8'));
}

function encodeDurationOrTimestampMs(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms - sec * 1000) * 1e6);
  const parts = [];
  if (sec > 0) parts.push(fieldVarint(1, sec));
  if (nanos > 0) parts.push(fieldVarint(2, nanos));
  return Buffer.concat(parts);
}

function encodeUsage({
  modelId = 1532,
  uncachedInput = 0,
  outputTokens = 0,
  cacheWrite = 0,
  cacheRead = 0,
  thinkingTokens = 0,
}) {
  const parts = [fieldVarint(1, modelId)];
  if (uncachedInput) parts.push(fieldVarint(2, uncachedInput));
  if (outputTokens) parts.push(fieldVarint(3, outputTokens));
  if (cacheWrite) parts.push(fieldVarint(4, cacheWrite));
  if (cacheRead) parts.push(fieldVarint(5, cacheRead));
  if (thinkingTokens) parts.push(fieldVarint(9, thinkingTokens));
  const responseTokens = Math.max(0, outputTokens - thinkingTokens);
  if (responseTokens) parts.push(fieldVarint(10, responseTokens));
  return Buffer.concat(parts);
}

function encodeGenMetadata({
  stepIndices = [1],
  modelId = 1532,
  modelDisplayName = 'Gemini Neon (High)',
  modelSlug = 'gemini-4-neon',
  usage,
  retryUsages = null,
  explicitRetries = null,
  ttftMs = 1200,
  streamingMs = 2800,
  contextUsed = null,
  contextMax = 512000,
  startCheckpoint = -1,
  metadataMap = {},
  secretPromptLeakTest = null,
}) {
  const chatParts = [fieldVarint(3, modelId)];
  if (secretPromptLeakTest) {
    // Field 1 in chat_model holds system prompt in real DBs — must NEVER leak into cache!
    chatParts.push(fieldString(1, secretPromptLeakTest));
  }
  if (usage) chatParts.push(fieldBytes(4, encodeUsage({ modelId, ...usage })));

  // Field 9: start { 2: startCheckpoint, 10: contextWindowMetadata { 1: used, 4: max } }
  const ctxParts = [];
  if (contextUsed !== null) ctxParts.push(fieldVarint(1, contextUsed));
  if (contextMax !== null) ctxParts.push(fieldVarint(4, contextMax));
  const startParts = [fieldVarint(2, startCheckpoint)];
  if (ctxParts.length) startParts.push(fieldBytes(10, Buffer.concat(ctxParts)));
  chatParts.push(fieldBytes(9, Buffer.concat(startParts)));

  if (ttftMs !== null) chatParts.push(fieldBytes(11, encodeDurationOrTimestampMs(ttftMs)));
  if (streamingMs !== null) chatParts.push(fieldBytes(12, encodeDurationOrTimestampMs(streamingMs)));
  if (explicitRetries !== null) chatParts.push(fieldVarint(14, explicitRetries));

  const retriesList = retryUsages ?? (usage ? [usage] : []);
  for (const rUsage of retriesList) {
    chatParts.push(fieldBytes(17, fieldBytes(2, encodeUsage({ modelId, ...rUsage }))));
  }

  if (modelSlug) chatParts.push(fieldString(19, modelSlug));
  for (const [k, v] of Object.entries(metadataMap)) {
    chatParts.push(fieldBytes(20, Buffer.concat([fieldString(1, k), fieldString(2, v)])));
  }
  if (modelDisplayName) chatParts.push(fieldString(21, modelDisplayName));

  const packedSteps = Buffer.concat(stepIndices.map(encodeVarint));
  return Buffer.concat([
    fieldBytes(1, Buffer.concat(chatParts)),
    fieldBytes(2, packedSteps),
  ]);
}

function encodeStepMeta({
  createdMs,
  generatedMs,
  startedMs,
  completedMs,
  toolName = null,
  toolCallId = null,
  toolNameInField1Only = false,
  usage = null,
}) {
  const parts = [];
  if (createdMs) parts.push(fieldBytes(1, encodeDurationOrTimestampMs(createdMs)));
  if (toolName) {
    const tcParts = [];
    if (toolNameInField1Only) {
      tcParts.push(fieldString(1, toolName));
    } else {
      tcParts.push(fieldString(1, toolCallId || `call_${Math.round(createdMs || 1)}`));
      tcParts.push(fieldString(2, toolName));
    }
    parts.push(fieldBytes(4, Buffer.concat(tcParts)));
  }
  if (generatedMs) parts.push(fieldBytes(7, encodeDurationOrTimestampMs(generatedMs)));
  if (completedMs) parts.push(fieldBytes(8, encodeDurationOrTimestampMs(completedMs)));
  if (usage) parts.push(fieldBytes(9, encodeUsage(usage)));
  if (startedMs) parts.push(fieldBytes(32, encodeDurationOrTimestampMs(startedMs)));
  return Buffer.concat(parts);
}

function encodeIdentityBlob({ parent = null, subagent = false, fork = false } = {}) {
  const parts = [];
  if (parent) parts.push(fieldString(5, parent));
  if (subagent) parts.push(fieldBytes(8, Buffer.from([0x08, 0x01])));
  if (fork) parts.push(fieldVarint(16, 1));
  return Buffer.concat(parts);
}

function createConversationDb(filePath, {
  cascadeId,
  identity = {},
  steps = [],
  genRows = [],
}) {
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)').run(
    `traj-${cascadeId}`,
    cascadeId,
  );
  db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
    encodeIdentityBlob(identity),
  );
  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)',
  );
  for (const s of steps) {
    insertStep.run(
      s.idx,
      s.stepType ?? 15,
      s.status ?? 3,
      encodeStepMeta({ createdMs: s.tsMs - 1000, generatedMs: s.tsMs, usage: s.usage }),
      Buffer.from(s.secretPayload || 'PRIVATE_STEP_BODY_DO_NOT_STORE', 'utf8'),
    );
  }
  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  for (let i = 0; i < genRows.length; i++) {
    insertGen.run(i, encodeGenMetadata(genRows[i]));
  }
  db.close();
}

function createSummariesDb(filePath, rows) {
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      last_modified_time TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      r.id,
      r.title ?? '',
      r.lastModifiedIso ?? '',
      r.workspaceUris ?? '[]',
      r.agentName ?? '',
      r.parentId ?? '',
      r.nestingDepth ?? 0,
    );
  }
  db.close();
}

function buildFixtureWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-test-'));
  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  // Fixed anchor "now": 2026-12-26 15:00:00 local time
  const anchor = new Date(2026, 11, 26, 15, 0, 0, 0).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  const minMs = 60 * 1000;

  // Desktop main session (today) demonstrating all 5 cold miss reasons + retries + compaction background call
  const t0 = anchor - 60 * minMs; // 14:00
  createConversationDb(join(desktopDir, 'conversations', 'sess-main-1.db'), {
    cascadeId: 'sess-main-1',
    steps: [
      { idx: 1, stepType: 15, tsMs: t0 },
      { idx: 2, stepType: 15, tsMs: t0 + 1 * minMs },
      { idx: 3, stepType: 15, tsMs: t0 + 8 * minMs }, // > 5 min gap -> ttl-expired
      { idx: 4, stepType: 15, tsMs: t0 + 9 * minMs }, // model switch -> model-switch
      {
        idx: 5,
        stepType: 23, // compaction background call!
        tsMs: t0 + 10 * minMs,
        usage: { modelId: 1437, uncachedInput: 5000, cacheRead: 95000, outputTokens: 2000, thinkingTokens: 400 },
      },
      { idx: 6, stepType: 15, tsMs: t0 + 11 * minMs }, // after compaction -> compaction
      { idx: 7, stepType: 15, tsMs: t0 + 12 * minMs }, // same model, <5m, no compaction, 0 cache -> prefix-change
    ],
    genRows: [
      // Turn 1: cold-start
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 20000, cacheRead: 0, cacheWrite: 2000, outputTokens: 1000, thinkingTokens: 300 },
        ttftMs: 1000,
        streamingMs: 4000, // 1000 / 5s = 200 tps
        contextUsed: 22000,
        secretPromptLeakTest: 'SUPER_SECRET_PROMPT_XYZ_999',
      },
      // Turn 2: warm cache hit + retry (last retry usage should win!)
      {
        stepIndices: [2],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 999999, cacheRead: 0, outputTokens: 10, thinkingTokens: 0 },
        retryUsages: [
          { uncachedInput: 999999, cacheRead: 0, outputTokens: 10, thinkingTokens: 0 },
          { uncachedInput: 3000, cacheRead: 22000, outputTokens: 1200, thinkingTokens: 500 },
        ],
        explicitRetries: 1,
        ttftMs: 800,
        streamingMs: 3200,
        contextUsed: 25000,
      },
      // Turn 3: ttl-expired (7 min gap, cacheRead=0)
      {
        stepIndices: [3],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 26000, cacheRead: 0, outputTokens: 800, thinkingTokens: 200 },
        ttftMs: 1500,
        streamingMs: 2500,
        contextUsed: 26000,
      },
      // Turn 4: model-switch
      {
        stepIndices: [4],
        modelId: 1437,
        modelDisplayName: 'Gemini Carbon (Medium)',
        usage: { uncachedInput: 28000, cacheRead: 0, outputTokens: 600, thinkingTokens: 100 },
        ttftMs: 900,
        streamingMs: 2100,
        contextUsed: 28000,
      },
      // Turn 5 (step 6): compaction miss
      {
        stepIndices: [6],
        modelId: 1437,
        modelDisplayName: 'Gemini Carbon (Medium)',
        usage: { uncachedInput: 12000, cacheRead: 0, outputTokens: 500, thinkingTokens: 100 },
        ttftMs: 1100,
        streamingMs: 1900,
        contextUsed: 12000,
        startCheckpoint: 1,
      },
      // Turn 6 (step 7): prefix-change miss
      {
        stepIndices: [7],
        modelId: 1437,
        modelDisplayName: 'Gemini Carbon (Medium)',
        usage: { uncachedInput: 14000, cacheRead: 0, outputTokens: 400, thinkingTokens: 50 },
        ttftMs: 1000,
        streamingMs: 1000,
        contextUsed: 14000,
        startCheckpoint: 1,
      },
    ],
  });

  // Desktop subagent attached to sess-main-1 (today)
  createConversationDb(join(desktopDir, 'conversations', 'sess-sub-1.db'), {
    cascadeId: 'sess-sub-1',
    identity: { parent: 'sess-main-1', subagent: true },
    steps: [
      { idx: 1, stepType: 15, tsMs: t0 + 2 * minMs },
      { idx: 2, stepType: 15, tsMs: t0 + 3 * minMs },
    ],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 10000, cacheRead: 0, outputTokens: 500, thinkingTokens: 200 },
        ttftMs: 1000,
        streamingMs: 1500,
        metadataMap: { subagent_type: 'worker', parent_cascade_id: 'sess-main-1' },
      },
      {
        stepIndices: [2],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 2000, cacheRead: 10000, outputTokens: 600, thinkingTokens: 250 },
        ttftMs: 700,
        streamingMs: 1300,
        metadataMap: { subagent_type: 'worker', parent_cascade_id: 'sess-main-1' },
      },
    ],
  });

  // Desktop yesterday session (for streak = 2 days & range filtering)
  const yesterday = anchor - dayMs;
  createConversationDb(join(desktopDir, 'conversations', 'sess-yest.db'), {
    cascadeId: 'sess-yest',
    steps: [{ idx: 1, stepType: 15, tsMs: yesterday }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1427,
        modelDisplayName: 'Gemini Carbon (High)',
        usage: { uncachedInput: 5000, cacheRead: 45000, outputTokens: 1000, thinkingTokens: 300 },
        ttftMs: 1200,
        streamingMs: 2800,
      },
    ],
  });

  // CLI session 20 days ago (inside 30d, outside 7d/14d)
  const twentyDaysAgo = anchor - 20 * dayMs;
  createConversationDb(join(cliDir, 'conversations', 'sess-cli-1.db'), {
    cascadeId: 'sess-cli-1',
    steps: [{ idx: 1, stepType: 15, tsMs: twentyDaysAgo }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1319,
        modelDisplayName: 'Gemini 3.8 Flash (Medium)',
        usage: { uncachedInput: 4000, cacheRead: 36000, outputTokens: 800, thinkingTokens: 100 },
        ttftMs: 500,
        streamingMs: 1500,
      },
    ],
  });

  // CLI old session 60 days ago (outside 30d, inside 90d/all)
  const sixtyDaysAgo = anchor - 60 * dayMs;
  createConversationDb(join(cliDir, 'conversations', 'sess-cli-old.db'), {
    cascadeId: 'sess-cli-old',
    steps: [{ idx: 1, stepType: 15, tsMs: sixtyDaysAgo }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1417,
        modelDisplayName: 'Gemini Argon (High)',
        usage: { uncachedInput: 3000, cacheRead: 27000, outputTokens: 700, thinkingTokens: 200 },
        ttftMs: 900,
        streamingMs: 1100,
      },
    ],
  });

  createSummariesDb(join(desktopDir, 'conversation_summaries.db'), [
    {
      id: 'sess-main-1',
      title: '主会话：多模型缓存诊断测试',
      lastModifiedIso: new Date(t0 + 12 * minMs).toISOString(),
      workspaceUris: JSON.stringify(['file:///Users/dev/GitHub/antigravity-chinese-helper']),
    },
    {
      id: 'sess-sub-1',
      title: '',
      lastModifiedIso: new Date(t0 + 3 * minMs).toISOString(),
      workspaceUris: '[]',
      agentName: 'verifier',
      parentId: 'sess-main-1',
      nestingDepth: 1,
    },
    {
      id: 'sess-yest',
      title: '昨日会话',
      lastModifiedIso: new Date(yesterday).toISOString(),
      workspaceUris: JSON.stringify(['file:///Users/dev/GitHub/antigravity-chinese-helper']),
    },
  ]);

  createSummariesDb(join(cliDir, 'conversation_summaries.db'), [
    {
      id: 'sess-cli-1',
      title: 'CLI 近期会话',
      lastModifiedIso: new Date(twentyDaysAgo).toISOString(),
      workspaceUris: JSON.stringify(['file:///Users/dev/GitHub/cli-project']),
    },
    {
      id: 'sess-cli-old',
      title: 'CLI 历史会话',
      lastModifiedIso: new Date(sixtyDaysAgo).toISOString(),
      workspaceUris: JSON.stringify(['file:///Users/dev/GitHub/legacy-repo']),
    },
  ]);

  return { root, dataDir, desktopDir, cliDir, anchor };
}

test('analytics-ledger: full metrics, 5 cold miss causes, background compaction, roles, streaks, and source/range filters', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger = createAnalyticsLedger({
    dataDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
  });

  // 1. Overview for today (desktop only has today activity: sess-main-1 + sess-sub-1)
  const todayOv = await ledger.getOverview({ range: 'today', source: 'all' });
  assert.equal(todayOv.range, 'today');
  assert.equal(todayOv.source, 'all');
  assert.equal(todayOv.heatmap.length, 364);
  assert.equal(todayOv.hourly.length, 24);
  assert.equal(todayOv.daily.length, 1);

  // sess-main-1 has 6 chat + 1 compaction = 7 requests; sess-sub-1 has 2 requests -> 9 requests total
  assert.equal(todayOv.kpis.sessions, 2);
  assert.equal(todayOv.kpis.requests, 9);
  assert.equal(todayOv.kpis.cacheWrite, 2000);
  // Check retry last-usage-wins: Turn 2 uncached must be 3000 (not 999999)
  // Uncached: main(20000+3000+26000+28000+12000+14000 + compaction 5000) + sub(10000+2000) = 120000
  assert.equal(todayOv.kpis.uncachedInput, 120000);
  // CacheRead: main(0+22000+0+0+0+0 + compaction 95000) + sub(0+10000) = 127000
  assert.equal(todayOv.kpis.cacheRead, 127000);
  assert.equal(todayOv.kpis.inputTokens, 120000 + 127000 + 2000);
  // Output: main(1000+1200+800+600+500+400 + compaction 2000) + sub(500+600) = 7600
  assert.equal(todayOv.kpis.outputTokens, 7600);
  // Thinking: main(300+500+200+100+100+50 + compaction 400) + sub(200+250) = 2100
  assert.equal(todayOv.kpis.thinkingTokens, 2100);
  assert.equal(todayOv.kpis.totalTokens, todayOv.kpis.inputTokens + todayOv.kpis.outputTokens);

  // All 5 cold-miss causes must be accurately attributed!
  // main: cold-start(1), ttl-expired(1), model-switch(1), compaction(1), prefix-change(1)
  // sub: cold-start(1)
  assert.deepEqual(todayOv.cacheAudit.coldMissByReason, {
    'cold-start': 2,
    'ttl-expired': 1,
    'model-switch': 1,
    compaction: 1,
    'prefix-change': 1,
  });
  assert.equal(todayOv.kpis.coldMissCount, 6);
  assert.ok(todayOv.cacheAudit.worstSessions.length >= 1);
  assert.ok(todayOv.cacheAudit.tips.length >= 1);

  // Streaks: today + yesterday -> currentStreak = 2, longestStreak = 2
  assert.equal(todayOv.kpis.currentStreak, 2);
  assert.equal(todayOv.kpis.longestStreak, 2);
  assert.equal(todayOv.kpis.activeDays, 1);
  // 52-week heatmap active days: today + yesterday + 20d ago + 60d ago = 4 active days
  assert.equal(todayOv.kpis.heatmapActiveDays, 4);
  assert.ok(todayOv.kpis.subagentShare > 0 && todayOv.kpis.subagentShare < 1);

  // Models must distinguish main / subagent / background roles
  const rolesSeen = new Set(todayOv.models.map(m => m.role));
  assert.ok(rolesSeen.has('main'));
  assert.ok(rolesSeen.has('subagent'));
  assert.ok(rolesSeen.has('background'));
  const neonMain = todayOv.models.find(m => m.model === 'Gemini Neon (High)' && m.role === 'main');
  assert.equal(neonMain.calls, 3);
  assert.equal(neonMain.retries, 1);

  // Subagent inherits root project name
  assert.equal(todayOv.projects[0].project, 'antigravity-chinese-helper');

  // 2. Range & Source filtering
  const ov30dAll = await ledger.getOverview({ range: '30d', source: 'all' });
  const ov30dCli = await ledger.getOverview({ range: '30d', source: 'cli' });
  const ov7dCli = await ledger.getOverview({ range: '7d', source: 'cli' });
  const ovAllCli = await ledger.getOverview({ range: 'all', source: 'cli' });

  assert.equal(ov30dAll.kpis.sessions, 4); // main + sub + yest + cli-1
  assert.equal(ov30dCli.kpis.sessions, 1); // cli-1 (20d ago)
  assert.equal(ov7dCli.kpis.sessions, 0);
  assert.equal(ovAllCli.kpis.sessions, 2); // cli-1 + cli-old
  assert.equal(ovAllCli.projects.length, 2);
});

test('analytics-ledger: listSessions tree aggregation, filters, and getSessionDetail drilldown', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });

  // Top-level list aggregates sess-sub-1 into sess-main-1
  const list30d = await ledger.listSessions({ range: '30d', source: 'all' });
  assert.equal(list30d.total, 3); // sess-main-1 (with 1 subagent), sess-yest, sess-cli-1
  const mainItem = list30d.items.find(i => i.id === 'sess-main-1');
  assert.ok(mainItem);
  assert.equal(mainItem.subagentCount, 1);
  assert.equal(mainItem.requests, 9);
  assert.equal(mainItem.coldMisses, 6);

  // Filter: has-subagents
  const withSubs = await ledger.listSessions({ range: '30d', filter: 'has-subagents' });
  assert.equal(withSubs.total, 1);
  assert.equal(withSubs.items[0].id, 'sess-main-1');

  // Filter: cold-miss
  const coldList = await ledger.listSessions({ range: '30d', filter: 'cold-miss' });
  assert.equal(coldList.total, 1);
  assert.equal(coldList.items[0].id, 'sess-main-1');

  // Search query matches subagent agentName
  const queryHit = await ledger.listSessions({ range: '30d', query: 'verifier' });
  assert.equal(queryHit.total, 1);
  assert.equal(queryHit.items[0].id, 'sess-main-1');

  // Session detail drilldown
  const detail = await ledger.getSessionDetail({ conversationId: 'sess-main-1', source: 'desktop' });
  assert.equal(detail.session.id, 'sess-main-1');
  assert.equal(detail.session.subagentCount, 1);
  assert.equal(detail.subagents.length, 1);
  assert.equal(detail.subagents[0].agentName, 'verifier');
  assert.equal(detail.requests.length, 9);
  const mainChatReq = detail.requests.find(r => r.role === 'main' && r.kind === 'chat');
  assert.ok(mainChatReq);
  assert.equal(mainChatReq.agentName, '');
  const compactionReq = detail.requests.find(r => r.kind === 'compaction');
  assert.ok(compactionReq);
  assert.equal(compactionReq.role, 'background');
  assert.equal(compactionReq.agentName, '');
  const subReq = detail.requests.find(r => r.role === 'subagent');
  assert.ok(subReq);
  assert.equal(subReq.agentName, 'verifier');
  assert.ok(detail.markdown.includes('主会话：多模型缓存诊断测试'));
  assert.ok(detail.markdown.includes('verifier'));
});

test('analytics-ledger: incremental disk cache persistence, privacy boundary, invalidation, and pruning', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const coldOv = await ledger1.getOverview({ range: '30d', source: 'all' });
  assert.equal(coldOv.kpis.sessions, 4);
  await ledger1.flush();

  // Cache file exists with 0o600 permissions and contains ZERO private prompt/step text
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');
  const st = statSync(cachePath);
  assert.equal(st.mode & 0o777, 0o600);
  const cacheBody = readFileSync(cachePath, 'utf8');
  assert.equal(cacheBody.includes('SUPER_SECRET_PROMPT_XYZ_999'), false);
  assert.equal(cacheBody.includes('PRIVATE_STEP_BODY_DO_NOT_STORE'), false);

  // Fresh ledger instance loads from disk cache
  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const warmOv = await ledger2.getOverview({ range: '30d', source: 'all' });
  assert.equal(warmOv.kpis.totalTokens, coldOv.kpis.totalTokens);

  // Modify one DB -> cache invalidates and picks up new request
  const yestPath = join(desktopDir, 'conversations', 'sess-yest.db');
  const yestDb = new DatabaseSync(yestPath);
  yestDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
    2,
    15,
    3,
    encodeStepMeta({ createdMs: anchor - 2000, generatedMs: anchor - 1000 }),
    Buffer.from('PRIVATE', 'utf8'),
  );
  yestDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [2],
      modelId: 1427,
      modelDisplayName: 'Gemini Carbon (High)',
      usage: { uncachedInput: 1000, cacheRead: 9000, outputTokens: 500, thinkingTokens: 100 },
    }),
  );
  yestDb.close();

  const updatedOv = await ledger2.getOverview({ range: '30d', source: 'all' });
  assert.equal(updatedOv.kpis.requests, coldOv.kpis.requests + 1);
  assert.equal(updatedOv.kpis.totalTokens, coldOv.kpis.totalTokens + 10500);

  // Delete a DB -> pruned from cache automatically
  unlinkSync(join(cliDir, 'conversations', 'sess-cli-1.db'));
  const prunedOv = await ledger2.getOverview({ range: '30d', source: 'cli' });
  assert.equal(prunedOv.kpis.sessions, 0);
});

test('mcp-server: JSON-RPC 2.0 SEP-1865 handshake, resources, entrypoints, and tools', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const htmlPath = join(root, 'mock-app.html');
  writeFileSync(htmlPath, '<!doctype html><html><body>Usage Hub</body></html>', 'utf8');

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const server = createMcpServer({ ledger, appHtmlPath: htmlPath });

  // initialize
  const initRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(initRes.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initRes.result.capabilities, { tools: {}, resources: {} });

  // notifications/initialized returns null
  const notifRes = await server.handleRequest({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(notifRes, null);

  // ping
  const pingRes = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes.result, {});

  // resources/list & resources/read
  const resList = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
  assert.equal(resList.result.resources[0].uri, APP_RESOURCE_URI);
  assert.equal(resList.result.resources[0].mimeType, APP_RESOURCE_MIME);

  const resRead = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  assert.equal(resRead.result.contents[0].mimeType, APP_RESOURCE_MIME);
  assert.equal(resRead.result.contents[0]._meta.ui.prefersBorder, false);
  assert.ok(resRead.result.contents[0].text.includes('Usage Hub'));

  // tools/list: verify entrypoints & app-only visibility
  const toolsList = await server.handleRequest({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
  const tools = toolsList.result.tools;
  assert.equal(tools.length, 7);
  const openTool = tools.find(tool => tool.name === 'open_usage_dashboard');
  assert.equal(openTool._meta.ui.resourceUri, APP_RESOURCE_URI);
  assert.equal(openTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
  for (const appToolName of [
    'get_analytics_overview',
    'list_analytics_sessions',
    'get_session_detail',
    'refresh_analytics_cache',
    'get_usage_prefs',
    'save_usage_prefs',
  ]) {
    const tool = tools.find(item => item.name === appToolName);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
  }

  // tools/call: open_usage_dashboard with empty {}
  const dashRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  assert.ok(dashRes.result.content[0].text.includes('Antigravity 本地用量与缓存概览'));
  assert.equal(dashRes.result.structuredContent.range, '30d');
  assert.ok(Buffer.byteLength(JSON.stringify(dashRes.result), 'utf8') < 1024 * 1024);

  // tools/call: list_analytics_sessions & get_session_detail & refresh_analytics_cache
  const listRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'list_analytics_sessions', arguments: { range: '30d', filter: 'has-subagents' } },
  });
  assert.equal(listRes.result.structuredContent.total, 1);

  const detailRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'get_session_detail', arguments: { conversationId: 'sess-main-1' } },
  });
  assert.equal(detailRes.result.structuredContent.session.id, 'sess-main-1');
  assert.equal(detailRes.result.structuredContent.requests.length, 9);

  const refreshRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'refresh_analytics_cache', arguments: { range: 'today' } },
  });
  assert.equal(refreshRes.result.structuredContent.range, 'today');

  // Unknown tool -> isError: true
  const errTool = await server.handleRequest({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'nonexistent_tool', arguments: {} },
  });
  assert.equal(errTool.result.isError, true);

  // Unknown method -> -32601
  const errMethod = await server.handleRequest({ jsonrpc: '2.0', id: 11, method: 'foo/bar' });
  assert.equal(errMethod.error.code, -32601);

  // P1 #4: JSON-RPC 2.0 strict validation & notification silence
  const errArray = await server.handleRequest([]);
  assert.equal(errArray.error.code, -32600);
  const errMissingMethod = await server.handleRequest({ jsonrpc: '2.0', id: 12 });
  assert.equal(errMissingMethod.error.code, -32600);
  assert.equal(errMissingMethod.id, 12);
  const notifPing = await server.handleRequest({ jsonrpc: '2.0', method: 'ping' });
  assert.equal(notifPing, null);
  const notifTools = await server.handleRequest({ jsonrpc: '2.0', method: 'tools/list' });
  assert.equal(notifTools, null);

  // P2 #7: explicit appHtmlPath takes precedence over USAGE_HUB_APP_HTML env var
  const prevEnv = process.env.USAGE_HUB_APP_HTML;
  process.env.USAGE_HUB_APP_HTML = join(root, 'should-not-be-used.html');
  try {
    const resRead2 = await server.handleRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'resources/read',
      params: { uri: APP_RESOURCE_URI },
    });
    assert.ok(resRead2.result.contents[0].text.includes('Usage Hub'));
  } finally {
    if (prevEnv === undefined) delete process.env.USAGE_HUB_APP_HTML;
    else process.env.USAGE_HUB_APP_HTML = prevEnv;
  }

  // P1 #2: open_usage_dashboard enforces byte budget cap
  const tightServer = createMcpServer({ ledger, appHtmlPath: htmlPath, maxDashboardBytes: 2500 });
  const cappedRes = await tightServer.handleRequest({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: { range: '90d' } },
  });
  assert.ok(cappedRes.result.structuredContent.daily.length <= 30);
  assert.ok(cappedRes.result.content[0].text.includes('1 MiB'));
});

test('regression P0 & P1 #5: stdio >64 KiB resources/read flushes without truncation and bin/start-server works through symlink', async t => {
  const { root, dataDir, desktopDir, cliDir } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bigHtmlPath = join(root, 'big-app.html');
  const filler = 'x'.repeat(260 * 1024);
  writeFileSync(bigHtmlPath, `<!doctype html><html><body>${filler}</body></html>`, 'utf8');

  // Create a symlink to bin/start-server inside tmpdir to test physical path resolution
  const linkDir = join(root, 'symlink-bin');
  mkdirSync(linkDir, { recursive: true });
  const realStartServer = resolve('plugins/antigravity-usage-hub/bin/start-server');
  const linkedStartServer = join(linkDir, 'start-server-link');
  symlinkSync(realStartServer, linkedStartServer);

  const runStdio = (cmd, args, env, inputLines) =>
    new Promise((resolveRun, rejectRun) => {
      const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', rejectRun);
      child.on('close', code => resolveRun({ code, stdout, stderr }));
      child.stdin.end(`${inputLines.join('\n')}\n`);
    });

  const env = {
    ...process.env,
    USAGE_HUB_APP_HTML: bigHtmlPath,
    USAGE_HUB_DESKTOP_DIR: desktopDir,
    USAGE_HUB_CLI_DIR: cliDir,
  };

  const res = await runStdio(
    linkedStartServer,
    [`--data_dir=${dataDir}`],
    env,
    [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: APP_RESOURCE_URI } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    ],
  );

  assert.equal(res.code, 0, `stderr: ${res.stderr}`);
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 3, 'notifications must not produce responses, and all 3 responses must flush');
  const readMsg = JSON.parse(lines[1]);
  assert.equal(readMsg.id, 2);
  assert.ok(readMsg.result.contents[0].text.length > 260 * 1024);
  const pingMsg = JSON.parse(lines[2]);
  assert.equal(pingMsg.id, 3);
});

test('regression P1 #6, #7 & P2 #2, #3, #4: step timestamp fault tolerance, intentOnly checkpoint, cross-source isolation, cacheWrite cold-miss, and summary role invalidation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const anchor = new Date(2026, 11, 26, 16, 0, 0, 0).getTime();
  const t0 = anchor - 10 * 60 * 1000;

  // 1. Desktop session with:
  // - Step 1 (non-15/23 step_type=99) to test fallback timestamp query
  // - Step 2 (step_type=23, status=3, intentOnly=1) + corrupt timestamp field 7 (0-byte) + valid created + valid field 9 usage
  // - Step 3 (step_type=15): cacheWrite=5000 + uncachedInput=500 + cacheRead=500 (hitRate < 0.2 -> must detect coldMiss as prefix-change, NOT compaction!)
  const dbPath = join(desktopDir, 'conversations', 'shared-id.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('t-1', 'shared-id');
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(encodeIdentityBlob());

  // Step 1: step_type=99 (fallback timestamp lookup!)
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    1,
    99,
    3,
    encodeStepMeta({ createdMs: t0 - 1000, generatedMs: t0 }),
    Buffer.alloc(0),
  );

  // Step 2: step_type=23 intentOnly=1, with 0-byte generatedMs (field 7) + valid createdMs (field 1) + valid usage (field 9)
  const badAndGoodMeta = Buffer.concat([
    fieldBytes(1, encodeDurationOrTimestampMs(t0 + 60_000)),
    fieldBytes(7, Buffer.alloc(0)), // empty 0-byte Timestamp -> readTimestampMs returns 0, must NOT short-circuit!
    fieldBytes(9, encodeUsage({ modelId: 1532, uncachedInput: 1000, cacheRead: 9000, outputTokens: 200 })),
  ]);
  const intentOnlyPayload = fieldBytes(30, Buffer.concat([fieldVarint(1, 1), fieldVarint(9, 1)]));
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(2, 23, 3, badAndGoodMeta, intentOnlyPayload);

  // Step 3: step_type=15, 2 minutes after Step 1
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    3,
    15,
    3,
    encodeStepMeta({ createdMs: t0 + 119_000, generatedMs: t0 + 120_000 }),
    Buffer.alloc(0),
  );

  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      stepIndices: [1],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 10000, cacheRead: 0, outputTokens: 300 },
    }),
  );
  // Turn 2: uncachedInput=500 + cacheWrite=5000 + cacheRead=500 => hitRate = 500/6000 = 0.083 < 0.2, uncached+cacheWrite=5500 >= 4000
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [3],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 500, cacheWrite: 5000, cacheRead: 500, outputTokens: 300 },
    }),
  );
  db.close();

  // 2. CLI subagent whose parentId collides with Desktop's 'shared-id'
  createConversationDb(join(cliDir, 'conversations', 'cli-orphan-child.db'), {
    cascadeId: 'cli-orphan-child',
    identity: { parent: 'shared-id', subagent: true },
    steps: [{ idx: 1, stepType: 15, tsMs: t0 + 30_000 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1319,
        modelDisplayName: 'Gemini 3.8 Flash (Medium)',
        usage: { uncachedInput: 5000, cacheRead: 0, outputTokens: 200 },
      },
    ],
  });

  // 3. Summary DB with timezone-less UTC timestamp for Desktop
  createSummariesDb(join(desktopDir, 'conversation_summaries.db'), [
    {
      id: 'shared-id',
      title: 'Desktop Parent',
      lastModifiedIso: '2026-12-26 08:00:00', // UTC without Z
      workspaceUris: JSON.stringify(['file:///Users/dev/proj-a']),
    },
  ]);

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });

  // Cross-source isolation: CLI listSessions must NOT return Desktop session
  const cliList = await ledger.listSessions({ range: '30d', source: 'cli' });
  assert.equal(cliList.total, 1);
  assert.equal(cliList.items[0].source, 'cli');
  assert.equal(cliList.items[0].id, 'cli-orphan-child');

  // Desktop detail must NOT merge CLI child; step 1 fallback timestamp & step 2 usage survive;
  // Turn 2 is coldMiss with 'prefix-change' (NOT 'compaction' because step 2 was intentOnly=1)
  const detail = await ledger.getSessionDetail({ conversationId: 'shared-id', source: 'desktop' });
  assert.equal(detail.subagents.length, 0);
  assert.equal(detail.requests.length, 3);
  assert.equal(detail.requests[0].tsMs, t0);
  const compReq = detail.requests.find(r => r.kind === 'compaction');
  assert.ok(compReq);
  assert.equal(compReq.tsMs, t0 + 60_000);
  const turn2 = detail.requests[2];
  assert.equal(turn2.coldMiss, true);
  assert.equal(turn2.missReason, 'prefix-change');

  // P2 #3: Updating summaries.db to mark 'shared-id' as background agent 'monitor' invalidates cached role!
  const sumDb = new DatabaseSync(join(desktopDir, 'conversation_summaries.db'));
  sumDb.prepare("UPDATE conversation_summaries SET agent_name = 'monitor' WHERE conversation_id = 'shared-id'").run();
  sumDb.close();

  const ovAfterRoleChange = await ledger.getOverview({ range: '30d', source: 'desktop' });
  assert.ok(ovAfterRoleChange.models.every(m => m.role === 'background'));
});

test('perf regression: v3 compact disk cache omits sparse zeros and roundtrips identically across ranges & sources', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stripVolatile = ov => {
    const { generatedAt, scanMs, ...rest } = ov;
    return rest;
  };

  const coldLedger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const coldToday = stripVolatile(await coldLedger.getOverview({ range: 'today', source: 'all' }));
  const cold30d = stripVolatile(await coldLedger.getOverview({ range: '30d', source: 'all' }));
  const coldAll = stripVolatile(await coldLedger.getOverview({ range: 'all', source: 'all' }));
  const coldCli = stripVolatile(await coldLedger.getOverview({ range: 'all', source: 'cli' }));
  const coldList = await coldLedger.listSessions({ range: 'all', source: 'all', limit: 50 });
  await coldLedger.flush();

  // Verify on-disk v4 compact schema
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');
  const rawDisk = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.equal(rawDisk.version, 4);
  assert.ok(Array.isArray(rawDisk.modelTable) && rawDisk.modelTable.length >= 4);
  assert.ok(Array.isArray(rawDisk.toolTable));
  assert.ok(Array.isArray(rawDisk.entries) && rawDisk.entries.length === 5);
  assert.ok(rawDisk.sources?.desktop?.dirMtimeNs);
  assert.equal(rawDisk.sources?.desktop?.fileCount, 3);
  assert.equal(rawDisk.sources?.cli?.fileCount, 2);

  // Sparse zero fields must be omitted on disk (e.g. sess-yest has 0 coldMisses, 0 cacheWrite, 0 retries, 0 tool calls)
  const yestEntry = rawDisk.entries.find(e => e.id === 'sess-yest');
  assert.ok(yestEntry);
  const yestDay = Object.values(yestEntry.d)[0];
  assert.equal(Object.hasOwn(yestDay, 'mr'), false, 'zero coldMisses day must omit missReasons');
  assert.equal(Object.hasOwn(yestDay, 'r'), false, 'redundant day totals must be omitted on disk');
  assert.equal(Object.hasOwn(yestDay, 'tl'), false, 'zero-tool day must omit tools');
  assert.equal(Object.hasOwn(yestDay, 'rl'), false, 'zero-loop day must omit retryLoops');
  assert.equal(Object.hasOwn(yestDay, 'te'), false, 'zero toolExecMs day must omit te');
  const yestModelTuple = Object.values(yestDay.m)[0];
  assert.ok(yestModelTuple.length <= 12, 'trailing zero overthinkSteps must be trimmed from model tuple');

  // Fresh ledger instance deserializes v3 cache and matches cold results identically
  const warmLedger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  assert.deepEqual(stripVolatile(await warmLedger.getOverview({ range: 'today', source: 'all' })), coldToday);
  assert.deepEqual(stripVolatile(await warmLedger.getOverview({ range: '30d', source: 'all' })), cold30d);
  assert.deepEqual(stripVolatile(await warmLedger.getOverview({ range: 'all', source: 'all' })), coldAll);
  assert.deepEqual(stripVolatile(await warmLedger.getOverview({ range: 'all', source: 'cli' })), coldCli);
  assert.deepEqual(await warmLedger.listSessions({ range: 'all', source: 'all', limit: 50 }), coldList);
});

test('perf regression: memory TTL reuse, overview memoization, summary invalidation, and forceRefresh bypass', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger = createAnalyticsLedger({
    dataDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
    memoryTtlMs: 2500,
  });

  const ov1 = await ledger.getOverview({ range: '30d', source: 'all' });
  assert.equal(ov1.kpis.sessions, 4);

  // Immediate repeat & view switch hit in-memory hydrated graph (scanMs === 0)
  const ov2 = await ledger.getOverview({ range: '30d', source: 'all' });
  assert.equal(ov2.scanMs, 0);
  assert.deepEqual(ov2.kpis, ov1.kpis);

  const ovAll = await ledger.getOverview({ range: 'all', source: 'all' });
  assert.equal(ovAll.scanMs, 0);
  assert.equal(ovAll.kpis.sessions, 5);

  // Update summaries.db title -> immediately penetrates memory TTL without waiting 2.5s
  const sumDb = new DatabaseSync(join(desktopDir, 'conversation_summaries.db'));
  sumDb.prepare("UPDATE conversation_summaries SET title = '标题已实时刷新' WHERE conversation_id = 'sess-main-1'").run();
  sumDb.close();

  const listAfterSummary = await ledger.listSessions({ range: '30d', source: 'desktop' });
  const mainAfterSummary = listAfterSummary.items.find(i => i.id === 'sess-main-1');
  assert.equal(mainAfterSummary?.title, '标题已实时刷新');

  // forceRefresh penetrates memory TTL and rebuilds cache even when disk cache is deleted
  await ledger.flush();
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');
  unlinkSync(cachePath);
  const ovForced = await ledger.getOverview({ range: '30d', source: 'all', forceRefresh: true });
  assert.equal(ovForced.kpis.totalTokens, ov1.kpis.totalTokens);
  await ledger.flush();
  assert.ok(statSync(cachePath).size > 0, 'forceRefresh must regenerate disk cache');
});

test('perf regression: multi-core worker_threads pool (>=24 DBs) matches single-thread scan byte-for-byte & handles minimal schema fallback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-workers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  const dataDirWorkers = join(root, 'data-workers');
  const dataDirSingle = join(root, 'data-single');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const anchor = new Date(2026, 11, 26, 18, 0, 0, 0).getTime();
  const minMs = 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const summaryRowsDesktop = [];
  const summaryRowsCli = [];

  // Create 30 synthetic DBs (20 desktop + 10 cli), including subagents, compaction, retries, and 1 minimal-schema DB
  for (let i = 0; i < 29; i++) {
    const isCli = i >= 19;
    const targetDir = isCli ? cliDir : desktopDir;
    const id = `${isCli ? 'cli' : 'desk'}-batch-${String(i).padStart(2, '0')}`;
    const baseTs = anchor - (i % 12) * dayMs - (i + 1) * minMs;
    const isSub = i > 0 && i % 5 === 0 && !isCli;
    const parentId = isSub ? 'desk-batch-00' : null;
    const steps = [
      { idx: 1, stepType: 15, tsMs: baseTs },
      { idx: 2, stepType: 15, tsMs: baseTs + 2 * minMs },
    ];
    if (i % 4 === 0) {
      steps.push({
        idx: 3,
        stepType: 23,
        tsMs: baseTs + 3 * minMs,
        usage: { modelId: 1437, uncachedInput: 1200 + i * 10, cacheRead: 18000, outputTokens: 300, thinkingTokens: 50 },
      });
    }
    createConversationDb(join(targetDir, 'conversations', `${id}.db`), {
      cascadeId: id,
      identity: isSub ? { parent: parentId, subagent: true } : {},
      steps,
      genRows: [
        {
          stepIndices: [1],
          modelId: i % 2 === 0 ? 1532 : 1427,
          modelDisplayName: i % 2 === 0 ? 'Gemini Neon (High)' : 'Gemini Carbon (High)',
          usage: { uncachedInput: 8000 + i * 100, cacheRead: 0, cacheWrite: i % 3 === 0 ? 500 : 0, outputTokens: 400 + i * 10, thinkingTokens: 100 },
          ttftMs: 900 + i * 20,
          streamingMs: 2000 + i * 30,
          explicitRetries: i % 7 === 0 ? 1 : 0,
        },
        {
          stepIndices: [2],
          modelId: i % 2 === 0 ? 1532 : 1427,
          modelDisplayName: i % 2 === 0 ? 'Gemini Neon (High)' : 'Gemini Carbon (High)',
          usage: { uncachedInput: 1500, cacheRead: 15000 + i * 200, outputTokens: 500, thinkingTokens: 120 },
          ttftMs: 700 + i * 10,
          streamingMs: 1800,
        },
      ],
    });
    const row = {
      id,
      title: isSub ? '' : `Batch Session #${i}`,
      lastModifiedIso: new Date(baseTs + 3 * minMs).toISOString(),
      workspaceUris: JSON.stringify([`file:///Users/dev/proj-${i % 3}`]),
      agentName: isSub ? `worker-${i}` : '',
      parentId: parentId || '',
      nestingDepth: isSub ? 1 : 0,
    };
    if (isCli) summaryRowsCli.push(row);
    else summaryRowsDesktop.push(row);
  }

  // 30th DB: minimal steps table WITHOUT status/step_payload to test no-such-column fallback inside workers!
  const minDbPath = join(desktopDir, 'conversations', 'desk-minimal-schema.db');
  const minDb = new DatabaseSync(minDbPath);
  minDb.exec(`
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  minDb.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(
    1,
    15,
    encodeStepMeta({ createdMs: anchor - 5000, generatedMs: anchor - 4000 }),
  );
  minDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      stepIndices: [1],
      modelId: 1319,
      modelDisplayName: 'Gemini 3.8 Flash (Medium)',
      usage: { uncachedInput: 4000, cacheRead: 16000, outputTokens: 250, thinkingTokens: 0 },
    }),
  );
  minDb.close();

  createSummariesDb(join(desktopDir, 'conversation_summaries.db'), summaryRowsDesktop);
  createSummariesDb(join(cliDir, 'conversation_summaries.db'), summaryRowsCli);

  const workerLedger = createAnalyticsLedger({
    dataDir: dataDirWorkers,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
    workerThreshold: 24,
  });
  const singleLedger = createAnalyticsLedger({
    dataDir: dataDirSingle,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
    workerThreshold: Infinity,
  });

  const stripVolatile = ov => {
    const { generatedAt, scanMs, ...rest } = ov;
    return rest;
  };

  const workerOv = stripVolatile(await workerLedger.getOverview({ range: 'all', source: 'all' }));
  const singleOv = stripVolatile(await singleLedger.getOverview({ range: 'all', source: 'all' }));
  assert.equal(workerOv.kpis.sessions, 30);
  assert.deepEqual(workerOv, singleOv);

  const workerList = await workerLedger.listSessions({ range: 'all', source: 'all', limit: 200 });
  const singleList = await singleLedger.listSessions({ range: 'all', source: 'all', limit: 200 });
  assert.deepEqual(workerList, singleList);

  // Serialized entries & modelTable must be byte-for-byte identical between worker pool and single-thread
  await Promise.all([workerLedger.flush(), singleLedger.flush()]);
  const wCache = JSON.parse(readFileSync(join(dataDirWorkers, 'analytics-ledger-cache.json'), 'utf8'));
  const sCache = JSON.parse(readFileSync(join(dataDirSingle, 'analytics-ledger-cache.json'), 'utf8'));
  assert.equal(JSON.stringify(wCache.modelTable), JSON.stringify(sCache.modelTable));
  assert.equal(JSON.stringify(wCache.entries), JSON.stringify(sCache.entries));
});

test('perf regression: hot-subset incremental detection catches WAL writes, summary step_count updates, and ignores 0-byte WALs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-hotsubset-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const oldTs = nowMs - 10 * dayMs;
  const hotTs = nowMs - 10 * 60 * 1000;

  // Cold DB (10 days old) + Hot WAL-mode DB (10 minutes old)
  const coldDbPath = join(desktopDir, 'conversations', 'sess-cold.db');
  const hotDbPath = join(desktopDir, 'conversations', 'sess-hot.db');

  createConversationDb(coldDbPath, {
    cascadeId: 'sess-cold',
    steps: [{ idx: 1, stepType: 15, tsMs: oldTs }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 5000, cacheRead: 25000, outputTokens: 500, thinkingTokens: 100 },
      },
    ],
  });
  // Backdate coldDb mtime to 10 days ago so it falls outside the 48h hot window
  const oldDate = new Date(oldTs);
  utimesSync(coldDbPath, oldDate, oldDate);

  createConversationDb(hotDbPath, {
    cascadeId: 'sess-hot',
    steps: [{ idx: 1, stepType: 15, tsMs: hotTs }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 4000, cacheRead: 20000, outputTokens: 400, thinkingTokens: 50 },
      },
    ],
  });
  // Put hotDb in WAL mode so subsequent writes touch -wal without changing conversations/ dirMtimeNs
  const walSetup = new DatabaseSync(hotDbPath);
  walSetup.exec('PRAGMA journal_mode = WAL;');
  walSetup.close();
  // Create a 0-byte -wal file for coldDb to verify 0-byte WAL does not break stamp equivalence
  writeFileSync(`${coldDbPath}-wal`, Buffer.alloc(0));

  const sumPath = join(desktopDir, 'conversation_summaries.db');
  const sumDb = new DatabaseSync(sumPath);
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      last_modified_time TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      not_fully_idle INTEGER NOT NULL DEFAULT 0
    );
  `);
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'sess-cold', 'Cold Session', new Date(oldTs).toISOString(), '[]', '', '', 0, 1, 0,
  );
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'sess-hot', 'Hot Session', new Date(hotTs).toISOString(), '[]', '', '', 0, 1, 0,
  );
  sumDb.close();

  // Initial scan builds v3 cache with dirMtimeNs & lastFullSweepMs
  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir });
  const ov1 = await ledger1.getOverview({ range: '30d', source: 'desktop' });
  await ledger1.flush();
  assert.equal(ov1.kpis.requests, 2);
  const baseTokens = ov1.kpis.totalTokens;

  // Keep a writer handle open in WAL mode and append a new request WITHOUT updating summaries.db or dirMtimeNs
  const hotWriter = new DatabaseSync(hotDbPath);
  hotWriter.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    2,
    15,
    3,
    encodeStepMeta({ createdMs: nowMs - 2000, generatedMs: nowMs - 1000 }),
    Buffer.alloc(0),
  );
  hotWriter.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [2],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 2000, cacheRead: 18000, outputTokens: 300, thinkingTokens: 50 },
    }),
  );

  // Fresh ledger instance uses hot-subset fast path and MUST detect the WAL write on sess-hot
  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir });
  const ov2 = await ledger2.getOverview({ range: '30d', source: 'desktop' });
  await ledger2.flush();
  hotWriter.close();
  assert.equal(ov2.kpis.requests, 3);
  assert.equal(ov2.kpis.totalTokens, baseTokens + 20300);

  // Now update coldDb + bump its step_count in summaries.db while keeping coldDb's mtime >48h old
  // (a different timestamp 5s later than oldDate) -> hot-subset detects it via summarySig!
  const coldWriter = new DatabaseSync(coldDbPath);
  coldWriter.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    2,
    15,
    3,
    encodeStepMeta({ createdMs: oldTs + 5000, generatedMs: oldTs + 6000 }),
    Buffer.alloc(0),
  );
  coldWriter.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [2],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 1000, cacheRead: 9000, outputTokens: 200, thinkingTokens: 0 },
    }),
  );
  coldWriter.close();
  const oldDatePlus5s = new Date(oldTs + 5000);
  utimesSync(coldDbPath, oldDatePlus5s, oldDatePlus5s);

  const sumUpd = new DatabaseSync(sumPath);
  sumUpd.prepare("UPDATE conversation_summaries SET step_count = 2 WHERE conversation_id = 'sess-cold'").run();
  sumUpd.close();

  const ledger3 = createAnalyticsLedger({ dataDir, desktopDir, cliDir });
  const ov3 = await ledger3.getOverview({ range: '30d', source: 'desktop' });
  assert.equal(ov3.kpis.requests, 4);
  assert.equal(ov3.kpis.totalTokens, baseTokens + 20300 + 10200);
});

test('review P1 #1 & #2 + P2 #5: start-server rejects unflagged v22.5/v23.3 stubs, summary-announced new DB bypasses fast-skip, and concurrent scans deduplicate', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. P1 #1: fake node stubs returning v22.5.0, v22.08.0 (leading zero), and v23.3.0 that lack unflagged node:sqlite
  // must NOT short-circuit to success; start-server must fall through to a real working node!
  const stubDir = join(root, 'stubs');
  mkdirSync(stubDir, { recursive: true });
  const startServerPath = resolve('plugins/antigravity-usage-hub/bin/start-server');

  for (const fakeVer of ['v22.5.0', 'v22.08.0', 'v23.3.0', 'v20.19.0']) {
    const stubPath = join(stubDir, `fake-node-${fakeVer}`);
    const probeLog = join(stubDir, `probe-${fakeVer}.log`);
    writeFileSync(
      stubPath,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "--version" ]]; then
  echo "${fakeVer}"
  exit 0
fi
echo "probed" >> "${probeLog}"
exit 1
`,
      'utf8',
    );
    chmodSync(stubPath, 0o755);

    const out = await new Promise((resolveRun, rejectRun) => {
      const child = spawn('bash', [startServerPath, `--data_dir=${dataDir}`, `--desktop_dir=${desktopDir}`, `--cli_dir=${cliDir}`], {
        env: { ...process.env, ANTIGRAVITY_HELPER_NODE: stubPath },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', c => { stdout += c.toString('utf8'); });
      child.stderr.on('data', c => { stderr += c.toString('utf8'); });
      child.on('error', rejectRun);
      child.on('close', code => resolveRun({ code, stdout, stderr }));
      child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })}\n`);
    });

    assert.equal(out.code, 0, `${fakeVer} stub should fall back cleanly, stderr: ${out.stderr}`);
    const parsed = JSON.parse(out.stdout.trim());
    assert.deepEqual(parsed.result, {});
    if (fakeVer === 'v20.19.0') {
      assert.equal(statSync(probeLog, { throwIfNoEntry: false }), undefined, 'v20.x must be rejected before ESM probe');
    } else {
      assert.ok(statSync(probeLog, { throwIfNoEntry: false }), `${fakeVer} must fall through to actual ESM probe`);
    }
  }

  // 2. P2 #5: concurrent getOverview + listSessions on cold cache share in-flight scan cleanly
  const concDataDir = join(root, 'conc-data');
  const concLedger = createAnalyticsLedger({ dataDir: concDataDir, desktopDir, cliDir, nowFn: () => anchor });
  const [ovConc, listConc] = await Promise.all([
    concLedger.getOverview({ range: '30d', source: 'all' }),
    concLedger.listSessions({ range: '30d', source: 'all', limit: 50 }),
  ]);
  await concLedger.flush();
  assert.equal(ovConc.kpis.sessions, 4);
  assert.equal(listConc.total, 3);

  // 3. P1 #2: new DB added alongside a summaries.db row is detected even if conversations/ dirMtimeNs matches cached value
  const deskConvDir = join(desktopDir, 'conversations');
  const origDirStat = statSync(deskConvDir);
  createConversationDb(join(deskConvDir, 'sess-concurrent-new.db'), {
    cascadeId: 'sess-concurrent-new',
    steps: [{ idx: 1, stepType: 15, tsMs: anchor - 5 * 60 * 1000 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 3000, cacheRead: 12000, outputTokens: 400, thinkingTokens: 50 },
      },
    ],
  });
  // Artificially force cache dirMtimeNs to match current dirMtimeNs (simulating stale post-scan overwrite)
  const cachePath = join(concDataDir, 'analytics-ledger-cache.json');
  const diskCache = JSON.parse(readFileSync(cachePath, 'utf8'));
  diskCache.sources.desktop.dirMtimeNs = String(statSync(deskConvDir, { bigint: true }).mtimeNs);
  writeFileSync(cachePath, JSON.stringify(diskCache), 'utf8');

  const sumDb = new DatabaseSync(join(desktopDir, 'conversation_summaries.db'));
  sumDb.prepare(`
    INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, agent_name, parent_conversation_id, nesting_depth)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('sess-concurrent-new', '并发新建会话', new Date(anchor - 5 * 60 * 1000).toISOString(), '[]', '', '', 0);
  sumDb.close();
  void origDirStat;

  const freshLedger = createAnalyticsLedger({ dataDir: concDataDir, desktopDir, cliDir, nowFn: () => anchor });
  const ovWithNew = await freshLedger.getOverview({ range: '30d', source: 'desktop' });
  assert.equal(ovWithNew.kpis.sessions, 4, 'new session announced in summaries.db must bypass fast-skip readdir');
});

test('turbo perf: 52-week (364-day) heatmap boundaries and heatmapActiveDays calculation', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dayMs = 24 * 60 * 60 * 1000;
  // Add a session 200 days ago (inside 364d, outside legacy 112d) and one 400 days ago (outside 364d)
  const ts200 = anchor - 200 * dayMs;
  const ts400 = anchor - 400 * dayMs;
  createConversationDb(join(desktopDir, 'conversations', 'sess-200d.db'), {
    cascadeId: 'sess-200d',
    steps: [{ idx: 1, stepType: 15, tsMs: ts200 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 5000, cacheRead: 15000, outputTokens: 500, thinkingTokens: 100 },
      },
    ],
  });
  createConversationDb(join(desktopDir, 'conversations', 'sess-400d.db'), {
    cascadeId: 'sess-400d',
    steps: [{ idx: 1, stepType: 15, tsMs: ts400 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 2000, cacheRead: 8000, outputTokens: 300, thinkingTokens: 50 },
      },
    ],
  });

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const ov = await ledger.getOverview({ range: '30d', source: 'all' });
  await ledger.flush();

  assert.equal(ov.heatmap.length, 364);
  // Active days inside 364d: today, yesterday, 20d ago, 60d ago, 200d ago = 5 (400d ago excluded)
  assert.equal(ov.kpis.heatmapActiveDays, 5);
  const nonZeroCells = ov.heatmap.filter(c => c.requests > 0 || c.totalTokens > 0);
  assert.equal(nonZeroCells.length, 5);
  for (const cell of ov.heatmap) {
    assert.equal(typeof cell.date, 'string');
    assert.equal(typeof cell.totalTokens, 'number');
    assert.equal(typeof cell.requests, 'number');
    assert.ok(cell.level >= 0 && cell.level <= 4);
  }
  const expected200Date = (() => {
    const d = new Date(anchor);
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 200);
    return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  })();
  const cell200 = ov.heatmap.find(c => c.date === expected200Date);
  assert.ok(cell200, '200-day-old date must exist in 364-day heatmap');
  assert.equal(cell200.requests, 1);
  assert.equal(cell200.totalTokens, 20500);
  assert.ok(cell200.level >= 1);
  // Ensure 364-day payload remains well under 900 KiB MCP budget
  assert.ok(Buffer.byteLength(JSON.stringify(ov), 'utf8') < 100 * 1024);
});

test('turbo perf: async non-blocking cache flush & ledger.flush() persistence without temp remnants', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');

  // getOverview resolves immediately without blocking on writeJsonAtomic
  const ov = await ledger.getOverview({ range: '30d', source: 'all' });
  assert.equal(ov.kpis.sessions, 4);
  assert.equal(ov.stale, false);
  assert.equal(ov.dirtyCount, 0);
  // Immediately after getOverview resolves, async flush is still queued on setImmediate
  assert.equal(statSync(cachePath, { throwIfNoEntry: false }), undefined, 'disk flush must not block getOverview');

  // Calling flush() guarantees persistence on disk with 0o600 permissions and zero .tmp leftovers
  await ledger.flush();
  const st = statSync(cachePath);
  assert.ok(st.size > 0);
  assert.equal(st.mode & 0o777, 0o600);
  const filesInData = readdirSync(dataDir);
  assert.deepEqual(filesInData, ['analytics-ledger-cache.json']);
});

test('turbo perf: fastFirst Stale-While-Revalidate (>2 dirty DBs & >8 MiB DB) and inFlightScan deduplication', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  // 1. Cold empty cache: fastFirst: true must NOT return empty stale overview
  const coldFast = await ledger1.getOverview({ range: '30d', source: 'all', fastFirst: true });
  assert.equal(coldFast.stale, false);
  assert.equal(coldFast.dirtyCount, 0);
  assert.equal(coldFast.kpis.sessions, 4);
  const baseTokens = coldFast.kpis.totalTokens;
  await ledger1.flush();

  // 2. Small dirty batch (<= 2 DBs and <= 8 MiB): fastFirst: true scans synchronously -> stale: false
  createConversationDb(join(desktopDir, 'conversations', 'sess-small-1.db'), {
    cascadeId: 'sess-small-1',
    steps: [{ idx: 1, stepType: 15, tsMs: anchor - 5000 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 1000, cacheRead: 9000, outputTokens: 200, thinkingTokens: 50 },
      },
    ],
  });
  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  const smallFast = await ledger2.getOverview({ range: '30d', source: 'all', fastFirst: true });
  assert.equal(smallFast.stale, false);
  assert.equal(smallFast.dirtyCount, 0);
  assert.equal(smallFast.kpis.sessions, 5);
  assert.equal(smallFast.kpis.totalTokens, baseTokens + 10200);
  await ledger2.flush();

  // 3. Large dirty count (> 2 DBs): fastFirst: true returns stale: true immediately, background inFlightScan updates
  for (let i = 1; i <= 4; i++) {
    createConversationDb(join(desktopDir, 'conversations', `sess-swarm-${i}.db`), {
      cascadeId: `sess-swarm-${i}`,
      steps: [{ idx: 1, stepType: 15, tsMs: anchor - i * 1000 }],
      genRows: [
        {
          stepIndices: [1],
          modelId: 1532,
          modelDisplayName: 'Gemini Neon (High)',
          usage: { uncachedInput: 1000, cacheRead: 4000, outputTokens: 100, thinkingTokens: 20 },
        },
      ],
    });
  }
  const ledger3 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  await ledger3.warmUp();
  const staleOv = await ledger3.getOverview({ range: '30d', source: 'all', fastFirst: true });
  assert.equal(staleOv.stale, true);
  assert.equal(staleOv.dirtyCount, 4);
  assert.equal(staleOv.kpis.sessions, 5, 'stale response serves warm cache immediately');

  // Immediate follow-up with fastFirst: false seamlessly awaits the same background inFlightScan
  const freshOv = await ledger3.getOverview({ range: '30d', source: 'all', fastFirst: false });
  assert.equal(freshOv.stale, false);
  assert.equal(freshOv.dirtyCount, 0);
  assert.equal(freshOv.kpis.sessions, 9);
  assert.equal(freshOv.kpis.totalTokens, smallFast.kpis.totalTokens + 4 * 5100);
  await ledger3.flush();

  // 4. Single dirty DB > 8 MiB: fastFirst: true also triggers stale: true
  const bigDbPath = join(desktopDir, 'conversations', 'sess-huge-1.db');
  const bigDb = new DatabaseSync(bigDbPath);
  bigDb.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  bigDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('t-huge', 'sess-huge-1');
  bigDb.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(encodeIdentityBlob());
  bigDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    1,
    15,
    3,
    encodeStepMeta({ createdMs: anchor - 2000, generatedMs: anchor - 1000 }),
    Buffer.alloc(9 * 1024 * 1024, 0x41), // 9 MiB step payload -> DB > 8 MiB
  );
  bigDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      stepIndices: [1],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 3000, cacheRead: 7000, outputTokens: 500, thinkingTokens: 100 },
    }),
  );
  bigDb.close();

  const ledger4 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  const bigStale = await ledger4.getOverview({ range: '30d', source: 'all', fastFirst: true });
  assert.equal(bigStale.stale, true);
  assert.equal(bigStale.dirtyCount, 1);
  const bigFresh = await ledger4.getOverview({ range: '30d', source: 'all', fastFirst: false });
  assert.equal(bigFresh.stale, false);
  assert.equal(bigFresh.kpis.sessions, 10);
  assert.equal(bigFresh.kpis.totalTokens, freshOv.kpis.totalTokens + 10500);
  await ledger4.flush();
});

test('turbo perf: active DB fast-skip on non-LLM step writes and re-scan on gen_metadata / checkpoint updates', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-fastskip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const nowMs = Date.now();
  const dbPath = join(desktopDir, 'conversations', 'sess-active.db');
  createConversationDb(dbPath, {
    cascadeId: 'sess-active',
    steps: [{ idx: 1, stepType: 15, tsMs: nowMs - 60_000 }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1532,
        modelDisplayName: 'Gemini Neon (High)',
        usage: { uncachedInput: 4000, cacheRead: 16000, outputTokens: 500, thinkingTokens: 100 },
      },
    ],
  });

  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov1 = await ledger1.getOverview({ range: '30d', source: 'desktop' });
  await ledger1.flush();
  assert.equal(ov1.kpis.requests, 1);
  assert.equal(ov1.kpis.totalTokens, 20500);

  // Verify v3 cache recorded lastGenIdx (lg) and lastGenHash (lgh)
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');
  const disk1 = JSON.parse(readFileSync(cachePath, 'utf8'));
  const entry1 = disk1.entries.find(e => e.id === 'sess-active');
  assert.equal(entry1.lg, 0);
  assert.ok(typeof entry1.lgh === 'string' && entry1.lgh.length > 0);
  const stamp1 = JSON.stringify(entry1.st);

  // 1. Append non-LLM tool/status steps (step_type = 1) -> stamp changes, gen_metadata & step_type=23 unchanged!
  // Also tamper an older non-max step_type=15 timestamp ONLY? No, let's verify stamp updates & tokens stay exact
  // while keeping gen_metadata untouched (and even add a 4 MiB tool step payload so fast-skip avoids reading it).
  const writer = new DatabaseSync(dbPath);
  writer.exec('CREATE INDEX IF NOT EXISTS idx_steps_step_type ON steps(step_type);');
  writer.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    2,
    1, // non-LLM tool step
    3,
    encodeStepMeta({ createdMs: nowMs - 10_000, generatedMs: nowMs - 9_000 }),
    Buffer.alloc(4 * 1024 * 1024, 0x42),
  );
  writer.close();

  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov2 = await ledger2.getOverview({ range: '30d', source: 'desktop' });
  await ledger2.flush();
  assert.equal(ov2.kpis.requests, 1);
  assert.equal(ov2.kpis.totalTokens, 20500);
  const disk2 = JSON.parse(readFileSync(cachePath, 'utf8'));
  const entry2 = disk2.entries.find(e => e.id === 'sess-active');
  assert.notEqual(JSON.stringify(entry2.st), stamp1, 'fast-skip must persist updated file stamp');
  assert.equal(entry2.lg, 0);

  // 2. Append a new checkpoint step (step_type = 23) with compaction usage -> breaks fast-skip and rescans!
  const writer2 = new DatabaseSync(dbPath);
  writer2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    3,
    23,
    3,
    encodeStepMeta({
      createdMs: nowMs - 5_000,
      generatedMs: nowMs - 4_000,
      usage: { modelId: 1437, uncachedInput: 1000, cacheRead: 9000, outputTokens: 300, thinkingTokens: 50 },
    }),
    Buffer.alloc(0),
  );
  writer2.close();

  const ledger3 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov3 = await ledger3.getOverview({ range: '30d', source: 'desktop' });
  await ledger3.flush();
  assert.equal(ov3.kpis.requests, 2);
  assert.equal(ov3.kpis.totalTokens, 20500 + 10300);
  const disk3 = JSON.parse(readFileSync(cachePath, 'utf8'));
  const entry3 = disk3.entries.find(e => e.id === 'sess-active');
  assert.equal(entry3.cpc, 1);
  assert.equal(entry3.lcp, 3);

  // 3. Append a new gen_metadata row -> breaks fast-skip and rescans!
  const writer3 = new DatabaseSync(dbPath);
  writer3.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    4,
    15,
    3,
    encodeStepMeta({ createdMs: nowMs - 2_000, generatedMs: nowMs - 1_000 }),
    Buffer.alloc(0),
  );
  writer3.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [4],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 2000, cacheRead: 8000, outputTokens: 400, thinkingTokens: 80 },
    }),
  );
  writer3.close();

  const ledger4 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov4 = await ledger4.getOverview({ range: '30d', source: 'desktop' });
  await ledger4.flush();
  assert.equal(ov4.kpis.requests, 3);
  assert.equal(ov4.kpis.totalTokens, 20500 + 10300 + 10400);
});

test('turbo perf: getSessionDetail 8-entry LRU cache and selective subagent re-read on change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-detaillru-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const anchor = new Date(2026, 11, 26, 15, 0, 0, 0).getTime();

  // Create 9 root sessions + 2 subagents attached to sess-0
  for (let i = 0; i < 9; i++) {
    createConversationDb(join(desktopDir, 'conversations', `sess-${i}.db`), {
      cascadeId: `sess-${i}`,
      steps: [{ idx: 1, stepType: 15, tsMs: anchor - (i + 1) * 60_000 }],
      genRows: [
        {
          stepIndices: [1],
          modelId: 1532,
          modelDisplayName: 'Gemini Neon (High)',
          usage: { uncachedInput: 2000 + i * 100, cacheRead: 8000, outputTokens: 300, thinkingTokens: 50 },
        },
      ],
    });
  }
  for (const subIdx of [1, 2]) {
    createConversationDb(join(desktopDir, 'conversations', `sess-0-sub-${subIdx}.db`), {
      cascadeId: `sess-0-sub-${subIdx}`,
      identity: { parent: 'sess-0', subagent: true },
      steps: [{ idx: 1, stepType: 15, tsMs: anchor - 30_000 + subIdx * 1000 }],
      genRows: [
        {
          stepIndices: [1],
          modelId: 1532,
          modelDisplayName: 'Gemini Neon (High)',
          usage: { uncachedInput: 1000, cacheRead: 4000, outputTokens: 200, thinkingTokens: 40 },
          metadataMap: { subagent_type: `worker-${subIdx}`, parent_cascade_id: 'sess-0' },
        },
      ],
    });
  }

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });

  // 1. Repeated getSessionDetail hits LRU cache and returns the exact cached object reference
  const d0First = await ledger.getSessionDetail({ conversationId: 'sess-0', source: 'desktop' });
  const d0Second = await ledger.getSessionDetail({ conversationId: 'sess-0', source: 'desktop' });
  assert.strictEqual(d0Second, d0First, 'unchanged session detail must hit LRU cache');
  assert.equal(d0First.subagents.length, 2);
  assert.equal(d0First.requests.length, 3);

  // 2. LRU capacity 8: populate sess-0..sess-7 (8 entries), touch sess-0 to promote MRU, then open sess-8 -> evicts sess-1
  const d1First = await ledger.getSessionDetail({ conversationId: 'sess-1', source: 'desktop' });
  for (let i = 2; i < 8; i++) {
    await ledger.getSessionDetail({ conversationId: `sess-${i}`, source: 'desktop' });
  }
  // Touch sess-0 so sess-1 becomes the oldest (LRU)
  assert.strictEqual(await ledger.getSessionDetail({ conversationId: 'sess-0', source: 'desktop' }), d0First);
  // Load 9th session (sess-8) -> evicts sess-1
  await ledger.getSessionDetail({ conversationId: 'sess-8', source: 'desktop' });
  // sess-0 must STILL be cached; sess-1 was evicted and rebuilds a fresh detail object
  assert.strictEqual(await ledger.getSessionDetail({ conversationId: 'sess-0', source: 'desktop' }), d0First);
  const d1AfterEvict = await ledger.getSessionDetail({ conversationId: 'sess-1', source: 'desktop' });
  assert.notStrictEqual(d1AfterEvict, d1First, 'LRU capacity 8 must evict least recently used session');
  assert.deepEqual(d1AfterEvict, d1First);

  // 3. Modifying 1 of 2 subagents invalidates sess-0 detail cache and updates totals accurately
  const sub2Db = new DatabaseSync(join(desktopDir, 'conversations', 'sess-0-sub-2.db'));
  sub2Db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    2,
    15,
    3,
    encodeStepMeta({ createdMs: anchor - 2_000, generatedMs: anchor - 1_000 }),
    Buffer.alloc(0),
  );
  sub2Db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [2],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 500, cacheRead: 4500, outputTokens: 250, thinkingTokens: 50 },
      metadataMap: { subagent_type: 'worker-2', parent_cascade_id: 'sess-0' },
    }),
  );
  sub2Db.close();

  const d0Updated = await ledger.getSessionDetail({ conversationId: 'sess-0', source: 'desktop' });
  assert.notStrictEqual(d0Updated, d0First);
  assert.equal(d0Updated.requests.length, 4);
  assert.equal(d0Updated.session.totalTokens, d0First.session.totalTokens + 5250);
  await ledger.flush();
});

test('turbo perf: mcp-server HTML memory cache invalidation, initialize warm-up, fastFirst wiring, and stdio flush on exit', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const htmlPath = join(root, 'cached-app.html');
  writeFileSync(htmlPath, '<!doctype html><html><body>v1-html</body></html>', 'utf8');

  // 1. Track ledger calls to verify initialize background warmUp & open_usage_dashboard fastFirst: true
  const realLedger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  let warmUpCalls = 0;
  const overviewCalls = [];
  const spyLedger = {
    async warmUp() {
      warmUpCalls += 1;
      return realLedger.warmUp();
    },
    async getOverview(opts) {
      overviewCalls.push(opts);
      return realLedger.getOverview(opts);
    },
    listSessions: opts => realLedger.listSessions(opts),
    getSessionDetail: opts => realLedger.getSessionDetail(opts),
    flush: () => realLedger.flush(),
  };

  const server = createMcpServer({ ledger: spyLedger, appHtmlPath: htmlPath });

  // initialize returns synchronously before setImmediate warm-up runs
  const initRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  });
  assert.equal(initRes.result.protocolVersion, '2025-06-18');
  assert.equal(warmUpCalls, 0, 'initialize must not block on warmUp');

  // Yield to event loop so setImmediate warm-up executes
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(warmUpCalls, 1, 'initialize must trigger background ledger.warmUp()');

  // 2. HTML memory cache serves hot reads and invalidates immediately when file changes
  const read1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  assert.ok(read1.result.contents[0].text.includes('v1-html'));

  const read2 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  assert.equal(read2.result.contents[0].text, read1.result.contents[0].text);

  // Update HTML file on disk -> mtime/size change invalidates cache immediately
  writeFileSync(htmlPath, '<!doctype html><html><body>v2-html-updated</body></html>', 'utf8');
  const read3 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  assert.ok(read3.result.contents[0].text.includes('v2-html-updated'));

  // 3. open_usage_dashboard passes fastFirst: true (unless forceRefresh: true); get_analytics_overview passes fastFirst: false
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: { forceRefresh: true } },
  });
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'get_analytics_overview', arguments: {} },
  });
  assert.equal(overviewCalls[0].fastFirst, true);
  assert.equal(overviewCalls[1].fastFirst, false);
  assert.equal(overviewCalls[1].forceRefresh, true);
  assert.equal(overviewCalls[2].fastFirst, false);
  await realLedger.flush();

  // 4. Stdio server waits for ledger.flush() before exiting on stdin end
  const stdioDataDir = join(root, 'stdio-flush-data');
  const mcpServerPath = resolve('plugins/antigravity-usage-hub/mcp-server.mjs');
  const stdioRes = await new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      [mcpServerPath, `--data_dir=${stdioDataDir}`, `--desktop_dir=${desktopDir}`, `--cli_dir=${cliDir}`, `--app_html=${htmlPath}`],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c.toString('utf8'); });
    child.stderr.on('data', c => { stderr += c.toString('utf8'); });
    child.on('error', rejectRun);
    child.on('close', code => resolveRun({ code, stdout, stderr }));
    child.stdin.end(
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open_usage_dashboard', arguments: {} } }),
      ].join('\n') + '\n',
    );
  });
  assert.equal(stdioRes.code, 0, `stderr: ${stdioRes.stderr}`);
  const stdioCachePath = join(stdioDataDir, 'analytics-ledger-cache.json');
  assert.ok(statSync(stdioCachePath).size > 0, 'stdio server must flush async disk cache before exit');
  assert.deepEqual(readdirSync(stdioDataDir), ['analytics-ledger-cache.json']);

  // 5. warmUp() degrades gracefully on invalid/missing paths without throwing
  const badLedger = createAnalyticsLedger({
    dataDir: join(root, 'nonexistent-dir'),
    desktopDir: join(root, 'missing-desktop'),
    cliDir: join(root, 'missing-cli'),
  });
  const warmRes = await badLedger.warmUp();
  assert.equal(warmRes.loaded, false);
  assert.equal(warmRes.entries, 0);
});

test('review P1 #1 + P2 #2/#3: fast-skip catches same-length Varint in-place UPDATEs, intentOnly flips, forceRefresh flush safety, and fastFirst concurrency dedup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-p1p2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const nowMs = Date.now();
  const dbPath = join(desktopDir, 'conversations', 'sess-inplace.db');

  // Initial gen_metadata row with outputTokens=400, thinkingTokens=150 (response=250 -> all 2-byte varints in [128,16383])
  // Plus a step_type=23 checkpoint with intentOnly=1 and compaction usage (outputTokens=400, thinkingTokens=150)
  const initialGenBuf = encodeGenMetadata({
    stepIndices: [3],
    modelId: 1532,
    modelDisplayName: 'Gemini Neon (High)',
    usage: { uncachedInput: 10000, cacheRead: 0, outputTokens: 400, thinkingTokens: 150 },
    ttftMs: 1000,
    streamingMs: 2500,
  });
  const initialCpMeta = encodeStepMeta({
    createdMs: nowMs - 30_000,
    generatedMs: nowMs - 29_000,
    usage: { modelId: 1437, uncachedInput: 5000, cacheRead: 10000, outputTokens: 400, thinkingTokens: 150 },
  });
  const intentOnlyOnPayload = fieldBytes(30, Buffer.concat([fieldVarint(1, 1), fieldVarint(9, 1)]));

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    CREATE INDEX idx_steps_step_type ON steps(step_type);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('t-inplace', 'sess-inplace');
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(encodeIdentityBlob());
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    1,
    15,
    3,
    encodeStepMeta({ createdMs: nowMs - 60_000, generatedMs: nowMs - 59_000 }),
    Buffer.alloc(0),
  );
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(2, 23, 3, initialCpMeta, intentOnlyOnPayload);
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
    3,
    15,
    3,
    encodeStepMeta({ createdMs: nowMs - 20_000, generatedMs: nowMs - 19_000 }),
    Buffer.alloc(0),
  );
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      stepIndices: [1],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 10000, cacheRead: 0, outputTokens: 300, thinkingTokens: 100 },
    }),
  );
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, initialGenBuf);
  db.close();

  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov1 = await ledger1.getOverview({ range: '30d', source: 'desktop' });
  await ledger1.flush();
  // Step 2 had intentOnly=1, so Turn 2 (step 3) cold miss is prefix-change (NOT compaction)
  assert.equal(ov1.cacheAudit.coldMissByReason['prefix-change'], 1);
  assert.equal(ov1.cacheAudit.coldMissByReason.compaction, 0);
  const baseOutput = ov1.kpis.outputTokens; // 300 + 400 + 400 = 1100
  assert.equal(baseOutput, 1100);

  // 1a. P1 #1: In-place UPDATE on last gen_metadata row with IDENTICAL byte length (2-byte varints in [128, 16383])
  const updatedGenBuf = encodeGenMetadata({
    stepIndices: [3],
    modelId: 1532,
    modelDisplayName: 'Gemini Neon (High)',
    usage: { uncachedInput: 10000, cacheRead: 0, outputTokens: 15000, thinkingTokens: 8000 },
    ttftMs: 1000,
    streamingMs: 45500,
  });
  assert.equal(updatedGenBuf.length, initialGenBuf.length, 'test fixture must have identical BLOB byte length');

  const w1 = new DatabaseSync(dbPath);
  w1.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1').run(updatedGenBuf);
  w1.close();
  // Bump mtime explicitly in case SQLite write landed in same fs tick
  const bump1 = new Date(nowMs + 2000);
  utimesSync(dbPath, bump1, bump1);

  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov2 = await ledger2.getOverview({ range: '30d', source: 'desktop' });
  await ledger2.flush();
  assert.equal(ov2.kpis.outputTokens, baseOutput + 14600, 'same-length in-place gen_metadata UPDATE must not be fast-skipped');

  // 1b. P1 #1: In-place UPDATE on step_type=23 metadata (identical byte length) + flipping step_payload intentOnly 1 -> 0 (identical byte length)
  const updatedCpMeta = encodeStepMeta({
    createdMs: nowMs - 30_000,
    generatedMs: nowMs - 29_000,
    usage: { modelId: 1437, uncachedInput: 5000, cacheRead: 10000, outputTokens: 12000, thinkingTokens: 4000 },
  });
  const intentOnlyOffPayload = fieldBytes(30, Buffer.concat([fieldVarint(1, 1), fieldVarint(9, 0)]));
  assert.equal(updatedCpMeta.length, initialCpMeta.length, 'checkpoint metadata fixture must have identical byte length');
  assert.equal(intentOnlyOffPayload.length, intentOnlyOnPayload.length, 'checkpoint payload fixture must have identical byte length');

  const w2 = new DatabaseSync(dbPath);
  w2.prepare('UPDATE steps SET metadata = ?, step_payload = ? WHERE idx = 2').run(updatedCpMeta, intentOnlyOffPayload);
  w2.close();
  const bump2 = new Date(nowMs + 4000);
  utimesSync(dbPath, bump2, bump2);

  const ledger3 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const ov3 = await ledger3.getOverview({ range: '30d', source: 'desktop' });
  await ledger3.flush();
  assert.equal(ov3.kpis.outputTokens, baseOutput + 14600 + 11600, 'same-length in-place checkpoint metadata UPDATE must not be fast-skipped');
  assert.equal(ov3.cacheAudit.coldMissByReason.compaction, 1, 'flipping intentOnly 1->0 in step_payload must reclassify cold miss as compaction');
  assert.equal(ov3.cacheAudit.coldMissByReason['prefix-change'], 0);

  // 2. P2 #2: Pending flushCacheAsync() + immediate forceRefresh: true never writes an empty cache to disk
  const cachePath = join(dataDir, 'analytics-ledger-cache.json');
  const ledger4 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  await ledger4.getOverview({ range: '30d', source: 'desktop' });
  // Trigger forceRefresh immediately while any flush is queued
  const forcedOv = await ledger4.getOverview({ range: '30d', source: 'desktop', forceRefresh: true });
  assert.equal(forcedOv.kpis.sessions, 1);
  assert.equal(forcedOv.kpis.outputTokens, ov3.kpis.outputTokens);
  await ledger4.flush();
  const diskAfterForce = JSON.parse(readFileSync(cachePath, 'utf8'));
  assert.equal(diskAfterForce.entries.length, 1);

  // 3. P2 #3: Concurrent fastFirst: true and fastFirst: false share scan cleanly without double-running
  const ledger5 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, memoryTtlMs: 0 });
  const [ovFast, ovFull] = await Promise.all([
    ledger5.getOverview({ range: '30d', source: 'desktop', fastFirst: true }),
    ledger5.getOverview({ range: '30d', source: 'desktop', fastFirst: false }),
  ]);
  await ledger5.flush();
  assert.equal(ovFast.kpis.outputTokens, ov3.kpis.outputTokens);
  assert.equal(ovFull.kpis.outputTokens, ov3.kpis.outputTokens);
  assert.equal(ovFull.stale, false);
});


test('v4 pricing: MODEL_PRICING coverage, cost/cache-savings math across KPIs, models, projects, sessions, and detail', async t => {
  // 1. Verify pricing table coverage across all required model families + unknown fallback
  assert.equal(getModelPricing('Gemini 4 Neon (High)'), MODEL_PRICING['gemini-pro-flagship']);
  assert.equal(getModelPricing('Gemini 4 Carbon (Medium)'), MODEL_PRICING['gemini-pro-standard']);
  assert.equal(getModelPricing('Gemini 3.8 Flash (Medium)'), MODEL_PRICING['gemini-flash']);
  assert.equal(getModelPricing('Gemini 2.5 Flash Lite'), MODEL_PRICING['gemini-flash-lite']);
  assert.equal(getModelPricing('Claude Opus 4.5'), MODEL_PRICING['claude-opus']);
  assert.equal(getModelPricing('Claude Sonnet 5.5 (Low)'), MODEL_PRICING['claude-sonnet']);
  assert.equal(getModelPricing('Claude Haiku 4'), MODEL_PRICING['claude-haiku']);
  assert.equal(getModelPricing('GPT-5 Codex'), MODEL_PRICING['gpt-5']);
  assert.equal(getModelPricing('GPT-4o'), MODEL_PRICING['gpt-4o']);
  assert.equal(getModelPricing('o4-mini'), MODEL_PRICING['gpt-mini']);
  assert.equal(getModelPricing('o3'), MODEL_PRICING['openai-o3']);
  assert.equal(getModelPricing('DeepSeek R1'), MODEL_PRICING['deepseek-reasoner']);
  assert.equal(getModelPricing('DeepSeek V3'), MODEL_PRICING['deepseek-chat']);
  const unknown = getModelPricing('Mystery Custom Model X');
  assert.equal(unknown, MODEL_PRICING.default);
  assert.equal(unknown.estimated, true);

  // Exact arithmetic check for Claude Sonnet (input=3, cacheRead=0.3, cacheWrite=3.75, output=15)
  const sampleCost = estimateModelCost('Claude Sonnet 4', {
    uncachedInput: 100_000,
    cacheRead: 900_000,
    cacheWrite: 100_000,
    outputTokens: 50_000,
  });
  // Actual: 0.3 + 0.27 + 0.375 + 0.75 = 1.695
  // Without cache: (1.1M * 3 + 0.05M * 15) = 3.3 + 0.75 = 4.05
  // Saved: 4.05 - 1.695 = 2.355
  assert.equal(Math.round(sampleCost.costUsd * 10000) / 10000, 1.695);
  assert.equal(Math.round(sampleCost.costWithoutCacheUsd * 10000) / 10000, 4.05);
  assert.equal(Math.round(sampleCost.cacheSavedUsd * 10000) / 10000, 2.355);

  // 2. End-to-end ledger cost propagation across overview, listSessions, and getSessionDetail
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const ov = await ledger.getOverview({ range: '30d', source: 'all' });

  assert.ok(ov.kpis.estimatedCostUsd > 0);
  assert.ok(ov.kpis.cacheSavedUsd > 0);
  assert.ok(ov.kpis.costWithoutCacheUsd >= ov.kpis.estimatedCostUsd);
  assert.equal(
    Math.round((ov.kpis.costWithoutCacheUsd - ov.kpis.estimatedCostUsd) * 1000) / 1000,
    Math.round(ov.kpis.cacheSavedUsd * 1000) / 1000,
  );
  // equivalentExtraTurns = round(savedTokens / (inputTokens / requests))
  const expectedExtraTurns = Math.round(ov.kpis.savedTokens / (ov.kpis.inputTokens / ov.kpis.requests));
  assert.equal(ov.kpis.equivalentExtraTurns, expectedExtraTurns);
  assert.ok(ov.kpis.equivalentExtraTurns > 0);

  for (const m of ov.models) {
    assert.equal(typeof m.estimatedCostUsd, 'number');
    assert.equal(typeof m.cacheSavedUsd, 'number');
    assert.ok(m.estimatedCostUsd >= 0);
    assert.ok(m.cacheSavedUsd >= 0);
  }
  const sumModelCost = ov.models.reduce((acc, m) => acc + m.estimatedCostUsd, 0);
  assert.ok(Math.abs(sumModelCost - ov.kpis.estimatedCostUsd) < 0.002);

  for (const p of ov.projects) {
    assert.equal(typeof p.estimatedCostUsd, 'number');
    assert.ok(p.estimatedCostUsd >= 0);
  }
  const sumProjCost = ov.projects.reduce((acc, p) => acc + p.estimatedCostUsd, 0);
  assert.ok(Math.abs(sumProjCost - ov.kpis.estimatedCostUsd) < 0.002);

  const list = await ledger.listSessions({ range: '30d', source: 'all' });
  const mainItem = list.items.find(i => i.id === 'sess-main-1');
  assert.ok(mainItem.estimatedCostUsd > 0);
  assert.ok(mainItem.cacheSavedUsd > 0);

  const detail = await ledger.getSessionDetail({ conversationId: 'sess-main-1', source: 'desktop' });
  assert.equal(detail.session.estimatedCostUsd, mainItem.estimatedCostUsd);
  assert.equal(detail.session.cacheSavedUsd, mainItem.cacheSavedUsd);
  await ledger.flush();
});

test('v4 insights: timing union & slowestTools Top 10, retryLoops, 7-category contextMix, thinkingRoi, real-time budget, v3->v4 upgrade, and privacy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-ledger-insights-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Seed a legacy v3 cache file first to verify seamless upgrade to v4
  writeFileSync(
    join(dataDir, 'analytics-ledger-cache.json'),
    JSON.stringify({ version: 3, tzKey: 'legacy', sources: {}, modelTable: [], entries: [] }),
    'utf8',
  );

  // Anchor at exact hour 15:00:00 local time so 5h window is [10:00:00, 15:00:00]
  const anchor = new Date(2026, 11, 26, 15, 0, 0, 0).getTime();
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  const recentT = anchor - 1 * hourMs; // 14:00 (inside today AND inside 5h)
  const earlierTodayT = anchor - 7 * hourMs; // 08:00 (inside today, OUTSIDE 5h!)
  const oldDayT = anchor - 10 * dayMs; // 10 days ago (inside 30d, OUTSIDE today & 5h)

  // Session 1 (recent, today 14:00):
  // - 1 user step (step_type=14, 400 bytes -> 100 tok)
  // - 1 subagent notice (step_type=101, 800 bytes -> 200 tok)
  // - 2 overlapping parallel tool calls: read_file [0..1000ms] & grep_search [500..1500ms] -> union = 1500ms!
  // - 1 async wait tool call: schedule [2000..602000ms] (10 minutes) -> MUST be excluded from toolExecMs & slowestTools!
  // - 12 distinct tools to verify Top 10 cap on slowestTools
  // - 4 consecutive failing edit_file calls (interleaved with step_type=15 planner steps; 4th uses error_details with status=3!) -> 1 retry loop (streak 4)
  // - 2 consecutive failing run_command calls -> NOT a loop (< 3)
  // - 1 compaction step (step_type=23, 1200 bytes -> 300 tok)
  // - 2 gen_metadata turns: Turn 1 normal, Turn 2 overthink (thinking=2500, output=2560 -> response=60 < 120!)
  const dbPath = join(desktopDir, 'conversations', 'sess-insights-1.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      metadata BLOB,
      error_details BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('traj-ins-1', 'sess-insights-1');
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(encodeIdentityBlob());

  const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)');
  let idx = 1;
  // User message (400B -> 100 tok)
  insertStep.run(idx++, 14, 3, encodeStepMeta({ createdMs: recentT }), null, Buffer.from('U'.repeat(400)));
  // Subagent notice (800B -> 200 tok)
  insertStep.run(idx++, 101, 3, encodeStepMeta({ createdMs: recentT + 100 }), null, Buffer.from('S'.repeat(800)));
  // Assistant turn 1
  const turn1Step = idx++;
  insertStep.run(turn1Step, 15, 3, encodeStepMeta({ createdMs: recentT + 200, generatedMs: recentT + 500 }), null, Buffer.from('SECRET_ASSISTANT_REPLY_NEVER_STORE'));

  // Overlapping parallel tools: [t+1000, t+2000] (1000ms) and [t+1500, t+2500] (1000ms) -> union = 1500ms!
  insertStep.run(
    idx++,
    132,
    3,
    encodeStepMeta({ startedMs: recentT + 1000, completedMs: recentT + 2000, toolName: 'read_file' }),
    null,
    Buffer.from('SECRET_FILE_PATH_/etc/shadow_'.padEnd(2000, 'x')),
  );
  insertStep.run(
    idx++,
    132,
    3,
    encodeStepMeta({ startedMs: recentT + 1500, completedMs: recentT + 2500, toolName: 'grep_search' }),
    null,
    Buffer.from('G'.repeat(1200)),
  );
  // Async wait tool (10 minutes) -> must be excluded from toolExecMs and slowestTools!
  insertStep.run(
    idx++,
    132,
    3,
    encodeStepMeta({ startedMs: recentT + 3000, completedMs: recentT + 603_000, toolName: 'schedule' }),
    null,
    Buffer.from('W'.repeat(200)),
  );
  insertStep.run(
    idx++,
    132,
    3,
    encodeStepMeta({ startedMs: recentT + 4000, completedMs: recentT + 124_000, toolName: 'swarm_wait' }),
    null,
    Buffer.from('W'.repeat(200)),
  );

  // 4 consecutive edit_file errors interleaved with step_type=15 -> 1 retry loop (maxStreak=4, wastedSteps=4)
  const loopStartStep = idx;
  for (let k = 0; k < 4; k++) {
    const base = recentT + 10_000 + k * 500;
    insertStep.run(
      idx++,
      132,
      k < 3 ? 7 : 3, // 4th has status=3 but non-empty error_details!
      encodeStepMeta({ startedMs: base, completedMs: base + 200, toolName: 'edit_file' }),
      k === 3 ? Buffer.from('SECRET_ERROR_STACK_TRACE_XYZ') : null,
      Buffer.from('E'.repeat(400)),
    );
    if (k < 3) {
      insertStep.run(idx++, 15, 3, encodeStepMeta({ createdMs: base + 250, generatedMs: base + 300 }), null, Buffer.alloc(0));
    }
  }
  const loopEndStep = idx - 1;

  // 2 consecutive run_command errors (must NOT be flagged as a loop, since streak < 3)
  for (let k = 0; k < 2; k++) {
    const base = recentT + 20_000 + k * 400;
    insertStep.run(
      idx++,
      132,
      7,
      encodeStepMeta({ startedMs: base, completedMs: base + 100, toolName: 'run_command' }),
      null,
      Buffer.from('R'.repeat(200)),
    );
  }
  // Successful run_command resets streak
  insertStep.run(
    idx++,
    132,
    3,
    encodeStepMeta({ startedMs: recentT + 22_000, completedMs: recentT + 22_300, toolName: 'run_command' }),
    null,
    Buffer.from('R'.repeat(200)),
  );

  // Add 9 extra tools so total non-async tools = 13 -> slowestTools must cap at 10
  for (let tIdx = 0; tIdx < 9; tIdx++) {
    const base = recentT + 30_000 + tIdx * 1000;
    const dur = 50 + tIdx * 30;
    insertStep.run(
      idx++,
      132,
      3,
      encodeStepMeta({ startedMs: base, completedMs: base + dur, toolName: `extra_tool_${tIdx}` }),
      null,
      Buffer.from('T'.repeat(100)),
    );
  }

  // Compaction step (1200B -> 300 tok)
  insertStep.run(idx++, 23, 3, encodeStepMeta({ createdMs: recentT + 50_000, generatedMs: recentT + 50_500 }), null, Buffer.from('C'.repeat(1200)));

  // Assistant turn 2 (overthinking step!)
  const turn2Step = idx++;
  insertStep.run(turn2Step, 15, 3, encodeStepMeta({ createdMs: recentT + 51_000, generatedMs: recentT + 52_000 }), null, Buffer.alloc(0));

  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    encodeGenMetadata({
      stepIndices: [turn1Step],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 10_000, cacheRead: 0, outputTokens: 1000, thinkingTokens: 400 },
      ttftMs: 1000,
      streamingMs: 3000, // modelWait = 4000ms
    }),
  );
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    1,
    encodeGenMetadata({
      stepIndices: [loopStartStep, loopEndStep],
      modelId: 1532,
      modelDisplayName: 'Gemini Neon (High)',
      usage: { uncachedInput: 2000, cacheRead: 10_000, outputTokens: 2560, thinkingTokens: 2500 }, // response=60 < 120 -> overthink!
      ttftMs: 500,
      streamingMs: 1500, // modelWait = 2000ms -> total modelWait = 6000ms
    }),
  );
  db.close();

  // Session 2 (earlier today 08:00 — inside today, OUTSIDE 5h window!)
  createConversationDb(join(desktopDir, 'conversations', 'sess-earlier-today.db'), {
    cascadeId: 'sess-earlier-today',
    steps: [{ idx: 1, stepType: 15, tsMs: earlierTodayT }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1319,
        modelDisplayName: 'Gemini 3.8 Flash (Medium)',
        usage: { uncachedInput: 5000, cacheRead: 15_000, outputTokens: 500, thinkingTokens: 0 },
        ttftMs: 400,
        streamingMs: 600,
      },
    ],
  });

  // Session 3 (10 days ago — inside 30d, OUTSIDE today & 5h!)
  createConversationDb(join(cliDir, 'conversations', 'sess-old-10d.db'), {
    cascadeId: 'sess-old-10d',
    steps: [{ idx: 1, stepType: 15, tsMs: oldDayT }],
    genRows: [
      {
        stepIndices: [1],
        modelId: 1437,
        modelDisplayName: 'Gemini Carbon (Medium)',
        usage: { uncachedInput: 8000, cacheRead: 32_000, outputTokens: 1000, thinkingTokens: 200 },
        ttftMs: 800,
        streamingMs: 1200,
      },
    ],
  });

  createSummariesDb(join(desktopDir, 'conversation_summaries.db'), [
    { id: 'sess-insights-1', title: '效能体检完整测试会话', lastModifiedIso: new Date(recentT + 52_000).toISOString(), workspaceUris: '[]' },
    { id: 'sess-earlier-today', title: '今早会话', lastModifiedIso: new Date(earlierTodayT).toISOString(), workspaceUris: '[]' },
  ]);

  const ledger1 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const ov30d = await ledger1.getOverview({ range: '30d', source: 'all' });
  await ledger1.flush();

  // Verify v4 upgrade & strict privacy boundary
  const cacheBody = readFileSync(join(dataDir, 'analytics-ledger-cache.json'), 'utf8');
  const rawDisk = JSON.parse(cacheBody);
  assert.equal(rawDisk.version, 4);
  assert.equal(cacheBody.includes('SECRET_ASSISTANT_REPLY_NEVER_STORE'), false);
  assert.equal(cacheBody.includes('SECRET_FILE_PATH_/etc/shadow_'), false);
  assert.equal(cacheBody.includes('SECRET_ERROR_STACK_TRACE_XYZ'), false);

  // 1. Timing: modelWaitMs = (4000+2000) + 1000 + 2000 = 9000ms
  assert.equal(ov30d.insights.timing.modelWaitMs, 9000);
  // toolExecMs: parallel union(read_file+grep_search)=1500 + 4*200(edit_file)=800 + 2*100+300(run_command)=500 + sum(50+30*i, i=0..8)=1530 = 4330ms
  // schedule (600,000ms) and swarm_wait (120,000ms) MUST be excluded!
  assert.equal(ov30d.insights.timing.toolExecMs, 4330);
  assert.ok(ov30d.insights.timing.modelShare > 0.6 && ov30d.insights.timing.modelShare < 0.7);
  assert.equal(Math.round((ov30d.insights.timing.modelShare + ov30d.insights.timing.toolShare) * 10000) / 10000, 1);

  // slowestTools Top 10 cap & async exclusion & error metrics
  const tools = ov30d.insights.timing.slowestTools;
  assert.equal(tools.length, 10);
  assert.equal(tools.some(t => t.tool === 'schedule' || t.tool === 'swarm_wait'), false);
  const editTool = tools.find(t => t.tool === 'edit_file');
  assert.ok(editTool);
  assert.equal(editTool.calls, 4);
  assert.equal(editTool.totalMs, 800);
  assert.equal(editTool.avgMs, 200);
  assert.ok(editTool.p90Ms >= 150 && editTool.p90Ms <= 200);
  assert.equal(editTool.errors, 4);
  assert.equal(editTool.errorRate, 1);
  const runCmdTool = tools.find(t => t.tool === 'run_command');
  assert.ok(runCmdTool);
  assert.equal(runCmdTool.calls, 3);
  assert.equal(runCmdTool.errors, 2);
  assert.equal(runCmdTool.errorRate, 0.6667);

  // 2. Retry loops: ONLY edit_file streak=4 detected (run_command streak=2 ignored)
  assert.equal(ov30d.insights.retryLoops.loopCount, 1);
  assert.equal(ov30d.insights.retryLoops.wastedSteps, 4);
  assert.ok(ov30d.insights.retryLoops.wastedTokensEst >= 400);
  assert.equal(ov30d.insights.retryLoops.sessions.length, 1);
  const loopSess = ov30d.insights.retryLoops.sessions[0];
  assert.equal(loopSess.id, 'sess-insights-1');
  assert.equal(loopSess.title, '效能体检完整测试会话');
  assert.equal(loopSess.tool, 'edit_file');
  assert.equal(loopSess.maxStreak, 4);
  assert.equal(loopSess.loopCount, 1);
  assert.equal(loopSess.wastedSteps, 4);

  // 3. Context mix: all 7 categories present with positive estimates & shares summing to ~1
  const cm = ov30d.insights.contextMix;
  assert.equal(cm.categories.length, 7);
  const byKey = Object.fromEntries(cm.categories.map(c => [c.key, c]));
  assert.ok(byKey.toolOutputs.tokensEst > 0);
  assert.ok(byKey.assistantReplies.tokensEst > 0);
  assert.equal(byKey.thinking.tokensEst, 400 + 2500 + 200);
  assert.equal(byKey.userMessages.tokensEst, 100);
  assert.ok(byKey.systemAndTools.tokensEst > 0);
  assert.equal(byKey.compactionSummaries.tokensEst, 300);
  assert.equal(byKey.subagentNotices.tokensEst, 200);
  const shareSum = cm.categories.reduce((acc, c) => acc + c.share, 0);
  assert.ok(Math.abs(shareSum - 1) < 0.01);

  // 4. Thinking ROI
  const roi = ov30d.insights.thinkingRoi;
  assert.equal(roi.totalThinkingTokens, 3100);
  assert.equal(roi.totalOutputTokens, 5060);
  assert.equal(roi.overthinkSteps, 1);
  const neonRoi = roi.byModel.find(m => m.model === 'Gemini Neon (High)');
  assert.ok(neonRoi);
  assert.equal(neonRoi.calls, 2);
  assert.equal(neonRoi.thinkingCalls, 2);
  assert.equal(neonRoi.triggerRate, 1);
  assert.equal(neonRoi.overthinkSteps, 1);
  const flashRoi = roi.byModel.find(m => m.model === 'Gemini 3.8 Flash (Medium)');
  assert.equal(flashRoi.triggerRate, 0);

  // 5. Real-time soft budget progress (even when range === '30d'!)
  // sess-insights-1 (14:00): (10000+1000) + (2000+10000+2560) = 25560 tokens
  // sess-earlier-today (08:00): 5000+15000+500 = 20500 tokens
  // sess-old-10d (10d ago): excluded from BOTH today & 5h!
  assert.equal(ov30d.insights.budget.fiveHourTokens, 25_560);
  assert.equal(ov30d.insights.budget.todayTokens, 25_560 + 20_500);
  assert.ok(ov30d.insights.budget.todayCostUsd > ov30d.insights.budget.fiveHourCostUsd);
  assert.ok(ov30d.insights.budget.fiveHourCostUsd > 0);

  // Warm reload from v4 cache must match insights identically
  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const ovWarm = await ledger2.getOverview({ range: '30d', source: 'all' });
  assert.deepEqual(ovWarm.insights, ov30d.insights);
});

test('v4 prefs: get_usage_prefs & save_usage_prefs persistence (0o600), validation, and overview.prefs integration', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const htmlPath = join(root, 'app.html');
  writeFileSync(htmlPath, '<!doctype html><html><body>Prefs Test</body></html>', 'utf8');

  const ledger = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  const server = createMcpServer({ ledger, appHtmlPath: htmlPath });

  // 1. Default prefs returned without creating prefs.json on disk
  const getRes1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_usage_prefs', arguments: {} },
  });
  assert.deepEqual(getRes1.result.structuredContent, DEFAULT_USAGE_PREFS);
  assert.equal(statSync(join(dataDir, 'prefs.json'), { throwIfNoEntry: false }), undefined);

  // open_usage_dashboard & get_analytics_overview carry prefs on initial load (0 extra roundtrips)
  const dash1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: { range: '30d' } },
  });
  assert.deepEqual(dash1.result.structuredContent.prefs, DEFAULT_USAGE_PREFS);

  // 2. Partial patch save_usage_prefs persists atomically with 0o600
  const save1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'save_usage_prefs',
      arguments: { currency: 'CNY', dailyBudgetUsd: 12.5, fiveHourBudgetTokens: 5_000_000 },
    },
  });
  assert.equal(save1.result.isError, undefined);
  assert.deepEqual(save1.result.structuredContent, {
    currency: 'CNY',
    usdToCny: 7.2,
    dailyBudgetTokens: 0,
    dailyBudgetUsd: 12.5,
    fiveHourBudgetTokens: 5_000_000,
  });

  const prefsPath = join(dataDir, 'prefs.json');
  assert.equal(statSync(prefsPath).mode & 0o777, 0o600);

  // Subsequent get_analytics_overview (even hitting overviewMemo!) reflects updated prefs immediately
  const ovAfter = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_analytics_overview', arguments: { range: '30d' } },
  });
  assert.equal(ovAfter.result.structuredContent.prefs.currency, 'CNY');
  assert.equal(ovAfter.result.structuredContent.prefs.dailyBudgetUsd, 12.5);
  assert.ok(ovAfter.result.content[0].text.includes('¥'));

  // Fresh ledger instance reloads persisted prefs from disk
  const ledger2 = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor });
  assert.deepEqual(await ledger2.getPrefs(), save1.result.structuredContent);

  // 3. Strict validation rejects invalid enum, negative numbers, 0 exchange rate, unknown keys
  for (const badArgs of [
    { currency: 'EUR' },
    { usdToCny: 0 },
    { usdToCny: -7.2 },
    { dailyBudgetTokens: -100 },
    { dailyBudgetUsd: -1 },
    { fiveHourBudgetTokens: 'abc' },
    { unknownField: 123 },
  ]) {
    const errRes = await server.handleRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'save_usage_prefs', arguments: badArgs },
    });
    assert.equal(errRes.result.isError, true, `expected validation failure for ${JSON.stringify(badArgs)}`);
  }
  await ledger.flush();
});

test('v4 memory slimming: idle eviction releases all in-memory caches (.unref() timer) and reloads cleanly from disk', async t => {
  const { root, dataDir, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const htmlPath = join(root, 'evict-app.html');
  writeFileSync(htmlPath, '<!doctype html><html><body>Evictable HTML</body></html>', 'utf8');

  const ledger = createAnalyticsLedger({
    dataDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
    idleEvictMs: 80,
  });
  const server = createMcpServer({
    ledger,
    appHtmlPath: htmlPath,
    idleEvictMs: 80,
  });

  // Populate every in-memory cache: memoryCache, hydratedCache, overviewMemo, detailCache, memberRequestsCache, summaryCache, prefsCache, htmlCache
  const ov1 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: { range: '30d' } },
  });
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_session_detail', arguments: { conversationId: 'sess-main-1' } },
  });
  await server.handleRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: APP_RESOURCE_URI },
  });
  await ledger.flush();

  const before = server.getMemoryStats();
  assert.equal(before.hasHtmlCache, true);
  assert.equal(before.ledger.hasMemoryCache, true);
  assert.equal(before.ledger.hasHydratedCache, true);
  assert.ok(before.ledger.overviewMemoSize >= 1);
  assert.ok(before.ledger.detailCacheSize >= 1);
  assert.ok(before.ledger.memberRequestsCacheSize >= 1);
  assert.ok(before.ledger.summaryCacheSize >= 1);

  // Wait past idleEvictMs -> automatic eviction releases all in-memory structures
  await new Promise(resolve => setTimeout(resolve, 160));

  const after = server.getMemoryStats();
  assert.equal(after.hasHtmlCache, false);
  assert.equal(after.ledger.hasMemoryCache, false);
  assert.equal(after.ledger.hasHydratedCache, false);
  assert.equal(after.ledger.overviewMemoSize, 0);
  assert.equal(after.ledger.detailCacheSize, 0);
  assert.equal(after.ledger.memberRequestsCacheSize, 0);
  assert.equal(after.ledger.summaryCacheSize, 0);
  assert.equal(after.ledger.hasPrefsCache, false);

  // Disk cache remains intact and subsequent query reloads seamlessly with identical metrics
  const ov2 = await server.handleRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_analytics_overview', arguments: { range: '30d' } },
  });
  assert.deepEqual(ov2.result.structuredContent.kpis, ov1.result.structuredContent.kpis);
  assert.deepEqual(ov2.result.structuredContent.insights, ov1.result.structuredContent.insights);
});

test('v4 shared cache: Desktop & CLI default plugin_data share cache dir while custom --data_dir stays strictly isolated', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-shared-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fakeHome = join(root, 'fake-home');
  const desktopPluginData = join(fakeHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-usage-hub');
  const cliPluginData = join(fakeHome, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-usage-hub');
  const isolatedTestDir = join(root, 'isolated-test-data');
  const explicitCache = join(root, 'explicit-cache');

  // 1. Both Desktop and CLI default plugin_data resolve to the exact same shared cache dir
  assert.equal(resolveEffectiveCacheDir(desktopPluginData, null, fakeHome), desktopPluginData);
  assert.equal(resolveEffectiveCacheDir(cliPluginData, null, fakeHome), desktopPluginData);

  const deskOpts = parseCliArgs([`--data_dir=${desktopPluginData}`], {}, fakeHome);
  const cliOpts = parseCliArgs([`--data_dir=${cliPluginData}`], {}, fakeHome);
  assert.equal(deskOpts.cacheDir, desktopPluginData);
  assert.equal(cliOpts.cacheDir, desktopPluginData);
  assert.equal(cliOpts.dataDir, cliPluginData);

  // 2. Explicit --cache_dir overrides sharing
  const customCacheOpts = parseCliArgs(
    [`--data_dir=${cliPluginData}`, `--cache_dir=${explicitCache}`],
    {},
    fakeHome,
  );
  assert.equal(customCacheOpts.cacheDir, explicitCache);

  // 3. Custom --data_dir (e.g. unit tests) is strictly isolated and NEVER points into fakeHome/.gemini
  const testOpts = parseCliArgs([`--data_dir=${isolatedTestDir}`], {}, fakeHome);
  assert.equal(testOpts.cacheDir, isolatedTestDir);
  assert.equal(testOpts.dataDir, isolatedTestDir);

  // 4. End-to-end: Desktop ledger builds shared cache; CLI ledger reads shared cache with 0 re-scan while keeping isolated prefs
  const { root: fixRoot, desktopDir, cliDir, anchor } = buildFixtureWorkspace();
  t.after(() => rmSync(fixRoot, { recursive: true, force: true }));

  const desktopLedger = createAnalyticsLedger({
    dataDir: deskOpts.dataDir,
    cacheDir: deskOpts.cacheDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
  });
  const ovDesk = await desktopLedger.getOverview({ range: '30d', source: 'all' });
  await desktopLedger.flush();
  assert.ok(statSync(join(desktopPluginData, 'analytics-ledger-cache.json')).size > 0);
  assert.equal(statSync(join(cliPluginData, 'analytics-ledger-cache.json'), { throwIfNoEntry: false }), undefined);

  const cliLedger = createAnalyticsLedger({
    dataDir: cliOpts.dataDir,
    cacheDir: cliOpts.cacheDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
  });
  const warmInfo = await cliLedger.warmUp();
  assert.equal(warmInfo.loaded, true);
  assert.equal(warmInfo.entries, 5);
  const ovCli = await cliLedger.getOverview({ range: '30d', source: 'all' });
  assert.deepEqual(ovCli.kpis, ovDesk.kpis);
  // Still zero duplicate cache file created under cliPluginData!
  assert.equal(statSync(join(cliPluginData, 'analytics-ledger-cache.json'), { throwIfNoEntry: false }), undefined);
});


test('review #104 P1 #1 + P2 #1/#2/#3/#5: idle eviction busy-race safety, usdToCny >=0.01, micro-cost accumulation, trailing tool fast-skip, and symlink shared cache', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-review104-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const desktopDir = join(root, 'desktop');
  const cliDir = join(root, 'cli');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  mkdirSync(join(cliDir, 'conversations'), { recursive: true });

  const anchor = new Date(2026, 11, 26, 15, 0, 0, 0).getTime();
  const recentT = anchor - 30 * 60 * 1000;

  // 1. P2 #2: 200 tiny Flash-Lite requests (< $0.00005 each -> total ~ $0.006) must accumulate non-zero fiveHourCostUsd
  const microSteps = [];
  const microGenRows = [];
  for (let i = 0; i < 200; i++) {
    microSteps.push({ idx: i + 1, stepType: 15, tsMs: recentT + i * 100 });
    microGenRows.push({
      stepIndices: [i + 1],
      modelId: 1319,
      modelDisplayName: 'Gemini 2.5 Flash Lite',
      // 100 uncached ($0.00001) + 50 output ($0.00002) = $0.00003 per call (< 0.00005 half-step of round4!)
      usage: { uncachedInput: 100, cacheRead: 0, outputTokens: 50, thinkingTokens: 0 },
    });
  }
  const microDbPath = join(desktopDir, 'conversations', 'sess-micro.db');
  createConversationDb(microDbPath, {
    cascadeId: 'sess-micro',
    steps: microSteps,
    genRows: microGenRows,
  });

  const ledgerMicro = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  const ovMicroCold = await ledgerMicro.getOverview({ range: '30d', source: 'desktop' });
  await ledgerMicro.flush();
  // 200 * $0.00003 = $0.006
  assert.equal(ovMicroCold.insights.budget.fiveHourCostUsd, 0.006);
  const ledgerMicroWarm = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  const ovMicroWarm = await ledgerMicroWarm.getOverview({ range: '30d', source: 'desktop' });
  assert.equal(ovMicroWarm.insights.budget.fiveHourCostUsd, 0.006);

  // 2. P2 #3: Appending trailing tool steps (retry loop) AFTER the last gen_metadata row must invalidate fast-skip!
  const wTool = new DatabaseSync(microDbPath);
  for (let k = 0; k < 3; k++) {
    const base = recentT + 100_000 + k * 500;
    wTool.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      300 + k,
      132,
      7,
      encodeStepMeta({ startedMs: base, completedMs: base + 250, toolName: 'edit_file' }),
      Buffer.from('ERR'.repeat(100)),
    );
  }
  wTool.close();
  const bump = new Date(Date.now() + 3000);
  utimesSync(microDbPath, bump, bump);

  const ledgerAfterTrailingTools = createAnalyticsLedger({ dataDir, desktopDir, cliDir, nowFn: () => anchor, memoryTtlMs: 0 });
  const ovTrailing = await ledgerAfterTrailingTools.getOverview({ range: '30d', source: 'desktop' });
  assert.equal(ovTrailing.insights.retryLoops.loopCount, 1, 'trailing tool error loop must penetrate fast-skip');
  assert.equal(ovTrailing.insights.retryLoops.wastedSteps, 3);
  assert.equal(ovTrailing.insights.timing.toolExecMs, 750);
  await ledgerAfterTrailingTools.flush();

  // 3. P2 #1: usdToCny < 0.01 (e.g. 0.00001 rounding to 0) must be rejected; 0.01 and 1000 accepted
  await assert.rejects(() => ledgerAfterTrailingTools.savePrefs({ usdToCny: 0.00001 }), /0\.01/);
  await assert.rejects(() => ledgerAfterTrailingTools.savePrefs({ usdToCny: 0.0099 }), /0\.01/);
  const minRate = await ledgerAfterTrailingTools.savePrefs({ usdToCny: 0.01 });
  assert.equal(minRate.usdToCny, 0.01);
  const maxRate = await ledgerAfterTrailingTools.savePrefs({ usdToCny: 1000 });
  assert.equal(maxRate.usdToCny, 1000);

  // 4. P1 #1: Calling evictIdleMemory() during pending async disk flush must NOT drop unflushed data
  //    AND must reschedule eviction so memoryCache does NOT leak permanently!
  const raceDataDir = join(root, 'race-data');
  const raceLedger = createAnalyticsLedger({
    dataDir: raceDataDir,
    desktopDir,
    cliDir,
    nowFn: () => anchor,
    idleEvictMs: 70,
  });
  const htmlPath = join(root, 'race-app.html');
  writeFileSync(htmlPath, '<!doctype html><html><body>Race</body></html>', 'utf8');
  const raceServer = createMcpServer({ ledger: raceLedger, appHtmlPath: htmlPath, idleEvictMs: 70 });

  // Trigger scan (fastFirst: true on cold cache) -> async flush is now pending on setImmediate!
  await raceServer.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'open_usage_dashboard', arguments: {} },
  });
  // Immediately invoke evictIdleMemory() BEFORE flush finishes -> must preserve memoryCache for flush and reschedule!
  raceLedger.evictIdleMemory();
  assert.equal(raceLedger.getMemoryStats().hasMemoryCache, true, 'must keep memoryCache until pending flush finishes');
  await raceLedger.flush();
  assert.ok(
    statSync(join(raceDataDir, 'analytics-ledger-cache.json')).size > 0,
    'intervening idle eviction must not lose freshly scanned cache on disk',
  );
  // Wait > 2x idleEvictMs -> rescheduled timer MUST evict memoryCache cleanly (no permanent leak!)
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(raceLedger.getMemoryStats().hasMemoryCache, false, 'rescheduled idle eviction must release memoryCache');
  assert.equal(raceServer.getMemoryStats().hasHtmlCache, false);

  // 5. P2 #5: Symlinked ~/.gemini ancestor still resolves Desktop & CLI plugin_data to shared cache dir
  const realGemini = join(root, 'physical-gemini');
  const symHome = join(root, 'sym-home');
  mkdirSync(join(realGemini, 'antigravity', 'plugin_data', 'antigravity-usage-hub'), { recursive: true });
  mkdirSync(join(realGemini, 'antigravity-cli', 'plugin_data', 'antigravity-usage-hub'), { recursive: true });
  mkdirSync(symHome, { recursive: true });
  symlinkSync(realGemini, join(symHome, '.gemini'));

  const expectedShared = join(symHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-usage-hub');
  const physicalCliData = join(realGemini, 'antigravity-cli', 'plugin_data', 'antigravity-usage-hub');
  assert.equal(resolveEffectiveCacheDir(physicalCliData, null, symHome), expectedShared);
  // Unrelated directory remains strictly isolated
  const unrelatedDir = join(root, 'unrelated-test-dir');
  assert.equal(resolveEffectiveCacheDir(unrelatedDir, null, symHome), unrelatedDir);
});
